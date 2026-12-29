import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type RunSummary, runsKinds, runsList } from '@notrecode/runs'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import type { OpenFailure } from './contracts.ts'

/**
 * A child whose turn failed was reported once and then left the coordinator's sight: the 14-day audit of 2026-12-20
 * found spend-limit stops, misrouted models and cancelled re-runs nobody picked up again. A failed or cancelled child
 * stays open here until a later turn of its own completes or runs (a retry by a new message), or someone resolves it
 * with a note; every later report to the coordinator repeats the open ones.
 */

/** The most open children one report lists; `delegation.unresolved` returns them all. */
const listedInReport = 20

/** The most runs, and threads, one `runs.list` takes. */
const listedRuns = 1000

/** How many of a thread's most recently updated turns are searched for the one created last: they differ only when an old turn is written again. */
const turnWindow = 10

const Row = Schema.Struct({ child_thread: Schema.String, title: Schema.String })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))

/** Reading a thread's turns out of a page of its runs: a background run follows a warm session's work after its turn. */
export class TurnRuns {
  /** The run kinds `agent.run` starts, the native loop's and every external runtime's alike. */
  static kindsOf(kernel: KernelShape) {
    return Effect.map(kernel.invoke(runsKinds, {}), kinds => new Set(kinds.filter(kind => kind.startOperation === 'agent.run').map(kind => kind.kind)))
  }

  /** The newest turn of one thread, from a page of its runs: `undefined` when no turn ever ran. */
  static latest(runs: ReadonlyArray<RunSummary>, turnKinds: ReadonlySet<string>) {
    return runs.filter(run => turnKinds.has(run.kind)).toSorted((left, right) => right.createdAt - left.createdAt)[0]
  }

  /**
   * Each thread's `perThread` most recently updated runs, newest first, read for many threads at once: one `runs.list` per
   * thread made every report and every sweep cost a read for each child its coordinator ever had (922,000 calls in one day,
   * 2026-12-23). A thread none of whose runs match has no entry.
   */
  static recentOf(input: {
    readonly threads: ReadonlyArray<string>
    readonly perThread: number
    readonly states?: ReadonlyArray<'failed' | 'cancelled'>
    readonly kinds?: ReadonlySet<string>
  }) {
    const threads = [...new Set(input.threads)]
    const size = Math.floor(listedRuns / input.perThread)
    const batches = Array.from({ length: Math.ceil(threads.length / size) }, (_, index) => threads.slice(index * size, (index + 1) * size))
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const found = yield* Effect.forEach(batches, threadIds =>
        kernel.invoke(runsList, {
          threadIds,
          perThread: input.perThread,
          limit: listedRuns,
          ...(input.states === undefined ? {} : { states: input.states }),
          ...(input.kinds === undefined ? {} : { kinds: [...input.kinds] }),
        }),
      )

      return Map.groupBy(found.flat(), run => run.threadId ?? '')
    })
  }

  /**
   * The newest `limit` runs of the given threads, one per thread at most, by `updatedAt` (newest first): the runs that
   * ended last, read as a page of the store's own order, so a 600-thread read returns `limit` rows, not one per thread.
   */
  static newestOf(input: { readonly threads: ReadonlyArray<string>; readonly kinds: ReadonlySet<string>; readonly limit: number }) {
    const threads = [...new Set(input.threads)]
    const batches = Array.from({ length: Math.ceil(threads.length / listedRuns) }, (_, index) => threads.slice(index * listedRuns, (index + 1) * listedRuns))
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const found = yield* Effect.forEach(batches, threadIds =>
        kernel.invoke(runsList, { threadIds, perThread: 1, limit: input.limit, kinds: [...input.kinds] }),
      )

      return found
        .flat()
        .toSorted((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, input.limit)
    })
  }

  /**
   * Whether the thread went on after its last failure: its last written turn is another, created since, that neither failed
   * nor was cancelled.
   */
  private static movedOn(input: { readonly failed: RunSummary | undefined; readonly newest: RunSummary | undefined }) {
    const { failed, newest } = input
    if (failed === undefined || newest === undefined) return false
    return newest.state !== 'failed' && newest.state !== 'cancelled' && newest.createdAt >= failed.createdAt
  }

  /**
   * The newest turn of each thread whose last failed or cancelled turn may still be its newest, by thread. A thread left out
   * never had one, or went on since: most children did one of the two, and asking for the last failed turn and the last turn
   * of each finds them in two rows, where the turns of every thread that ever failed were 1,250 rows for one coordinator
   * (2026-12-24). Only turns are asked for: a thread's background runs would hide its turn behind them.
   * `always` names threads to answer about whatever their runs say. `worth` leaves out the threads whose last failure the
   * caller has no use for, before their turns are read: the last one written, which is not the newest turn's only when an
   * older failed turn was run again since.
   */
  static latestOfFailed(input: {
    readonly threads: ReadonlyArray<string>
    readonly turnKinds: ReadonlySet<string>
    readonly always?: ReadonlyArray<string>
    readonly worth?: (failed: RunSummary) => boolean
  }) {
    return Effect.gen(function* () {
      const failed = yield* TurnRuns.recentOf({ threads: input.threads, perThread: 1, states: ['failed', 'cancelled'], kinds: input.turnKinds })
      const { worth } = input
      const suspects = [...failed].filter(([, runs]) => worth === undefined || runs.some(worth))
      const newest = yield* TurnRuns.recentOf({ threads: suspects.map(([thread]) => thread), perThread: 1, kinds: input.turnKinds })
      const open = suspects.flatMap(([thread, runs]) => (TurnRuns.movedOn({ failed: runs[0], newest: newest.get(thread)?.[0] }) ? [] : [thread]))
      const recent = yield* TurnRuns.recentOf({ threads: [...open, ...(input.always ?? [])], perThread: turnWindow, kinds: input.turnKinds })

      return new Map([...recent].map(([thread, runs]) => [thread, TurnRuns.latest(runs, input.turnKinds)]))
    })
  }
}

/** Every open failure among a coordinator's children, oldest delegation first. A child the coordinator itself stopped is a decision, not a failure. */
export const openFailures = Effect.fn('open failures')(function* (input: { readonly sql: SqlClient.SqlClient; readonly parentThreadId: string }) {
  const kernel = yield* Kernel
  const rows = yield* Effect.flatMap(
    input.sql`SELECT child_thread, title FROM delegations WHERE parent_thread = ${input.parentThreadId} AND resolved_at IS NULL ORDER BY created_at, rowid`,
    decodeRows,
  )
  if (rows.length === 0) return []
  const turnKinds = yield* TurnRuns.kindsOf(kernel)
  const turns = yield* TurnRuns.latestOfFailed({ threads: rows.map(row => row.child_thread), turnKinds })

  return rows.flatMap((row): ReadonlyArray<OpenFailure> => {
    const latest = turns.get(row.child_thread)
    if (latest === undefined || (latest.state !== 'failed' && latest.state !== 'cancelled')) return []
    if (latest.stoppedBy?.thread === input.parentThreadId) return []
    return [{ threadId: row.child_thread, runId: latest.runId, title: row.title, state: latest.state, reason: latest.reason, endedAt: latest.updatedAt }]
  })
})

/** The footer a report carries while children stay open; empty when none do. */
export const openFailuresText = (open: ReadonlyArray<OpenFailure>) => {
  if (open.length === 0) return ''
  const lines = open
    .slice(0, listedInReport)
    .map(
      child =>
        `- ${child.title} — ${child.state}${child.reason === null ? '' : ` (${TextKit.clip({ text: child.reason, max: 160 })})`} · thread ${child.threadId}`,
    )
  const more = open.length > listedInReport ? [`- … ${String(open.length - listedInReport)} more: delegation.unresolved lists them all`] : []
  return [
    `\n### Still open (${String(open.length)} failed or cancelled subagent${open.length === 1 ? '' : 's'} nobody retried or resolved)`,
    ...lines,
    ...more,
    '\nRetry each with a new message to its thread, or close it with delegation.resolve and a note (superseded by <thread>, landed as <commit>, dropped by the owner).',
  ].join('\n')
}
