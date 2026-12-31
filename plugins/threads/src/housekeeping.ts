import { Participants, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { Clock, Duration, Effect, Option } from 'effect'
import type { ArchiveHold, HousekeepingThread, Thread, ThreadsStorageFailure } from './contracts.ts'
import { threadsArchive, threadsArchiveHolds, threadsDelete, threadsUnlistedKinds } from './contracts.ts'
import { threadsArchiveMessages } from './message-archive-contracts.ts'
import type { ThreadsStore } from './store.ts'

/** Auto-archive: a thread idle long enough is settled, then archived once the archive threshold (total idle) passes. */
export interface ThreadsHousekeepingOptions {
  /** No write for this long and the thread counts as settled, the state `threads.housekeeping` reports. Default 6 hours. */
  readonly settleAfter: Duration.Input
  /** No write for this long and the sweep archives the thread: total idle, not settle plus this. Default 7 days. */
  readonly archiveAfter: Duration.Input
  /** How often the sweep looks for idle threads. Default 1 hour. */
  readonly sweepEvery: Duration.Input
  /**
   * No write for this long and nothing ever sent in it: the sweep archives the empty draft. Absent, empty drafts wait
   * for `archiveAfter` like any thread.
   */
  readonly archiveEmptyAfter?: Duration.Input
  /** A per-thread decision (the `threads.autoArchive` setting): `true` keeps the thread out of this sweep. */
  readonly keep: (thread: string) => Effect.Effect<boolean, never, Kernel>
  /** Skip a thread a plugin reports unfinished work on (`threads.archiveHolds`). Default true. */
  readonly respectHolds?: boolean
  /** Archived this many days ago and the sweep moves the thread's messages to a segment (`threads.archiveMessages`). Absent, they stay. */
  readonly archiveMessagesAfterDays?: number
}

/** The defaults the built-in wires and `threads.housekeeping` reports when no sweeper runs. */
const defaultHousekeeping = { settleAfter: '6 hours', archiveAfter: '7 days', sweepEvery: '1 hour' } as const

const housekeeper = { id: 'threads:housekeeping', kind: 'service' } as const

/** Background work waits this long after boot, so a one-shot CLI command never pays for it. */
const startAfter = Duration.minutes(1)

/** A run in one of these states still needs the thread: archiving it would hide work in flight. */
const liveRunStates = ['queued', 'running', 'waitingApproval', 'waiting', 'paused'] as const

const millis = (input: Duration.Input): number => Duration.toMillis(input)

/** When a thread counts as settled, and the earliest instant it may be archived: both read from its last write. */
const settlementOf = (input: { readonly usedAt: number; readonly settleAfter: Duration.Input; readonly archiveAfter: Duration.Input }) => ({
  settledAt: input.usedAt + millis(input.settleAfter),
  archivesAt: input.usedAt + millis(input.archiveAfter),
})

type KeptReason = 'queued' | 'run' | 'setting' | 'held' | 'watched'

interface Verdict {
  readonly kept: KeptReason | null
  readonly holds: ReadonlyArray<ArchiveHold>
}

const nothingKeeps: Verdict = { kept: null, holds: [] }

/** Whether a person has the thread open right now. */
type IsWatched = (thread: string) => boolean

const unreadableHolds: ArchiveHold = {
  by: 'threads',
  reason: 'the archive holds could not be read',
  hint: 'Check the logs for the failing plugin; the next sweep asks again.',
}

/** An idle thread with its open forks that have no row of their own, and the last write in any of them. */
interface IdleThread {
  readonly thread: Thread
  readonly with: ReadonlyArray<string>
  readonly usedAt: number
}

/**
 * The threads with no write since `before`, together with the forks lists leave out (a side chat): such a fork is archived
 * with its thread and never on its own, and its thread is not idle while it is used.
 */
const idleTogether = Effect.fn('threads idle.together')(function* (input: {
  readonly store: ThreadsStore
  readonly before: number
  readonly project?: string | undefined
}) {
  const { kinds } = yield* (yield* Kernel).invoke(threadsUnlistedKinds, {})
  const idle = yield* input.store.idleSince({ before: input.before, project: input.project })
  const forks = yield* input.store.unlistedForksOf({ threads: idle.map(thread => thread.id), unlisted: kinds })
  const belongs = new Set(forks.map(fork => fork.thread_id))
  const below = Map.groupBy(forks, fork => fork.parent_thread)

  return idle.flatMap((thread): ReadonlyArray<IdleThread> => {
    if (belongs.has(thread.id)) return []
    const own = below.get(thread.id) ?? []
    const usedAt = own.reduce((last, fork) => Math.max(last, fork.updated_at), thread.updatedAt)

    return usedAt > input.before ? [] : [{ thread, with: own.map(fork => fork.thread_id), usedAt }]
  })
})

/** Why a settled thread is kept out of a sweep (`kept: null` when nothing keeps it), with the holds plugins reported. */
const keepReason = Effect.fn('keep reason')(function* (input: {
  readonly thread: string
  readonly store: ThreadsStore
  readonly keep: (thread: string) => Effect.Effect<boolean, never, Kernel>
  readonly respectHolds: boolean
  readonly isWatched: IsWatched
}): Effect.fn.Return<Verdict, ThreadsStorageFailure, Kernel> {
  const none: ReadonlyArray<ArchiveHold> = []
  // Archiving closes the thread's tab, also under somebody reading it.
  if (input.isWatched(input.thread)) return { kept: 'watched' as const, holds: none }
  if (yield* input.store.hasQueued(input.thread)) return { kept: 'queued' as const, holds: none }
  if (yield* input.keep(input.thread)) return { kept: 'setting' as const, holds: none }
  const kernel = yield* Kernel
  const holds = input.respectHolds
    ? yield* kernel.invoke(threadsArchiveHolds, { thread: input.thread }).pipe(
        Effect.map(found => found.holds),
        Effect.catchCause(cause =>
          Effect.as(Effect.logWarning('threads: reading the archive holds of a thread failed; keeping it this sweep', cause), [unreadableHolds]),
        ),
      )
    : none
  if (holds.length > 0) return { kept: 'held' as const, holds }
  // Only asked when something answers it: a bare threads plugin runs without the runs plugin.
  if (Option.isNone(yield* Effect.option(kernel.operation('runs.list')))) return { kept: null, holds: none }
  const runs = yield* kernel
    .invokeEncoded('runs.list', { threadId: input.thread, states: [...liveRunStates] })
    .pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('threads: reading the live runs of a thread failed; keeping it this sweep', cause), [])))

  return { kept: Array.isArray(runs) && runs.length > 0 ? ('run' as const) : null, holds: none }
})

/** The first reason that keeps the thread, or one of the forks that are archived with it. */
const keepReasonOf = (input: Omit<Parameters<typeof keepReason>[0], 'thread'> & { readonly idle: IdleThread }) =>
  Effect.reduce(
    [input.idle.thread.id, ...input.idle.with],
    () => nothingKeeps,
    (found, thread) => (found.kept === null ? keepReason({ ...input, thread }) : Effect.succeed(found)),
  )

const keptText = {
  queued: 'it has queued messages',
  run: 'a run of it is still live',
  setting: 'its threads.autoArchive setting is off',
  held: 'it holds unfinished work',
  watched: 'somebody has it open',
} satisfies Record<KeptReason, string>

/** The one log line a skipped archive leaves: the reason, and each hold with its way out. */
const skipText = (kept: KeptReason, holds: ReadonlyArray<ArchiveHold>) =>
  [keptText[kept], ...holds.map(hold => `${hold.by}: ${hold.reason} (${hold.hint})`)].join('; ')

const moveMessages = (olderThanDays: number) =>
  Effect.gen(function* () {
    const moved = yield* (yield* Kernel).invoke(threadsArchiveMessages, { olderThanDays, apply: true })
    yield* Effect.annotateCurrentSpan({ messagesMoved: moved.messages })
  }).pipe(Effect.catchCause(cause => Effect.logWarning('threads: moving archived messages to segments failed; the next sweep retries', cause)))

/** One sweep: archive every thread idle past the archive threshold that nothing holds, oldest write first. */
const sweep = (config: ThreadsHousekeepingOptions & { readonly store: ThreadsStore; readonly isWatched: IsWatched }) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const idle = yield* idleTogether({ store: config.store, before: now - millis(config.archiveAfter) })
    const empty = config.archiveEmptyAfter === undefined ? [] : yield* config.store.emptySince({ before: now - millis(config.archiveEmptyAfter) })
    const idleIds = new Set(idle.map(({ thread }) => thread.id))
    const drafts = empty.filter(thread => !idleIds.has(thread.id)).map((thread): IdleThread => ({ thread, with: [], usedAt: thread.updatedAt }))
    const candidates = [...idle, ...drafts]
    // Sequential on purpose: each archive publishes an event, and the oldest change is archived first.
    const archived = yield* Effect.forEach(
      candidates,
      idle =>
        Effect.gen(function* () {
          const { thread } = idle
          const verdict = yield* keepReasonOf({
            idle,
            store: config.store,
            keep: config.keep,
            respectHolds: config.respectHolds !== false,
            isWatched: config.isWatched,
          })
          if (verdict.kept !== null) {
            yield* Effect.logInfo(`threads: auto-archive skipped thread ${thread.id}: ${skipText(verdict.kept, verdict.holds)}`)
            return null
          }
          yield* (yield* Kernel).invoke(threadsArchive, { thread: thread.id })

          return thread.id
        }),
      { concurrency: 1 },
    )
    yield* Effect.annotateCurrentSpan({ archived: archived.filter(id => id !== null).length, empty: empty.length })
    if (config.archiveMessagesAfterDays !== undefined) yield* moveMessages(config.archiveMessagesAfterDays)
  }).pipe(
    Effect.catchCause(cause => Effect.logWarning('threads: the auto-archive sweep failed; the next one retries', cause)),
    Effect.withSpan('threads housekeeping sweep'),
  )

/**
 * How long between sweeps: `sweepEvery`, or a quarter of `archiveEmptyAfter` when that is shorter, so an empty draft is
 * archived within a quarter of its delay past it instead of up to a whole hourly sweep later.
 */
const sweepInterval = (config: ThreadsHousekeepingOptions) =>
  config.archiveEmptyAfter === undefined
    ? Duration.fromInputUnsafe(config.sweepEvery)
    : Duration.min(Duration.fromInputUnsafe(config.sweepEvery), Duration.divideUnsafe(Duration.fromInputUnsafe(config.archiveEmptyAfter), 4))

/** Sweeps a minute after boot, then every `sweepInterval`. Exists only when the built-in configures it. */
const housekeepingLoop = (
  config: ThreadsHousekeepingOptions & {
    readonly store: ThreadsStore
    readonly isWatched: IsWatched
    readonly handle: Pick<KernelHandleShape, 'retired'>
  },
) =>
  Effect.andThen(Effect.sleep(startAfter), sweep(config).pipe(repeatWhileCurrent(config.handle, sweepInterval(config)))).pipe(
    withInvocation({ participant: housekeeper, scope: {}, correlationId: 'threads:housekeeping' }),
  )

/** Goes on with the purges a stopped process left half done: their threads cannot come back, and still take room. */
const finishPurges = (threads: ReadonlyArray<string>) =>
  Effect.forEach(
    threads,
    thread => Effect.flatMap(Kernel, kernel => Participants.asPartOf('threads')(kernel.invoke(threadsDelete, { threads: [thread], confirm: true }))),
    {
      discard: true,
    },
  ).pipe(withInvocation({ participant: housekeeper, scope: {}, correlationId: 'threads:housekeeping' }))

/** What `threads.housekeeping` reads: whether the sweeper runs, its delays, and every settled thread with its verdict. */
const housekeepingState = (input: {
  readonly store: ThreadsStore
  readonly config: ThreadsHousekeepingOptions | undefined
  readonly isWatched: IsWatched
  readonly project?: string | undefined
}) =>
  Effect.gen(function* () {
    const settleAfter = input.config?.settleAfter ?? defaultHousekeeping.settleAfter
    const archiveAfter = input.config?.archiveAfter ?? defaultHousekeeping.archiveAfter
    const now = yield* Clock.currentTimeMillis
    const settled = yield* idleTogether({ store: input.store, before: now - millis(settleAfter), project: input.project })
    const threads = yield* Effect.forEach(
      settled,
      (idle): Effect.Effect<HousekeepingThread, ThreadsStorageFailure, Kernel> =>
        Effect.gen(function* () {
          const { thread } = idle
          const { settledAt, archivesAt } = settlementOf({ usedAt: idle.usedAt, settleAfter, archiveAfter })
          const verdict =
            input.config === undefined
              ? { kept: null, holds: [] }
              : yield* keepReasonOf({
                  idle,
                  store: input.store,
                  keep: input.config.keep,
                  respectHolds: input.config.respectHolds !== false,
                  isWatched: input.isWatched,
                })

          return { thread, settledAt, archivesAt, kept: verdict.kept, holds: [...verdict.holds] }
        }),
      { concurrency: 1 },
    )

    return {
      enabled: input.config !== undefined,
      settleAfterHours: Math.round(millis(settleAfter) / (60 * 60 * 1000)),
      archiveAfterDays: Math.round(millis(archiveAfter) / (24 * 60 * 60 * 1000)),
      threads,
    }
  }).pipe(Effect.withSpan('threads housekeeping state'))

/** The threads plugin's background upkeep: the auto-archive sweep and loop, and the state an operator reads. */
export class Housekeeping {
  static readonly sweep = sweep
  static readonly loop = housekeepingLoop
  static readonly finishPurges = finishPurges
  static readonly state = housekeepingState
}
