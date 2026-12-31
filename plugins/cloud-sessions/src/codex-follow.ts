import { codexEvents } from '@notrecode/agent-runtime-contracts/codex-lines'
import { Duration, Effect, Option, Schedule, Schema, Stream } from 'effect'
import { type CloudRecords, type CloudSessionChange, leaseRenewal } from './records.ts'

const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ type: Schema.Literals(['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'item.completed', 'error']) }),
  ),
)

/** What a started `codex exec --cloud --json` gives. A failure of any part means its end was not seen. */
export interface CodexOutput<E, R> {
  readonly lines: Stream.Stream<string, E, R>
  readonly errors: Effect.Effect<string, E, R>
  readonly exitCode: Effect.Effect<number, E, R>
  /** Asks the process to stop its turn, as Ctrl-C does. */
  readonly interrupt: Effect.Effect<void, E, R>
}

interface Seen {
  readonly remote: string | null
  readonly over: boolean
  readonly error: string | null
  /** The lines stopped being readable: one that was printed may be missing. */
  readonly cut: boolean
}
const nothing: Seen = { remote: null, over: false, error: null, cut: false }

const shortened = (text: string, limit = 500) => (text.length > limit ? `${text.slice(0, limit)}…` : text)

/** How much of an answer the record keeps. */
const answerLimit = 4_000

/** How soon a stop asked by any process reaches the one that follows. */
const stopLook = Duration.seconds(1)

/** When a fact could not be stored, why is written as soon as the database takes it again. */
const reasonRetry = { schedule: Schedule.spaced('5 seconds'), times: 6 }

/**
 * Reads Codex's own words (openai/codex rust-v0.180.0, `codex-rs/exec/src`). Shapes come from that source, not from a
 * real session.
 */
class CodexWords {
  /** What one stdout line proves; null when it says nothing about the turn itself. */
  static readonly line = (text: string): CloudSessionChange | null => {
    const type = Option.getOrNull(decodeLine(text))?.type
    if (type === undefined) return null
    if (type === 'turn.started') return { event: 'accepted' }
    const event = Option.getOrElse(codexEvents(text), () => [])[0]
    if (event?._tag === 'Session') return { remote: event.sessionId }
    // `error` alone may be a retry Codex is about to make: only `turn.failed` ends the turn.
    if (event?._tag === 'Failure') {
      const detail = shortened(event.message)
      return type === 'turn.failed' ? { event: 'failed', detail } : { detail }
    }
    if (event?._tag === 'Text') return { answer: shortened(event.text, answerLimit) }
    if (type !== 'turn.completed') return null
    if (event?._tag !== 'Usage') return { event: 'completed', detail: null }
    const { inputTokens, outputTokens, cachedTokens } = event

    // A cloud turn reports zeros (openai/codex#68605): that is "not counted", not "free".
    return { event: 'completed', detail: null, ...(inputTokens + outputTokens === 0 ? {} : { usage: { inputTokens, outputTokens, cachedTokens } }) }
  }

  /** What the end of the process proves, when no line ended the turn. */
  static readonly end = (seen: Seen, errors: string, exitCode: number | null): CloudSessionChange => {
    const doubtful = /Check Cloud thread (\S+) \(message ([^\s)]+)\) before retrying submission/u.exec(errors)
    if (doubtful !== null)
      return { event: 'lost', remote: doubtful[1] ?? seen.remote, message: doubtful[2] ?? null, detail: 'Codex lost its connection while it sent the message.' }
    if (/is waiting for approval or user input/u.test(errors))
      return { event: 'asked', detail: 'Codex waits for a permission request or an answer in the session.' }
    if (/Could not recover the Cloud reply/u.test(errors)) return { event: 'completed', detail: 'The turn ended, and its answer could not be read here.' }
    const last = errors
      .split('\n')
      .map(line => line.trim())
      .findLast(line => line !== '')
    const said = seen.error ?? (last === undefined ? null : shortened(last))
    // Codex names the thread before it sends anything, so an end that was seen without that name sent nothing.
    if (seen.remote === null && exitCode !== null && exitCode !== 0) return { event: 'notSent', detail: said ?? `Codex ended with code ${exitCode}.` }

    return { event: 'lost', detail: said ?? 'Codex ended without saying how the turn did.' }
  }
}

/**
 * Follows one message of a Codex cloud session to the end of its process and keeps the record up to date: the session id
 * is stored as soon as Codex prints it, before the message goes out. It never sends anything. A fact that cannot be stored
 * ends the follow, and the reason is the error here and, once the database takes it, the detail of the session.
 */
export const followCodex = <E, R>(records: CloudRecords, session: { readonly id: string; readonly turn: number }, output: CodexOutput<E, R>) => {
  const { id, turn } = session
  /** The change is kept beside the failure, so the ids Codex already named are not lost with it. */
  const learn = (change: CloudSessionChange) =>
    Effect.tapError(records.learn(id, turn, change), error =>
      records
        .learn(id, turn, { ...change, event: 'lost', detail: `Following stopped: ${shortened(error.message)}` })
        .pipe(Effect.retry(reasonRetry), Effect.ignore),
    )
  const read = output.lines.pipe(
    Stream.catch(() => Stream.make(null)),
    Stream.runFoldEffect(
      () => nothing,
      (seen: Seen, text: string | null) => {
        if (text === null) return Effect.succeed({ ...seen, cut: true })
        const change = CodexWords.line(text)
        if (change === null) return Effect.succeed(seen)

        return Effect.as(learn(change), {
          remote: change.remote ?? seen.remote,
          over: seen.over || change.event === 'completed' || change.event === 'failed',
          error: change.detail ?? seen.error,
          cut: seen.cut,
        })
      },
    ),
  )
  const follow = Effect.gen(function* () {
    const [seen, errors, exitCode] = yield* Effect.all(
      [read, Effect.orElseSucceed(output.errors, () => ''), Effect.orElseSucceed(output.exitCode, () => null)],
      { concurrency: 'unbounded' },
    )
    if (!seen.over) yield* learn(CodexWords.end(seen, errors, seen.cut ? null : exitCode))
  })
  const alive = Effect.forever(Effect.andThen(Effect.sleep(leaseRenewal), Effect.ignore(records.renew(id, turn))))
  const stop = records.stopAsked(id, turn).pipe(
    Effect.orElseSucceed(() => false),
    Effect.repeat({ schedule: Schedule.spaced(stopLook), until: asked => asked }),
    Effect.andThen(Effect.ignore(output.interrupt)),
    Effect.andThen(Effect.never),
  )

  return Effect.raceFirst(follow, Effect.raceFirst(alive, stop))
}
