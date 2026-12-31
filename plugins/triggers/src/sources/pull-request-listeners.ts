import { Clock, Duration, Effect, RcMap, Scope, Stream, SubscriptionRef } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Durations } from '../duration.ts'

export interface PullRequestListenerState {
  readonly listening: boolean
  /** True only while listening with a type list that includes the comment event. */
  readonly hearsComments: boolean
  readonly revision: number
}

interface PullRequestListener {
  readonly state: SubscriptionRef.SubscriptionRef<PullRequestListenerState>
}

export interface PullRequestListeners {
  /** Holds a shared listener for the pull request until the caller's scope closes. */
  readonly hold: (input: { readonly gh: string; readonly repo: string; readonly number: number }) => Effect.Effect<PullRequestListener, never, Scope.Scope>
}

const documentedEvents = [
  'com.github.pull_request.check_suite.status.changed.v1',
  'com.github.pull_request.head.changed.v1',
  'com.github.pull_request.merge_conflict.v1',
  'com.github.pull_request.review.submitted.v1',
  'com.github.pull_request.state.changed.v1',
]
const commentEvent = 'com.github.pull_request.comment.created.v1'
const allEvents = [...documentedEvents, commentEvent]

const retryCeilingMs = 3_600_000
const stderrTailLength = 300
/** Bounds an unfinished stderr line: past this length only its start is kept, which is what names the line. */
const lineBufferLength = 512
const listeningLine = 'Listening for events.'
/** The start of each stderr line gh prints when its stream breaks or cannot attach: from then until the next listening line, nothing is heard. */
const failureLines = ['Event stream failed, reconnecting:', 'Could not attach the event stream, retrying:']

interface ListenerKey {
  readonly gh: string
  readonly repo: string
  readonly number: number
}

const keyOf = (key: ListenerKey) => [key.gh, key.repo.toLowerCase(), String(key.number)].join('\u0000')

const decodeKey = (raw: string): ListenerKey => {
  const [gh, repo, number] = raw.split('\u0000')
  return { gh: gh ?? 'gh', repo: repo ?? '', number: Number(number ?? 0) }
}

/**
 * One `gh event listen` process per (gh executable, lower-cased repo, number), shared by every source that holds it.
 * The map lives in its own scope so a listener started before a plugin reload keeps running, and each holder's scope
 * releases its reference.
 */
export const makePullRequestListeners = Effect.fn('pull request listeners make')(function* (options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly retryDelay?: Duration.Input | undefined
}): Effect.fn.Return<PullRequestListeners> {
  const lifetime = yield* Scope.make()
  const retryBaseMs = Duration.toMillis(Duration.fromInputUnsafe(options.retryDelay ?? '1 minute'))
  const lookup = (raw: string) =>
    Effect.gen(function* () {
      const key = decodeKey(raw)
      const state = yield* SubscriptionRef.make<PullRequestListenerState>({ listening: false, hearsComments: false, revision: 0 })
      yield* Effect.forkScoped(listen({ key, state, spawner: options.spawner, retryBaseMs }))

      return { state } satisfies PullRequestListener
    })
  const map = yield* RcMap.make({ lookup, idleTimeToLive: Duration.zero }).pipe(Effect.provideService(Scope.Scope, lifetime))

  return {
    hold: input => RcMap.get(map, keyOf(input)),
  } satisfies PullRequestListeners
})

const failureLine = (detail: string) => detail.replace(/\s+/gu, ' ').trim().slice(-stderrTailLength)

/**
 * The state once nothing is heard. The revision moves with it, so a wait timed for hearing (its five-minute look) wakes
 * and times itself again.
 */
export const stopHearing = (current: PullRequestListenerState): PullRequestListenerState =>
  current.listening ? { listening: false, hearsComments: false, revision: current.revision + 1 } : current

const stopListening = (state: SubscriptionRef.SubscriptionRef<PullRequestListenerState>) => SubscriptionRef.update(state, stopHearing)

const runProcess = Effect.fn('gh event listen')(function* (input: {
  readonly key: ListenerKey
  readonly state: SubscriptionRef.SubscriptionRef<PullRequestListenerState>
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly events: ReadonlyArray<string>
  readonly heldAfterMs: number
}) {
  yield* Effect.annotateCurrentSpan({ repo: input.key.repo, number: input.key.number })
  const { key, state, spawner, events, heldAfterMs } = input
  let reachedListening = false
  let listenedAt: number | undefined
  let tail = ''
  let lineBuffer = ''
  let exitCode = 0
  const hearsComments = events.includes(commentEvent)
  // Every listening line is heard again at once, and its revision wakes a full look, so a stream that came back finds
  // what it missed during the cut.
  const listened = Effect.gen(function* () {
    if (listenedAt === undefined) listenedAt = yield* Clock.currentTimeMillis
    reachedListening = true
    yield* SubscriptionRef.update(state, current => ({ listening: true, hearsComments, revision: current.revision + 1 }))
  })
  const onLine = (raw: string) => {
    const line = raw.trim()
    if (line === listeningLine) return listened
    if (failureLines.some(prefix => line.startsWith(prefix))) return Effect.asVoid(SubscriptionRef.update(state, stopHearing))

    return Effect.void
  }
  const onStderr = (chunk: string) =>
    Effect.gen(function* () {
      tail = (tail + chunk).slice(-stderrTailLength)
      lineBuffer += chunk
      let newline = lineBuffer.indexOf('\n')
      while (newline >= 0) {
        const line = lineBuffer.slice(0, newline)
        lineBuffer = lineBuffer.slice(newline + 1)
        yield* onLine(line)
        newline = lineBuffer.indexOf('\n')
      }
      if (lineBuffer.length > lineBufferLength) lineBuffer = lineBuffer.slice(0, lineBufferLength)
    })
  const finishStderr = Effect.suspend(() => onLine(lineBuffer))

  const attempt = Effect.gen(function* () {
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        key.gh,
        ['event', 'listen', '--follow', '--resource', `https://github.com/${key.repo}/pull/${key.number}`, '--event', events.join(',')],
        { stdin: 'ignore', forceKillAfter: '1 second' },
      ),
    )
    const [, , code] = yield* Effect.all(
      [
        Stream.runForEach(handle.stdout, () => SubscriptionRef.update(state, current => ({ ...current, revision: current.revision + 1 }))),
        Stream.runForEach(Stream.decodeText(handle.stderr), onStderr).pipe(Effect.ensuring(finishStderr)),
        handle.exitCode,
      ],
      { concurrency: 3 },
    )
    exitCode = Number(code)
  })

  const settled = yield* Effect.result(attempt.pipe(Effect.scoped, Effect.ensuring(stopListening(state))))
  const detail = settled._tag === 'Failure' ? settled.failure.message : `exit ${exitCode}${tail.trim() === '' ? '' : `: ${failureLine(tail)}`}`
  const endedAt = yield* Clock.currentTimeMillis
  const held = listenedAt !== undefined && endedAt - listenedAt >= heldAfterMs

  return { reachedListening, held, detail } satisfies {
    readonly reachedListening: boolean
    readonly held: boolean
    readonly detail: string
  }
})

const listen = Effect.fn('pull request listener loop')(function* (input: {
  readonly key: ListenerKey
  readonly state: SubscriptionRef.SubscriptionRef<PullRequestListenerState>
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly retryBaseMs: number
}): Effect.fn.Return<void> {
  let committedFive = false
  let delayMs = input.retryBaseMs
  let logged = false
  while (true) {
    let outcome = yield* runProcess({ ...input, events: committedFive ? documentedEvents : allEvents, heldAfterMs: input.retryBaseMs })
    if (!committedFive && !outcome.held) {
      const fallback = yield* runProcess({ ...input, events: documentedEvents, heldAfterMs: input.retryBaseMs })
      if (fallback.reachedListening) committedFive = true
      outcome = fallback
    }
    if (outcome.held) delayMs = input.retryBaseMs
    const advice = outcome.held
      ? `it listens again in ${Durations.describe(delayMs)} and polls meanwhile`
      : outcome.reachedListening
        ? 'the stream ended at once and the pull request is polled meanwhile'
        : "update gh to 2.105.0 or later, or check that this account may read the repository's events"
    const line = `Pull request ${input.key.repo}#${input.key.number}: gh event listen stopped (${failureLine(outcome.detail)}); ${advice}`
    if (logged) yield* Effect.logDebug(line)
    else {
      logged = true
      yield* Effect.logInfo(line)
    }
    yield* Effect.sleep(Duration.millis(delayMs))
    if (!outcome.held) delayMs = Math.min(delayMs * 2, retryCeilingMs)
  }
})
