import { processState } from '@notrecode/kernel/process-state'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Deferred, Effect, FileSystem, Option, Path, Schedule, Semaphore } from 'effect'
import { pinnedByPollsOnly } from './keeper/background-tasks.ts'
import { KeeperClient } from './keeper/client.ts'
import type { KeeperRecord } from './keeper/wire.ts'
import { SessionLines } from './session-lines.ts'

/**
 * The warm Claude Code sessions of this process (plans/work/claude-runtime.md D1): one `claude -p --input-format
 * stream-json` per thread and launch generation, kept under its own keeper between turns. Off unless
 * `agent-runtimes.claudeSessions` is on. The keeper reaps an idle one by itself (`idleMs`); this pool bounds how many idle
 * ones stay warm, and never refuses or delays a turn: over the cap, the least recently used idle session is stopped first.
 */

/** FNV-1a, 64 bits, as hex: a stable, short name for a session's identity (thread, launch signature). */
const fnv = (text: string) => {
  let hash = 0xcbf29ce484222325n
  for (const char of new TextEncoder().encode(text)) {
    hash ^= BigInt(char)
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * The keeper id of a warm session: what the CLI is fixed to at spawn (its arguments, a resumed or copied session aside, so a
 * turn that resumes the same session reuses it) and the thread. Another signature is another generation. The account is not
 * part of it: a turn leased on another account than the one the session runs on (a restart failed the run that drove it,
 * the next message leased elsewhere) reuses the live session instead of starting a second CLI on the same thread.
 */
const keeperIdOf = (input: { readonly threadId: string; readonly args: ReadonlyArray<string> }) => {
  const signature: Array<string> = []
  for (let index = 0; index < input.args.length; index += 1) {
    if (input.args[index] === '--fork-session') continue
    if (input.args[index] === '--resume' || input.args[index] === '--resume-session-at') {
      index += 1
      continue
    }
    signature.push(input.args[index] ?? '')
  }
  return `session-${fnv([input.threadId, ...signature].join('\u0000'))}`
}

/** When each warm session of this process last ended a turn, and the ones answering a turn now. */
const lastUsed = processState({ key: '@notrecode/agent-runtimes/claude-session#lastUsed', make: () => new Map<string, number>() })
const inFlight = processState({ key: '@notrecode/agent-runtimes/claude-session#inFlight', make: () => new Set<string>() })

const prefix = 'session-'

/** Which warm session goes first: one held only by polls, then an idle one. None for one whose background task works. */
const reapRank = (record: KeeperRecord) => {
  if (pinnedByPollsOnly(record.background)) return 0
  return (record.background?.tasks ?? 0) === 0 ? 1 : null
}

/** The keeper ids of the warm sessions whose records are under this home. */
const sessionIds = Effect.fn('claude session ids')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.dirname(KeeperClient.recordOf({ path, home, runId: 'any' }))
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

  return names.filter(name => name.startsWith(prefix) && name.endsWith('.json')).map(name => name.slice(0, -'.json'.length))
})

/**
 * The keeper a live turn of a thread runs on: `own`, the id its launch hashes into, unless a live session of the thread
 * runs under another id (a server whose launch differs: a build that changed the signature, another model). That one
 * is never run beside: answering a turn or running background work it is adopted, so no work is cut; idle it is
 * stopped, so the new launch takes effect (incident 2026-12-18, two `claude --resume` on one session).
 */
const keeperIdFor = Effect.fn('claude session keeper id')(function* (input: { readonly home: string; readonly threadId: string; readonly own: string }) {
  if (Option.isSome(yield* KeeperClient.find({ home: input.home, runId: input.own }))) return input.own
  const others = yield* Effect.forEach(
    (yield* sessionIds(input.home)).filter(id => id !== input.own),
    id => KeeperClient.find({ home: input.home, runId: id }),
    { concurrency: 'unbounded' },
  )
  const siblings = others.flatMap(each => (Option.isSome(each) && each.value.threadId === input.threadId ? [each.value] : []))
  const busy = siblings.find(record => record.answering === true || (record.background?.tasks ?? 0) > 0)
  if (busy !== undefined) return busy.runId
  const kept = yield* Effect.forEach(siblings, record =>
    Effect.gen(function* () {
      // Another server's turn joined it since its record was read: this turn joins it too.
      if ((yield* KeeperClient.reap(record)) === 'kept') return [record.runId]
      yield* KeeperClient.finish({ home: input.home, runId: record.runId })

      return []
    }),
  )

  return kept.flat()[0] ?? input.own
})

/**
 * Makes room for a new warm session: while `cap` or more idle ones run under this home, stop one, by `reapRank` and
 * then least recently used. A session answering a turn is never stopped, whichever server drives it; an idle one this
 * process never used (a previous server's) counts as the oldest. One whose background task works counts towards the cap
 * and is never stopped, so the cap can be exceeded: its CLI would run on without reading. A session a turn joined since
 * it was listed stays open: its keeper refuses (`KeeperClient.reap`).
 */
const makeRoom = Effect.fn('claude session make room')(function* (input: { readonly home: string; readonly cap: number }) {
  const ids = yield* sessionIds(input.home)
  const found = yield* Effect.forEach(
    ids.filter(id => !inFlight.has(id)),
    id =>
      Effect.map(KeeperClient.find({ home: input.home, runId: id }), record => Option.map(record, live => ({ id, used: lastUsed.get(id) ?? 0, record: live }))),
    { concurrency: 'unbounded' },
  )
  // `inFlight` knows only this process's turns: a turn re-attached after a restart, or another server's, is answering too.
  const idle = found.flatMap(each => (Option.isSome(each) && each.value.record.answering !== true ? [each.value] : []))
  const oldestFirst = idle
    .flatMap(each => {
      const rank = reapRank(each.record)

      return rank === null ? [] : [{ ...each, rank }]
    })
    .toSorted((left, right) => left.rank - right.rank || left.used - right.used)
  const over = Math.min(oldestFirst.length, Math.max(0, idle.length - Math.max(0, input.cap - 1)))
  yield* Effect.forEach(
    oldestFirst.slice(0, over),
    session =>
      Effect.map(KeeperClient.reap(session.record), outcome => {
        if (outcome === 'closed') lastUsed.delete(session.id)
      }),
    {
      discard: true,
    },
  )

  return over
})

/**
 * What a warm Claude Code reads to take a message while a turn runs (claude 2.1.332, recorded in claude-live): `next`
 * joins the running turn at its next tool boundary, or becomes the turn after it; `now` first interrupts the running
 * turn (`control_request` interrupt, answered with the interrupted result), then sends the message as the next turn.
 */
const steerInput = (input: {
  readonly text: string
  readonly images: ReadonlyArray<{ readonly mediaType: string; readonly base64: string }>
  readonly uuid: string
  readonly mode: 'next-step' | 'now'
  readonly requestId: string
}) => {
  const message = {
    role: 'user',
    content: [
      { type: 'text', text: input.text },
      ...input.images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64 } })),
    ],
  }
  if (input.mode === 'now')
    return `${JSON.stringify({ type: 'control_request', request_id: input.requestId, request: { subtype: 'interrupt' } })}\n${JSON.stringify({
      type: 'user',
      message,
      uuid: input.uuid,
      session_id: '',
      parent_tool_use_id: null,
      priority: 'now',
    })}\n`
  return `${JSON.stringify({ type: 'user', message, uuid: input.uuid, session_id: '', parent_tool_use_id: null, priority: 'next' })}\n`
}

/** The line of a message a person takes now, for a CLI that gave it back: before every other one it holds. */
const takenInput = (input: {
  readonly text: string
  readonly images: ReadonlyArray<{ readonly mediaType: string; readonly base64: string }>
  readonly uuid: string
}) =>
  `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: input.text },
        ...input.images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64 } })),
      ],
    },
    uuid: SessionLines.takenNow(input.uuid),
    session_id: '',
    parent_tool_use_id: null,
    priority: 'now',
  })}\n`

/**
 * What a warm Claude Code reads to give back a message it holds. It answers `cancelled: false` for one it already took.
 */
const withdrawInput = (input: { readonly requestId: string; readonly uuid: string }) =>
  `${JSON.stringify({ type: 'control_request', request_id: input.requestId, request: { subtype: 'cancel_async_message', message_uuid: input.uuid } })}\n`

/**
 * What a warm Claude Code reads to stop the command its running turn is in, and nothing else (`interrupt-with-queued-
 * later.ndjson`, claude 2.1.332): it answers with the messages it still holds (`still_queued`) and starts its oldest, which
 * is why the message a person takes is withdrawn first and written again as `now` (`WarmTurn.take`).
 */
const interruptInput = (requestId: string) => `${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } })}\n`

/**
 * What a warm Claude Code reads to move the command its turn is in to the background, as Ctrl+B does in its terminal
 * (`background_tasks`, in claude 2.1.354): the command goes on, its call answers with its task id, and the CLI reads the
 * messages it holds. A CLI that does not know the request answers with an error and goes on.
 */
const backgroundInput = (requestId: string) =>
  `${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'background_tasks' } })}\n`

/**
 * What a warm Claude Code reads to stop one of its background tasks (`stop-one-task-2.1.354.ndjson`): the others and the
 * turn go on, and no turn starts for it. Its answer says `success` for a task that is not there too, so only the task's
 * own `task_notification` proves the stop.
 */
const stopTaskInput = (input: { readonly requestId: string; readonly taskId: string }) =>
  `${JSON.stringify({ type: 'control_request', request_id: input.requestId, request: { subtype: 'stop_task', task_id: input.taskId } })}\n`

const newRequestId = () => `req_${WallClock.randomId().replaceAll('-', '').slice(0, 12)}`

/** How long a person's message waits behind a command before the command makes way: a quick one ends sooner. */
const makesWayAfter = '2 seconds'

/** The CLI moves only what runs when it is asked, and a turn may start its next command before it reads: asked again. */
const askAgain = Schedule.min([Schedule.exponential('2 seconds'), Schedule.spaced('30 seconds')])

/**
 * What an ask to move the running command did: it `moved`, there was `nothing` to move, or the CLI is too old to know the
 * request (`unsupported`).
 */
export type CommandMovement = 'moved' | 'nothing' | 'unsupported'

/** How Claude Code's error answer to a control request it does not know starts (claude 2.1.354). */
export const unknownRequest = 'Unsupported control request subtype'

/** The CLI answers an ask to move its command in about 10 ms: one that says nothing this long is not waited for. */
const answersWithin = '500 millis'

/**
 * A warm-session turn this process follows now, by run: how to write to its CLI's stdin while it runs (a steer, plans
 * S9), and where each written message is. The turn waits for the result of every message a reservation `expect`s.
 */
export interface WarmTurn {
  readonly threadId: string
  readonly write: (text: string) => Effect.Effect<void>
  /**
   * Joins the turn before the steer's message exists: the turn does not settle until the reservation `expect`s that
   * message (it then answers it: a steer joins the running turn, or becomes the CLI's next one) or is `release`d. None
   * once the turn settled: it reads no more lines, so the steer must start a turn of its own.
   */
  readonly reserve: Effect.Effect<
    Option.Option<{
      readonly expect: (uuid: string) => Effect.Effect<{ readonly delivered: Deferred.Deferred<void>; readonly applied: Deferred.Deferred<void> }>
      readonly release: Effect.Effect<void>
    }>
  >
  /**
   * Whether the turn still waits on the message `uuid`: posted to its CLI, neither read (the CLI started it) nor answered
   * yet. A press that asks for an interrupt reads this first: a message the CLI already reads is not one an interrupt can
   * take, and cutting the command in flight would lose work nobody asked to lose.
   */
  readonly holds: (uuid: string) => Effect.Effect<boolean>
  /** Keeps the line that sends `uuid` again (`takenInput`), until the CLI starts it. */
  readonly keepLine: (uuid: string, line: string) => Effect.Effect<void>
  /** The line kept for `uuid`; undefined when another server posted it. */
  readonly keptLine: (uuid: string) => Effect.Effect<string | undefined>
  /**
   * Takes the message `uuid` now: the CLI gives it back, its command is stopped, and `line` goes in before every other
   * message it holds (`interrupt-with-second-first.ndjson`: started 61 to 125 ms later). A bare interrupt started the
   * oldest one instead, so a person's message waited for a whole other turn (12.1 s, 2026-12-23). `waiting`: the CLI did
   * not answer in time; the message still goes once it does.
   */
  readonly take: (uuid: string, line: string) => Effect.Effect<'taken' | 'waiting'>
  /** What the `backgroundInput` ask `requestId` did, once the CLI answers; registered before it is written. */
  readonly movement: (requestId: string) => Effect.Effect<Deferred.Deferred<CommandMovement>>
  /** Waits until the CLI reads the message `uuid`; at once for one this turn does not know. */
  readonly taken: (uuid: string) => Effect.Effect<void>
  /** Whether a person stopped this turn: a message that joins it from here on is not written, and goes back to the queue. */
  readonly stopping: () => boolean
}
const turns = processState({ key: '@notrecode/agent-runtimes/claude-session#turns', make: () => new Map<string, WarmTurn>() })

/**
 * Has the command a person's message waits behind make way for it, for as long as the CLI holds that message and the turn
 * is followed. The command is moved, never cut. A CLI too old to move one is asked once: true, so the caller can say why
 * the message goes on waiting.
 */
const makeWay = Effect.fn('command makes way')(function* (input: { readonly warm: WarmTurn; readonly messageId: string }) {
  const ask = Effect.gen(function* () {
    const waits = [...turns.values()].includes(input.warm) && (yield* input.warm.holds(input.messageId))
    if (!waits) return 'over' as const
    const requestId = newRequestId()
    const answer = yield* input.warm.movement(requestId)
    yield* input.warm.write(backgroundInput(requestId))
    const did = yield* Effect.timeoutOption(Deferred.await(answer), answersWithin)

    return Option.contains(did, 'unsupported') ? ('too-old' as const) : ('waits' as const)
  })
  const end = yield* Effect.sleep(makesWayAfter).pipe(
    Effect.andThen(Effect.repeat(ask, { schedule: askAgain, until: state => state !== 'waits' })),
    Effect.raceFirst(Effect.as(input.warm.taken(input.messageId), 'over' as const)),
  )

  return end === 'too-old'
})

/** How long the CLI has to read a message once its command moved; the recorded one took 0.8 s. */
const readsWithin = '2 seconds'

/**
 * Moves the command a pressed message waits behind, and gives the CLI the time to read that message. Only a command that
 * moved is worth that time: with none to move (the model is writing) this ends as soon as the CLI says so, and the press
 * interrupts the turn at once.
 */
const moveCommand = Effect.fn('command moves for a press')(function* (input: {
  readonly warm: Pick<WarmTurn, 'write' | 'movement' | 'taken'>
  readonly messageId: string
}) {
  const requestId = newRequestId()
  const answer = yield* input.warm.movement(requestId)
  yield* input.warm.write(backgroundInput(requestId))
  const read = input.warm.taken(input.messageId)
  const moved = yield* Effect.timeoutOption(Effect.raceFirst(Deferred.await(answer), Effect.as(read, 'nothing' as const)), answersWithin)
  if (Option.contains(moved, 'moved')) yield* Effect.timeoutOption(read, readsWithin)
})

/**
 * A message its sender wants read at once: the command it waits behind goes on in the background, and only a turn with
 * nothing to move, or one that still holds the message after the move, is interrupted for it (`WarmTurn.take`).
 */
const readNow = Effect.fn('message is read now')(function* (input: { readonly warm: WarmTurn; readonly messageId: string; readonly line: string }) {
  yield* moveCommand(input)
  if (yield* input.warm.holds(input.messageId)) yield* input.warm.take(input.messageId, input.line)
})

/** A wake turn that reads a session, as a live turn that takes the session over sees it. */
interface FoldSignal {
  readonly folded: Deferred.Deferred<void>
  /** The wake left the session. */
  readonly gone: Deferred.Deferred<void>
  applied: number
  asking: boolean
  /** The last line the live turn leaves to the wake; undefined while no live turn takes over. */
  through: number | undefined
}

const foldWhenRead = (signal: FoldSignal) => {
  if (signal.through !== undefined && (signal.asking || signal.applied >= signal.through)) Deferred.doneUnsafe(signal.folded, Effect.void)
}

/**
 * Wake turns reading a warm session now, by keeper: a live turn attaching to the same session folds them, so they settle
 * quietly and the live turn, which already reads the session, posts what is left once.
 */
const foldSignals = processState({ key: '@notrecode/agent-runtimes/claude-session#foldSignals', make: () => new Map<string, Set<FoldSignal>>() })
/** The live turns reading each warm session now, by run: a wake run never attaches beside another one. */
const liveTurns = processState({ key: '@notrecode/agent-runtimes/claude-session#liveTurns', make: () => new Map<string, Set<string>>() })

/** The turns of each thread that look for its keeper or start one now, or wait to. */
const startLocks = processState({
  key: '@notrecode/agent-runtimes/claude-session#startLocks',
  make: () => new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>(),
})

/**
 * One turn of a thread at a time finds, ends and starts its session's keeper (in this process). By thread, not by keeper
 * id: a turn also ends the thread's idle sessions under other ids. `release` may be called when it is not held; leaving
 * the scope releases it too.
 */
const startLock = Effect.fnUntraced(function* (threadId: string) {
  // Read, counted and stored in one step: a last user leaving in between would drop the entry, and two turns would each
  // hold their own lock.
  const lock = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const shared = startLocks.get(threadId) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 }
      shared.users += 1
      startLocks.set(threadId, shared)

      return shared
    }),
    shared =>
      Effect.sync(() => {
        shared.users -= 1
        if (shared.users === 0) startLocks.delete(threadId)
      }),
  )
  let held = false
  const release = Effect.suspend(() => {
    if (!held) return Effect.void
    held = false
    return Effect.asVoid(lock.semaphore.release(1))
  })
  const take = Effect.uninterruptibleMask(restore =>
    Effect.suspend(() =>
      held
        ? Effect.void
        : Effect.andThen(
            restore(lock.semaphore.take(1)),
            Effect.sync(() => {
              held = true
            }),
          ),
    ),
  )
  yield* Effect.addFinalizer(() => release)

  return { take, release }
})

export type StartLock = Effect.Success<ReturnType<typeof startLock>>

/**
 * The last line a turn of this process read from each warm session, under the keeper that printed it (`token`): a
 * keeper started again for the same session numbers its lines from 1, so another keeper's line says nothing.
 */
const lastReads = processState({
  key: '@notrecode/agent-runtimes/claude-session#lastReads',
  make: () => new Map<string, { readonly token: string; readonly seq: number }>(),
})

/** The requests of warm CLIs a turn of this process answers now, by session and request: how many turns hold one, and whether it was answered. */
const heldAsks = processState({
  key: '@notrecode/agent-runtimes/claude-session#heldAsks',
  make: () => new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number; answered: boolean }>(),
})

/**
 * Answers one request of a warm CLI once: two turns of a thread can find it open, and the person is asked by one of them.
 * The other waits, and asks only when the first left without an answer (it was stopped, or a wake turn folded).
 */
const answerOnce = <A, E, R>(key: string, answer: Effect.Effect<A, E, R>): Effect.Effect<void, E, R> =>
  Effect.suspend(() => {
    const held = heldAsks.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0, answered: false }
    held.users += 1
    heldAsks.set(key, held)
    const once = Effect.suspend(() =>
      held.answered
        ? Effect.void
        : Effect.andThen(
            answer,
            Effect.sync(() => {
              held.answered = true
            }),
          ),
    )

    return held.semaphore
      .withPermits(1)(once)
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            held.users -= 1
            if (held.users === 0) heldAsks.delete(key)
          }),
        ),
      )
  })

/**
 * The default cap on idle warm sessions for a machine with `totalBytes` of memory: one per 2 GB, at least 1 and at most
 * 16. A warm claude holds about 250 MB (245–270 MB RSS on a Linux CI host, plans/work/claude-runtime.md §5); the earlier quarter
 * of memory at 250 MB each let a 24 GB Mac keep 16 of them, about 4 GB, and it swapped (qs-2026-12-11b).
 */
const idleCapFor = (totalBytes: number) => Math.min(16, Math.max(1, Math.floor(totalBytes / 2 / 1024 ** 3)))

export const ClaudeSessions = {
  sessionIds,
  steerInput,
  interruptInput,
  takenInput,
  withdrawInput,
  backgroundInput,
  stopTaskInput,
  newRequestId,
  makeWay,
  moveCommand,
  readNow,
  /** The warm turn a run is answering in this process, if any. */
  turnOf: (runId: string): WarmTurn | undefined => turns.get(runId),
  /**
   * The warm turn that answers a thread in this process now, `beside` the run a message was sent to: a turn of the
   * thread's own before a wake run, which only reads what its CLI prints by itself.
   */
  liveTurnOf: (threadId: string, beside: string): { readonly runId: string; readonly turn: WarmTurn } | undefined => {
    const found = [...turns].flatMap(([runId, turn]) => (turn.threadId === threadId && runId !== beside ? [{ runId, turn }] : []))
    return found.find(each => !each.runId.startsWith('wake-')) ?? found[0]
  },
  follow: (runId: string, turn: WarmTurn) => void turns.set(runId, turn),
  unfollow: (runId: string) => void turns.delete(runId),
  /** The stop signal of a wake turn that reads from line `after`: `folded` completes when a live turn takes over (`foldWakes`). */
  wakeFold: (id: string, after: number) => {
    const signal: FoldSignal = { folded: Deferred.makeUnsafe<void>(), gone: Deferred.makeUnsafe<void>(), applied: after, asking: false, through: undefined }
    const signals = foldSignals.get(id) ?? new Set<FoldSignal>()
    signals.add(signal)
    foldSignals.set(id, signals)
    return {
      folded: Deferred.await(signal.folded),
      /** The wake did all it does for the session's lines up to `seq`. */
      applied: (seq: number) => {
        signal.applied = seq
        foldWhenRead(signal)
      },
      /** The wake waits for a person's answer, or no longer does. */
      asking: (asking: boolean) => {
        signal.asking = asking
        foldWhenRead(signal)
      },
      end: () => {
        signals.delete(signal)
        if (signals.size === 0) foldSignals.delete(id)
        Deferred.doneUnsafe(signal.gone, Effect.void)
      },
    }
  },
  /**
   * A live turn takes the session over: every wake turn reading it folds once it did its work for the lines up to
   * `through`, which the live turn leaves to it. One that waits for a person folds at once: the live turn asks again.
   * The effect ends when they left.
   */
  foldWakes: (id: string, through: number): Effect.Effect<void> => {
    const signals = [...(foldSignals.get(id) ?? [])]
    for (const signal of signals) {
      signal.through = Math.min(signal.through ?? through, through)
      foldWhenRead(signal)
    }

    return Effect.forEach(signals, signal => Deferred.await(signal.gone), { discard: true })
  },
  /** A live turn of the session starts reading it, so a wake run must fold instead of attaching beside it. */
  liveBegin: (id: string, runId: string) => {
    const running = liveTurns.get(id) ?? new Set<string>()
    running.add(runId)
    liveTurns.set(id, running)
  },
  liveEnd: (id: string, runId: string) => {
    const running = liveTurns.get(id)
    if (running === undefined) return
    running.delete(runId)
    if (running.size === 0) liveTurns.delete(id)
  },
  /** Whether a live turn other than `exceptRunId` reads the session now (the watcher's own turn is not one). */
  liveBusy: (id: string, exceptRunId?: string) => {
    const running = liveTurns.get(id)
    if (running === undefined) return false
    return [...running].some(runId => runId !== exceptRunId)
  },
  /** Notes that a turn read line `seq` of the session. */
  read: (input: { readonly keeperId: string; readonly token: string; readonly seq: number }) => {
    const known = lastReads.get(input.keeperId)
    if (known?.token === input.token && known.seq >= input.seq) return
    lastReads.set(input.keeperId, { token: input.token, seq: input.seq })
  },
  /** The last line a turn read from the session's current keeper; undefined when none did in this process. */
  lastRead: (input: { readonly keeperId: string; readonly token: string }) => {
    const known = lastReads.get(input.keeperId)
    return known?.token === input.token ? known.seq : undefined
  },
  startLock,
  /** How many turns of a thread hold its start lock or wait for it. */
  startingIn: (threadId: string) => startLocks.get(threadId)?.users ?? 0,
  answerOnce,
  keeperIdOf,
  keeperIdFor,
  idleCapFor,
  makeRoom,
  begin: (id: string) => void inFlight.add(id),
  end: (id: string, at: number) => {
    inFlight.delete(id)
    lastUsed.set(id, at)
  },
} as const
