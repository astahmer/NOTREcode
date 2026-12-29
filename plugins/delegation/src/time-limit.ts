import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { RunSummary } from '@notrecode/runs/contracts'
import { runsCancel, runsGet, runsList } from '@notrecode/runs/contracts'
import { ownCleanup } from '@notrecode/runtime-contracts/force-stop'
import { messagesSend, threadsGet } from '@notrecode/threads/contracts'
import { shellEndThreadJobs, shellThreadJobs } from '@notrecode/tools-core/contracts'
import { triggersDisable, triggersList } from '@notrecode/triggers/contracts'
import { Clock, Effect, Option } from 'effect'
import type { SqlClient } from 'effect/sql'
import type { DelegationFailure, DelegationResults } from './contracts.ts'
import { type ChildAnswer, runAnswer } from './run-answer.ts'

/** What a delegation row says of its limit. A row with an end is limited, one with a hit too is being stopped, one with a hit alone was stopped. */
export interface LimitedRow {
  readonly child_thread: string
  readonly parent_thread: string
  readonly run_id: string
  readonly title: string
  readonly parent_run: string | null
  readonly reported_at: number | null
  readonly time_limit_minutes: number | null
  readonly time_limit_ends_at: number | null
  readonly time_limit_hit_at: number | null
  /** The subagent whose limit stopped this one: itself, or one above it. */
  readonly time_limit_by: string | null
}

const minute = 60_000
/** How often limits are looked at: a stop comes at most this late. */
const everyMillis = 30_000
/** A turn still working this long after its gentle stop is ended with force. */
const forceAfterMillis = 30_000
const liveStates = ['queued', 'running', 'waiting', 'waitingApproval', 'paused'] as const

/** `45m`, `2h`, `1h 30m`, `2d 4h`. */
const words = (minutes: number): string =>
  [
    [Math.floor(minutes / 1_440), 'd'],
    [Math.floor((minutes % 1_440) / 60), 'h'],
    [minutes % 60, 'm'],
  ]
    .flatMap(([count, unit]) => (count === 0 ? [] : [`${String(count)}${String(unit)}`]))
    .join(' ')

/** `2026-12-27 16:40 UTC`: a model reads no local clock. */
const utc = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`

/** The run was there when the limit was reached, so the limit is what ended it; a later one is somebody going on with the thread. */
const covers = (row: Pick<LimitedRow, 'time_limit_hit_at'>, run: Pick<RunSummary, 'createdAt'>): boolean =>
  row.time_limit_hit_at !== null && run.createdAt <= row.time_limit_hit_at

/**
 * Whether the subagent stays stopped: a limit, its own or one above it, ended it and nobody went on with it since. `latest`
 * is its newest turn.
 */
const holds = (row: Pick<LimitedRow, 'time_limit_hit_at' | 'time_limit_by'>, latest: Pick<RunSummary, 'createdAt'> | undefined): boolean =>
  row.time_limit_by !== null && row.time_limit_hit_at !== null && (latest === undefined || covers(row, latest))

/** What a report says instead of "cancelled" for a subagent its own limit ended; null for every other end. */
const ended = (row: LimitedRow, run: Pick<RunSummary, 'createdAt' | 'state'>): string | null =>
  run.state === 'cancelled' && row.time_limit_by === row.child_thread && row.time_limit_minutes !== null && covers(row, run)
    ? `stopped at its time limit of ${words(row.time_limit_minutes)}`
    : null

interface Deps {
  readonly sql: SqlClient.SqlClient
  readonly byChild: (child: string) => Effect.Effect<Option.Option<LimitedRow>, DelegationFailure>
  /** The threads this process is starting a subagent on right now. */
  readonly starting: ReadonlySet<string>
  readonly storage: (what: string) => (cause: unknown) => DelegationFailure
  readonly lastAnswer: (thread: string) => Effect.Effect<ChildAnswer | null, never, Kernel>
  readonly deliver: (input: {
    readonly thread: string
    readonly text: string
    readonly results: DelegationResults
  }) => Effect.Effect<{ readonly thread: string }, DelegationFailure, Kernel>
  readonly wakeReader: (input: {
    readonly thread: string
    readonly delegatedBy: ReadonlyArray<string | null>
    readonly text: string
    readonly results: DelegationResults
  }) => Effect.Effect<string | null, DelegationFailure, Kernel>
}

/** Stops the subagents whose time limit passed, with everything they started, and sees that their coordinator is told. */
export class TimeLimits {
  static readonly everyMillis = everyMillis
  static readonly words = words
  static readonly utc = utc
  static readonly covers = covers
  static readonly holds = holds
  static readonly ended = ended
  static readonly endsAt = (input: { readonly from: number; readonly minutes: number }): number => input.from + input.minutes * minute
  /** Added to the first message, so the subagent can plan its work. */
  static readonly note = (input: { readonly minutes: number; readonly endsAt: number }): string =>
    `Time limit: this work is stopped at ${utc(input.endsAt)}, ${words(input.minutes)} after it was handed out, waiting included. Leave what you have in a state somebody can go on from.`
  /** What a report adds under a subagent its limit ended: how it goes on. */
  static readonly goOn = 'Its work is kept. A message to it lets it go on, without a limit unless you set one with agent.timeLimit.'

  private readonly deps: Deps

  constructor(deps: Deps) {
    this.deps = deps
  }

  /** The thread and every one below it, itself first. */
  tree(root: string) {
    const { sql, storage } = this.deps
    return sql<{ readonly thread: string }>`WITH RECURSIVE tree(thread) AS (
        SELECT ${root} UNION SELECT delegations.child_thread FROM delegations JOIN tree ON delegations.parent_thread = tree.thread
      ) SELECT thread FROM tree`.pipe(
      Effect.mapError(storage('read the subagents below')),
      Effect.map(rows => rows.map(row => row.thread)),
    )
  }

  jobsOf(threadId: string) {
    return Effect.gen(function* () {
      const kernel = yield* Kernel

      return (yield* kernel.invoke(shellThreadJobs, { threadId })).own.length
      // Without the shell tools there is no such command.
    }).pipe(Effect.orElseSucceed(() => 0))
  }

  liveRuns(threads: ReadonlyArray<string>) {
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      return yield* kernel.invoke(runsList, { threadIds: [...threads], states: [...liveStates], limit: 1_000 })
    }).pipe(Effect.mapError(this.deps.storage('read the runs of a limited subagent')))
  }

  wakesOf(threads: ReadonlyArray<string>) {
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const listed = yield* Effect.forEach(threads, threadId => kernel.invoke(triggersList, { threadId, enabled: true, spentLimit: 0 }), {
        concurrency: 4,
      }).pipe(
        // A kernel without triggers arms no wake.
        Effect.catchTag('ResolutionError', error => (error.kind === 'UnknownOperation' ? Effect.succeed([]) : Effect.fail(error))),
      )

      return listed.flat()
    }).pipe(Effect.mapError(this.deps.storage('read the wakes of a limited subagent')))
  }

  /** Whether the subagent, or one below it, still works or will: a run, one being started, an armed wake or a background command. */
  busy(child: string) {
    return Effect.gen({ self: this }, function* () {
      const threads = yield* this.tree(child)
      if (threads.some(thread => this.deps.starting.has(thread))) return true
      if ((yield* this.liveRuns(threads)).length > 0) return true
      if ((yield* this.wakesOf(threads)).length > 0) return true

      return (yield* Effect.forEach(threads, thread => this.jobsOf(thread), { concurrency: 4 })).some(count => count > 0)
    })
  }

  /**
   * A limit is for the work it was set on: once that ended and was reported it is gone, so a message sent later is not cut off by
   * it. One that failed keeps it, because a turn that stopped on a quota is started again by itself.
   */
  settle(child: string) {
    return Effect.gen({ self: this }, function* () {
      const { sql, storage } = this.deps
      const kernel = yield* Kernel
      const [latest] = yield* kernel.invoke(runsList, { threadId: child, limit: 1 }).pipe(Effect.mapError(storage('read runs')))
      if (latest?.state !== 'completed' && latest?.state !== 'cancelled') return
      if (yield* this.busy(child)) return
      yield* sql`UPDATE delegations SET time_limit_ends_at = NULL, time_limit_minutes = NULL
        WHERE child_thread = ${child} AND reported_at IS NOT NULL AND time_limit_hit_at IS NULL`.pipe(Effect.mapError(storage('close a time limit')))
    })
  }

  /** One pass over the limits that passed; a stop that is not over is taken up again by the next one, also after a restart. */
  readonly sweep = Effect.gen({ self: this }, function* () {
    const now = yield* Clock.currentTimeMillis
    const due = yield* this.deps.sql<{ readonly child_thread: string; readonly passed: number }>`SELECT child_thread, time_limit_ends_at <= ${now} AS passed
      FROM delegations WHERE time_limit_ends_at IS NOT NULL AND (time_limit_ends_at <= ${now} OR (reported_at IS NOT NULL AND time_limit_hit_at IS NULL))
      ORDER BY time_limit_ends_at, child_thread`.pipe(Effect.mapError(this.deps.storage('read the time limits')))
    yield* Effect.forEach(
      due,
      ({ child_thread: child, passed }) =>
        (passed === 0 ? this.settle(child) : this.stop(child)).pipe(
          Effect.catchCause(cause => Effect.logWarning('delegation: a time limit was not carried out; the next pass tries again', { child, cause })),
        ),
      { discard: true, concurrency: 4 },
    )
  }).pipe(Effect.withSpan('delegation time limit sweep'))

  stop(child: string) {
    return Effect.gen({ self: this }, function* () {
      const { sql, storage } = this.deps
      const row = Option.getOrNull(yield* this.deps.byChild(child))
      const now = yield* Clock.currentTimeMillis
      if (row === null || row.time_limit_ends_at === null || row.time_limit_ends_at > now) return
      if (row.time_limit_hit_at === null && !(yield* this.busy(child))) {
        // It ended before its limit. The mark still says so: nothing that failed before starts again by itself after it.
        yield* sql`UPDATE delegations SET time_limit_ends_at = NULL, time_limit_hit_at = ${now}
          WHERE child_thread = ${child} AND time_limit_ends_at = ${row.time_limit_ends_at} AND time_limit_hit_at IS NULL`.pipe(
          Effect.mapError(storage('close a time limit')),
        )
        return
      }
      const hitAt = row.time_limit_hit_at ?? now
      if (row.time_limit_hit_at === null) {
        // Taken in one write, so a change of the limit and its end never both win.
        const claimed = yield* sql`UPDATE delegations SET time_limit_hit_at = ${now}, time_limit_by = ${child}
          WHERE child_thread = ${child} AND time_limit_ends_at = ${row.time_limit_ends_at} AND time_limit_hit_at IS NULL RETURNING child_thread`.pipe(
          Effect.mapError(storage('claim a time limit')),
        )
        if (claimed.length === 0) return
      }
      const over = yield* this.end({ row, hitAt, now })
      if (over) yield* this.finish({ row, hitAt })
    }).pipe(Effect.withSpan('delegation time limit', { attributes: { child } }))
  }

  /** Ends everything of the subagent that was there when its limit passed; true once nothing of it is left. */
  end({ row, hitAt, now }: { readonly row: LimitedRow; readonly hitAt: number; readonly now: number }) {
    return Effect.gen({ self: this }, function* () {
      const { sql, storage, starting } = this.deps
      const kernel = yield* Kernel
      const child = row.child_thread
      const threads = yield* this.tree(child)
      const below = threads.filter(thread => thread !== child)
      if (below.length > 0)
        yield* sql`UPDATE delegations SET time_limit_hit_at = ${hitAt}, time_limit_by = ${child}, time_limit_ends_at = NULL, time_limit_minutes = NULL
          WHERE ${sql.in('child_thread', below)} AND created_at <= ${hitAt} AND (time_limit_hit_at IS NULL OR time_limit_hit_at < ${hitAt})`.pipe(
          Effect.mapError(storage('mark the subagents below')),
        )
      // Off, never deleted: the thread still lists them, and one press turns them on again.
      const stale = this.staleOf({ child, hitAt })
      const ending = yield* stale(threads)
      const endingThreads = new Set(ending.map(run => run.threadId))
      // One armed since the limit passed is somebody's who goes on with the thread, unless the turn being ended set it.
      const wakes = (yield* Effect.forEach(threads, thread =>
        Effect.map(this.wakesOf([thread]), found => found.filter(wake => wake.createdAt <= hitAt || endingThreads.has(thread))),
      )).flat()
      yield* Effect.forEach(wakes, wake => kernel.invoke(triggersDisable, { id: wake.id }), { discard: true }).pipe(
        Effect.mapError(storage('turn off the wakes of a stopped subagent')),
      )
      const force = now - hitAt >= forceAfterMillis
      const limit = words(row.time_limit_minutes ?? 0)
      yield* Effect.forEach(
        ending,
        run =>
          this.cancel({ run, force, reason: run.threadId === child ? `time limit of ${limit} reached` : `time limit of ${limit} of "${row.title}" reached` }),
        { discard: true },
      )
      const left = yield* stale(threads)
      const working = new Set((yield* this.liveRuns(threads)).map(run => run.threadId))
      // A command of a thread somebody goes on with is theirs now.
      yield* Effect.forEach(
        threads.filter(thread => !working.has(thread)),
        threadId =>
          kernel
            .invoke(shellEndThreadJobs, { threadId })
            .pipe(Effect.catchTag('ResolutionError', error => (error.kind === 'UnknownOperation' ? Effect.succeed({ ended: 0 }) : Effect.fail(error)))),
        { discard: true },
      ).pipe(Effect.mapError(storage('end the background commands of a stopped subagent')))

      return left.length === 0 && !threads.some(thread => starting.has(thread))
    })
  }

  /** The live runs of these threads the limit ends: those there when it passed, and the first turn of a subagent that was being handed out. */
  staleOf({ child, hitAt }: { readonly child: string; readonly hitAt: number }) {
    return (threads: ReadonlyArray<string>) =>
      Effect.gen({ self: this }, function* () {
        const { sql, storage } = this.deps
        const live = yield* this.liveRuns(threads)
        const late = live.filter(run => run.createdAt > hitAt).map(run => run.runId)
        const handedOut =
          late.length === 0
            ? []
            : yield* sql<{ readonly run_id: string }>`SELECT run_id FROM delegations
                WHERE ${sql.in('run_id', late)} AND created_at <= ${hitAt} AND child_thread != ${child}`.pipe(Effect.mapError(storage('read delegations')))
        const first = new Set(handedOut.map(found => found.run_id))

        return live.filter(run => run.createdAt <= hitAt || first.has(run.runId))
      })
  }

  /** Gently first, as a person's Stop: the CLI and its session stay. A run that is no turn (a background wait) is cancelled as a run. */
  cancel({ run, force, reason }: { readonly run: RunSummary; readonly force: boolean; readonly reason: string }) {
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const input = { runId: run.runId, reason, ...(force ? { force: true } : {}) }
      yield* kernel.invokeEncoded('agent.interrupt', input).pipe(Effect.catch(() => kernel.invoke(runsCancel, input)))
    }).pipe(
      ownCleanup,
      // It may have ended meanwhile; whether it is over is read again after this.
      Effect.catchCause(cause => Effect.logDebug('delegation: a run of a stopped subagent was not cancelled', { run: run.runId, cause })),
    )
  }

  /** The stop is over: a coordinator that would hear of it from no run's end is told here, once. */
  finish({ row, hitAt }: { readonly row: LimitedRow; readonly hitAt: number }) {
    return Effect.gen({ self: this }, function* () {
      const { sql, storage } = this.deps
      const kernel = yield* Kernel
      const child = row.child_thread
      const closed = yield* sql<{ readonly reported_at: number | null }>`UPDATE delegations SET time_limit_ends_at = NULL
        WHERE child_thread = ${child} AND time_limit_hit_at = ${hitAt} AND time_limit_ends_at IS NOT NULL RETURNING reported_at`.pipe(
        Effect.mapError(storage('close a time limit')),
      )
      const [found] = closed
      if (found === undefined) return
      const tell = Effect.gen({ self: this }, function* () {
        // Its own turn was cancelled: the report of its batch, or the notice of a late end, says it.
        const runs = yield* kernel.invoke(runsList, { threadId: child, states: ['cancelled'], limit: 50 }).pipe(Effect.mapError(storage('read runs')))
        if (found.reported_at === null || runs.some(run => run.createdAt <= hitAt && run.updatedAt >= hitAt)) return null
        // Nobody waits on an archived child: closed for good.
        const thread = yield* kernel.invoke(threadsGet, { thread: child }).pipe(Effect.mapError(storage('read the stopped subagent')))
        if (thread.archivedAt !== null) return null
        const reason = `stopped at its time limit of ${words(row.time_limit_minutes ?? 0)}`
        const run = yield* Effect.option(kernel.invoke(runsGet, { runId: row.run_id }))
        const answer = (runAnswer({ answer: yield* this.deps.lastAnswer(child), run: Option.getOrNull(run) }) ?? '(no answer)').slice(0, 2_000)
        const text = `Subagent stopped:\n\n### ${row.title} — ${reason}, while it waited\nthread ${child}\n\n${TimeLimits.goOn}\n\n${answer}`
        const results: DelegationResults = {
          children: [{ threadId: child, runId: row.run_id, title: row.title, state: 'cancelled', text: answer, reason }],
          resumed: [],
          ...(row.parent_run === null ? {} : { turnRunId: row.parent_run }),
        }
        const posted = yield* this.deps.deliver({ thread: row.parent_thread, text, results })

        return { thread: posted.thread, text, results }
      })
      const posted = yield* tell.pipe(
        // Nothing was posted, so the next pass may try again.
        Effect.onError(() =>
          Effect.ignore(
            sql`UPDATE delegations SET time_limit_ends_at = ${row.time_limit_ends_at} WHERE child_thread = ${child} AND time_limit_hit_at = ${hitAt}`,
          ),
        ),
      )
      if (posted !== null) yield* this.deps.wakeReader({ ...posted, delegatedBy: [row.parent_run, row.run_id] })
    })
  }

  /** Sets, moves or takes away the limit; null when the subagent is being stopped just now. */
  set(input: { readonly child: string; readonly parent: string; readonly minutes: number | null }) {
    return Effect.gen({ self: this }, function* () {
      const { sql, storage } = this.deps
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      const now = yield* Clock.currentTimeMillis
      const endsAt = input.minutes === null ? null : TimeLimits.endsAt({ from: now, minutes: input.minutes })
      const changed = yield* sql`UPDATE delegations SET time_limit_minutes = ${input.minutes}, time_limit_ends_at = ${endsAt}, time_limit_hit_at = NULL,
        time_limit_by = NULL WHERE child_thread = ${input.child} AND (time_limit_hit_at IS NULL OR time_limit_ends_at IS NULL) RETURNING child_thread`.pipe(
        Effect.mapError(storage('record a time limit')),
      )
      if (changed.length === 0) return null
      const text =
        input.minutes === null || endsAt === null
          ? 'Time limit: there is none any more.'
          : `Time limit: this work is now stopped at ${utc(endsAt)}, ${words(input.minutes)} from now, waiting included.`
      // It starts no turn: the one at work, or the next, reads it. The limit holds even when the message cannot be posted.
      yield* kernel.invoke(messagesSend, { thread: input.child, parts: [{ _tag: 'Text', text }] }).pipe(
        // As the delegation, not as the coordinator's agent: a subagent on that same agent reads nothing it "wrote" itself.
        withInvocation({ ...invocation, participant: { id: `delegation:${input.parent}`, kind: 'automation', onBehalfOf: invocation.participant } }),
        Effect.catchCause(cause => Effect.logWarning('delegation: a subagent was not told of its new time limit', { child: input.child, cause })),
      )

      return { endsAt }
    })
  }

  /** Whether one of the threads above this one is being stopped at its limit, and takes this one with it. */
  stoppingAbove(child: string) {
    const { sql, storage } = this.deps
    return sql<{ readonly thread: string; readonly stopping: number }>`WITH RECURSIVE above(thread) AS (
        SELECT parent_thread FROM delegations WHERE child_thread = ${child}
        UNION SELECT delegations.parent_thread FROM delegations JOIN above ON delegations.child_thread = above.thread
      ) SELECT above.thread AS thread, EXISTS (SELECT 1 FROM delegations WHERE child_thread = above.thread AND time_limit_hit_at IS NOT NULL
        AND time_limit_ends_at IS NOT NULL) AS stopping FROM above`.pipe(
      Effect.mapError(storage('read the threads above')),
      Effect.map(rows => ({ above: rows.map(row => row.thread), stopping: rows.some(row => row.stopping !== 0) })),
    )
  }
}
