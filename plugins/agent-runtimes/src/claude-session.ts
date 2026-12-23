import { processState } from '@notrecode/kernel/process-state'
import { Deferred, Effect, FileSystem, Option, Path, Semaphore } from 'effect'
import { pinnedByPollsOnly } from './keeper/background-tasks.ts'
import { KeeperClient } from './keeper/client.ts'
import type { KeeperRecord } from './keeper/wire.ts'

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
 * The keeper id of a warm session: what the CLI is fixed to at spawn (its arguments, a resumed session aside, so a turn
 * that resumes the same session reuses it) and the thread. Another signature is another generation. The account is not
 * part of it: a turn leased on another account than the one the session runs on (a restart failed the run that drove it,
 * the next message leased elsewhere) reuses the live session instead of starting a second CLI on the same thread.
 */
const keeperIdOf = (input: { readonly threadId: string; readonly args: ReadonlyArray<string> }) => {
  const signature: Array<string> = []
  for (let index = 0; index < input.args.length; index += 1) {
    if (input.args[index] === '--resume') {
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

/** Which warm session goes first: one held only by polls, then an idle one, then one whose background task works. */
const reapRank = (record: KeeperRecord) => {
  if (pinnedByPollsOnly(record.background)) return 0
  return (record.background?.tasks ?? 0) === 0 ? 1 : 2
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
  yield* Effect.forEach(siblings, record => Effect.andThen(KeeperClient.reap(record), KeeperClient.finish({ home: input.home, runId: record.runId })), {
    discard: true,
  })

  return input.own
})

/**
 * Makes room for a new warm session: while `cap` or more idle ones run under this home, stop one, by `reapRank` and
 * then least recently used. A session answering a turn is never stopped, whichever server drives it; an idle one this
 * process never used (a previous server's) counts as the oldest.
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
  const oldestFirst = idle.toSorted((left, right) => reapRank(left.record) - reapRank(right.record) || left.used - right.used)
  const over = Math.max(0, oldestFirst.length - Math.max(0, input.cap - 1))
  yield* Effect.forEach(
    oldestFirst.slice(0, over),
    session =>
      Effect.andThen(
        KeeperClient.reap(session.record),
        Effect.sync(() => lastUsed.delete(session.id)),
      ),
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
    })}\n`
  return `${JSON.stringify({ type: 'user', message, uuid: input.uuid, session_id: '', parent_tool_use_id: null, priority: 'next' })}\n`
}

/**
 * What a warm Claude Code reads to stop the command its running turn is in, and nothing else (`interrupt-with-queued-
 * later.ndjson`, claude 2.1.332): it answers with the messages it still holds (`still_queued`) and starts the first one,
 * so a message already written with `priority: next` is delivered without being written a second time.
 */
const interruptInput = (requestId: string) => `${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } })}\n`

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
}
const turns = processState({ key: '@notrecode/agent-runtimes/claude-session#turns', make: () => new Map<string, WarmTurn>() })

/**
 * Wake turns reading a warm session now, by keeper: a live turn attaching to the same session folds them, so they settle
 * quietly and the live turn, which already reads the session, posts what is left once.
 */
const foldSignals = processState({ key: '@notrecode/agent-runtimes/claude-session#foldSignals', make: () => new Map<string, Set<Deferred.Deferred<void>>>() })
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

/**
 * The last line a turn of this process read from each warm session, under the keeper that printed it (`token`): a
 * keeper started again for the same session numbers its lines from 1, so another keeper's line says nothing.
 */
const lastReads = processState({
  key: '@notrecode/agent-runtimes/claude-session#lastReads',
  make: () => new Map<string, { readonly token: string; readonly seq: number }>(),
})

/**
 * The default cap on idle warm sessions for a machine with `totalBytes` of memory: one per 2 GB, at least 1 and at most
 * 16. A warm claude holds about 250 MB (245–270 MB RSS on a Linux CI host, plans/work/claude-runtime.md §5); the earlier quarter
 * of memory at 250 MB each let a 24 GB Mac keep 16 of them, about 4 GB, and it swapped (qs-2026-12-11b).
 */
const idleCapFor = (totalBytes: number) => Math.min(16, Math.max(1, Math.floor(totalBytes / 2 / 1024 ** 3)))

export const ClaudeSessions = {
  steerInput,
  interruptInput,
  /** The warm turn a run is answering in this process, if any. */
  turnOf: (runId: string): WarmTurn | undefined => turns.get(runId),
  follow: (runId: string, turn: WarmTurn) => void turns.set(runId, turn),
  unfollow: (runId: string) => void turns.delete(runId),
  /** A wake turn's stop signal: `folded` completes when a live turn takes the session over. */
  wakeFold: (id: string) => {
    const deferred = Deferred.makeUnsafe<void>()
    const signals = foldSignals.get(id) ?? new Set<Deferred.Deferred<void>>()
    signals.add(deferred)
    foldSignals.set(id, signals)
    return {
      folded: Deferred.await(deferred),
      end: () => {
        signals.delete(deferred)
        if (signals.size === 0) foldSignals.delete(id)
      },
    }
  },
  /** A live turn is attaching to the session: every wake turn reading it folds into it. */
  foldWakes: (id: string) => {
    for (const signal of foldSignals.get(id) ?? []) Deferred.doneUnsafe(signal, Effect.void)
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
