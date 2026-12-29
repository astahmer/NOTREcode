import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Fragment } from 'effect/sql/Statement'
import type { CacheMisses } from '@notrecode/runtime-contracts/usage'
import { type UsageAmounts, type UsageDashboardRead, type UsageDashboardRows, UsageDashboards } from './usage-dashboard.ts'
import { type SummedAs, type SummedCalls, UsageHours } from './usage-hours.ts'
import { modelKeySql } from './usage-model-key.ts'

/** What the SQL store reads for `usage.dashboard`, each part a step at a time. The fold adds the steps of one key up. */

const amounts = {
  requests: 'calls',
  estimatedCalls: 'estimated_calls',
  inputTokens: 'input_tokens',
  cachedTokens: 'cached_tokens',
  cacheWriteTokens: 'cache_write_tokens',
  outputTokens: 'output_tokens',
  costMicros: 'cost_micros',
} as const satisfies SummedAs

const causes = {
  newText: 'missed_new_text',
  compaction: 'missed_compaction',
  expired: 'missed_expired',
  rewritten: 'missed_rewritten',
  firstCall: 'missed_first_call',
  switched: 'missed_switched',
  unclassified: 'missed_unclassified',
} as const satisfies Readonly<Record<keyof CacheMisses, string>>

const keySql = { model: modelKeySql, provider: 'provider', account: 'account', project: 'project', purpose: `COALESCE(purpose, 'other')` } as const

const amountsOf = (row: UsageAmounts): UsageAmounts => ({
  requests: row.requests,
  failures: row.failures,
  estimatedCalls: row.estimatedCalls,
  inputTokens: row.inputTokens,
  cachedTokens: row.cachedTokens,
  cacheWriteTokens: row.cacheWriteTokens,
  outputTokens: row.outputTokens,
  costMicros: row.costMicros,
})
const missesOf = (row: CacheMisses): CacheMisses => ({
  newText: row.newText,
  compaction: row.compaction,
  expired: row.expired,
  rewritten: row.rewritten,
  firstCall: row.firstCall,
  switched: row.switched,
  unclassified: row.unclassified,
})

interface MixRow extends UsageAmounts, CacheMisses {
  readonly model: string
  readonly provider: string
  readonly account: string | null
  readonly project: string | null
  readonly purpose: string
}

export const readDashboard = Effect.fn('usage dashboard read')(function* (read: UsageDashboardRead) {
  const sql = yield* SqlClient.SqlClient
  const window = { from: read.from, to: read.to }
  const before = { from: read.previousFrom, to: read.from }
  // `+account` keeps a step on its hours: the account's index would read all its calls for each of them.
  const narrowed = sql.and([
    ...(read.purpose === undefined ? [] : [sql`COALESCE(purpose, 'other') = ${read.purpose}`]),
    ...(read.account === undefined ? [] : [sql`+account = ${read.account}`]),
  ])
  const failures = ({ calls }: SummedCalls) => sql`SUM(CASE WHEN outcome = 'failed' THEN ${calls} ELSE 0 END) AS "failures"`
  const key = sql.literal(keySql[read.group])

  const times: Array<UsageDashboardRows['times'][number]> = []
  const size = read.times === 'hour' ? 3_600_000 : 86_400_000
  const start = sql`at + ${read.offset} - (at + ${read.offset}) % ${size} - ${read.offset}`
  // Bars of an hour in a zone half an hour off split every hour, so there each call is read.
  yield* UsageHours.eachCall({ ...window, cuts: read.dayStarts, single: read.times === 'hour' && read.offset % 3_600_000 !== 0, archived: 'all' }, calls =>
    Effect.map(
      sql<
        UsageAmounts & { readonly start: number; readonly key: string | null }
      >`SELECT ${start} AS "start", ${key} AS "key", ${failures(calls)}, ${calls.sums(amounts)}
        FROM ${calls.from} WHERE ${calls.where} AND ${narrowed} GROUP BY 1, 2`,
      rows => void times.push(...rows),
    ),
  )

  // The same bars keyed by model, whatever the split: the cache hit of each model is read from these.
  const modelTimes: Array<UsageDashboardRows['times'][number]> = []
  yield* UsageHours.eachCall({ ...window, cuts: read.dayStarts, single: read.times === 'hour' && read.offset % 3_600_000 !== 0, archived: 'all' }, calls =>
    Effect.map(
      sql<
        UsageAmounts & { readonly start: number; readonly key: string | null }
      >`SELECT ${start} AS "start", ${sql.literal(modelKeySql)} AS "key", ${failures(calls)}, ${calls.sums(amounts)}
        FROM ${calls.from} WHERE ${calls.where} AND ${narrowed} GROUP BY 1, 2`,
      rows => void modelTimes.push(...rows),
    ),
  )

  const mixes: Array<UsageDashboardRows['mixes'][number]> = []
  yield* UsageHours.eachCall({ ...window, archived: 'all' }, calls =>
    Effect.map(
      sql<MixRow>`SELECT ${sql.literal(modelKeySql)} AS "model", provider, account, project, COALESCE(purpose, 'other') AS "purpose", ${failures(calls)},
          ${calls.sums({ ...amounts, ...causes })}
        FROM ${calls.from} WHERE ${calls.where} AND ${narrowed} GROUP BY 1, 2, 3, 4, 5`,
      rows => {
        for (const row of rows) {
          const { model, provider, account, project, purpose } = row
          mixes.push({ ...amountsOf(row), keys: { model, provider, account, project, purpose }, misses: missesOf(row) })
        }
      },
    ),
  )

  const threads: Array<UsageDashboardRows['threads'][number]> = []
  yield* UsageHours.eachCall({ ...window, archived: 'named' }, calls =>
    Effect.map(
      sql<UsageDashboardRows['threads'][number]>`SELECT thread, project, ${key} AS "key", MAX(at) AS "lastAt",
          ${calls.sums({ requests: 'calls', input: 'input_tokens', output: 'output_tokens', costMicros: 'cost_micros' })},
          SUM(input_tokens + output_tokens) AS "tokens"
        FROM ${calls.from} WHERE ${calls.where} AND ${narrowed} AND thread IS NOT NULL GROUP BY 1, 2, 3`,
      rows => void threads.push(...rows),
    ),
  )

  const previousThreads = new Set<string>()
  let previous = { ...UsageDashboards.noAmounts, misses: UsageDashboards.noMisses }
  yield* UsageHours.eachCall({ ...before, archived: 'all' }, calls =>
    Effect.map(
      sql<UsageAmounts & CacheMisses & { readonly thread: string | null }>`SELECT thread, ${failures(calls)}, ${calls.sums({ ...amounts, ...causes })}
        FROM ${calls.from} WHERE ${calls.where} AND ${narrowed} GROUP BY 1`,
      rows => {
        for (const row of rows) if (row.thread !== null) previousThreads.add(row.thread)
        previous = {
          ...rows.reduce(UsageDashboards.addAmounts, previous),
          misses: UsageDashboards.sumMisses([previous, ...rows.map(row => ({ misses: row }))]),
        }
      },
    ),
  )

  const latencies: Array<UsageDashboardRows['latencies'][number]> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one bar at a time holds one bar's calls and lets the server answer in between
  for (const bar of read.bars) {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the same, one measure at a time
    for (const metric of UsageDashboards.measures) {
      const column = sql.literal(metric === 'ttft' ? 'ttft_ms' : 'duration_ms')
      const values: Array<ReadonlyArray<number>> = []
      yield* UsageHours.inSteps({ from: bar.from, to: bar.to, table: 'usage_entries' }, step =>
        Effect.map(
          sql<{ readonly value: number }>`SELECT ${column} AS value FROM usage_entries
            WHERE at >= ${step.from} AND at < ${step.to} AND outcome = 'succeeded' AND ${column} IS NOT NULL AND ${narrowed}`,
          rows => void values.push(rows.map(row => row.value)),
        ),
      )
      latencies.push(...UsageDashboards.latencyOf(bar.start, metric, values.flat()))
    }
  }

  // Percentiles need each call, and an hour keeps their sum.
  const timed: Fragment = sql.and([narrowed, sql`outcome = 'succeeded'`, sql`timed_calls + ttft_calls > 0`])

  return {
    times,
    modelTimes,
    mixes,
    threads,
    previous: { ...previous, threads: previousThreads.size },
    latencies,
    threadsUncountedBefore: yield* UsageHours.lastUnnamed({ ...window, where: narrowed }),
    latenciesUncountedBefore: UsageHours.laterOf(
      yield* UsageHours.lastPruned({ ...window, where: timed }),
      yield* UsageHours.lastUnnamed({ ...window, where: timed }),
    ),
  } satisfies UsageDashboardRows
})
