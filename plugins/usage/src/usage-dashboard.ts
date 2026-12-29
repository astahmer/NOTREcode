import type { CacheMisses, UsageEntry, UsagePurpose } from '@notrecode/runtime-contracts/usage'
import { modelKeyOf } from './usage-model-key.ts'
import type { UsageBucket, UsageDashboard, UsageDashboardQuery, UsageDimension, UsageGrain, UsageShare, UsageTotals } from './usage-contracts.ts'

/**
 * `usage.dashboard`'s fold over the window and the one before it. The SQL store answers its calls added up three ways (over
 * time, by what they share, by thread), the memory store answers them one by one, and both go through this one fold.
 */

/** The most bars one chart draws: a year of days. A finer grain over a longer window is drawn one grain coarser. */
const maxBuckets = 366

/** The most series one chart names; the other keys add up under `Other`, as OpenAI's usage chart does. */
const maxSeries = 6
/** The cache hit lines the overview draws: the costliest models, at most this many. */
const cacheModels = 4

const hour = 3_600_000
const day = 86_400_000

const coarser = { hour: 'day', day: 'week', week: 'month', month: undefined } as const satisfies Readonly<Record<UsageGrain, UsageGrain | undefined>>

/** The start of the grain that holds `at`, on the reader's clock (`offset` milliseconds ahead of UTC). */
const startOf = (grain: UsageGrain, at: number, offset: number): number => {
  const local = at + offset
  switch (grain) {
    case 'hour':
      return Math.floor(local / hour) * hour - offset
    case 'day':
      return Math.floor(local / day) * day - offset
    case 'week': {
      // 1970-01-01 was a Thursday: three days past a Monday.
      const days = Math.floor(local / day)
      return (days - ((days + 3) % 7)) * day - offset
    }
    case 'month': {
      const date = new Date(local)
      return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) - offset
    }
  }
}

const nextOf = (grain: UsageGrain, start: number, offset: number): number => {
  if (grain === 'hour') return start + hour
  if (grain === 'day') return start + day
  if (grain === 'week') return start + 7 * day
  const date = new Date(start + offset)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) - offset
}

/** Every grain start from the one holding `from` to the last one before `to`, at most `limit + 1` of them. */
const startsOf = (options: { readonly grain: UsageGrain; readonly from: number; readonly to: number; readonly offset: number; readonly limit: number }) => {
  const starts: Array<number> = []
  for (let start = startOf(options.grain, options.from, options.offset); start < options.to && starts.length <= options.limit;) {
    starts.push(start)
    start = nextOf(options.grain, start, options.offset)
  }
  return starts
}

/** The finest grain at or above the one asked for that draws the window in at most `maxBuckets` bars. */
const grainFor = (asked: UsageGrain, from: number, to: number, offset: number): UsageGrain => {
  const fits = startsOf({ grain: asked, from, to, offset, limit: maxBuckets }).length <= maxBuckets
  const next = coarser[asked]
  return fits || next === undefined ? asked : grainFor(next, from, to, offset)
}

const causes = ['newText', 'compaction', 'expired', 'rewritten', 'firstCall', 'switched', 'unclassified'] as const satisfies ReadonlyArray<keyof CacheMisses>

const noMisses: CacheMisses = { newText: 0, compaction: 0, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 }

const sumMisses = (sums: ReadonlyArray<{ readonly misses: CacheMisses }>): CacheMisses => {
  const sum = { ...noMisses }
  for (const { misses } of sums) for (const cause of causes) sum[cause] += misses[cause]
  return sum
}

/** What a set of calls adds up to. */
export interface UsageAmounts {
  readonly requests: number
  readonly failures: number
  readonly estimatedCalls: number
  readonly inputTokens: number
  readonly cachedTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly costMicros: number
}

/** The window's calls of one stretch of time that share the key the chart splits by. */
interface UsageTime extends UsageAmounts {
  /** Where the stretch starts: an hour, or a day of the reader's. */
  readonly start: number
  readonly key: string | null
}

/** The window's calls that share every key the shares split by, each named as it is shown. */
interface UsageMix extends UsageAmounts {
  readonly keys: Readonly<Record<UsageDimension, string | null>>
  /** The prompt tokens the cache did not serve, by cause; a call whose recorder named none is unclassified. */
  readonly misses: CacheMisses
}

/** The window's calls of one thread in one project that share the key the chart splits by. */
interface UsageOfThread {
  readonly thread: string
  readonly project: string | null
  readonly key: string | null
  /** The newest of them, to the hour. */
  readonly lastAt: number
  readonly requests: number
  readonly tokens: number
  readonly costMicros: number
}

/** The nearest-rank p50 and p90 of one bar's answered calls, for one measure; a bar with none measured has no row. */
interface UsageLatency {
  readonly start: number
  readonly metric: 'ttft' | 'duration'
  readonly p50: number
  readonly p90: number
}

/** What the store reads for one dashboard: both windows' calls, and each bar's latency over `[from, to)` of it. */
export interface UsageDashboardRead {
  readonly from: number
  readonly previousFrom: number
  readonly to: number
  readonly offset: number
  readonly purpose: UsagePurpose | undefined
  readonly account: string | undefined
  readonly group: UsageDimension
  /** How finely the times are told apart: the bars' hours, or days, which every other bar is made of. */
  readonly times: 'hour' | 'day'
  /** Where a day starts on the reader's clock, inside the window. */
  readonly dayStarts: ReadonlyArray<number>
  readonly bars: ReadonlyArray<{ readonly start: number; readonly from: number; readonly to: number }>
}

export interface UsageDashboardRows {
  /** The bars, keyed by the split the plan asks for. */
  readonly times: ReadonlyArray<UsageTime>
  /** The same bars keyed by model, whatever the split: the cache hit of each model is read from these. */
  readonly modelTimes: ReadonlyArray<UsageTime>
  readonly mixes: ReadonlyArray<UsageMix>
  readonly threads: ReadonlyArray<UsageOfThread>
  readonly previous: UsageAmounts & { readonly threads: number; readonly misses: CacheMisses }
  readonly latencies: ReadonlyArray<UsageLatency>
  /** The window's calls before this instant kept no thread, or no time of their own, when the store archived some that way. */
  readonly threadsUncountedBefore?: number | undefined
  readonly latenciesUncountedBefore?: number | undefined
}

interface DashboardPlan extends UsageDashboardRead {
  readonly grain: UsageGrain
  readonly starts: ReadonlyArray<number>
}

/** The windows, grain and bars a query draws: what the store reads and the fold lays out. */
const planDashboard = (query: UsageDashboardQuery): DashboardPlan => {
  const offset = (query.utcOffsetMinutes ?? 0) * 60_000
  const from = query.from
  const to = Math.max(query.to, from)
  const grain = grainFor(query.grain ?? 'day', from, to, offset)
  const starts = startsOf({ grain, from, to, offset, limit: maxBuckets }).slice(0, maxBuckets)
  return {
    from,
    to,
    previousFrom: Math.max(0, from - (to - from)),
    offset,
    purpose: query.purpose,
    account: query.account,
    grain,
    group: query.group ?? 'model',
    starts,
    times: grain === 'hour' ? 'hour' : 'day',
    dayStarts: startsOf({ grain: 'day', from, to, offset, limit: Number.POSITIVE_INFINITY }),
    bars: starts.map(start => ({ start, from: Math.max(start, from), to: Math.min(nextOf(grain, start, offset), to) })),
  }
}

/** Nearest rank: the p90 of ten values is the ninth. */
const rankOf = (count: number, percent: 50 | 90) => Math.floor((count * percent + 99) / 100)

const measures = ['ttft', 'duration'] as const

/** One bar's percentiles for one measure, from the times of its answered calls. */
const latencyOf = (start: number, metric: UsageLatency['metric'], times: ReadonlyArray<number>): ReadonlyArray<UsageLatency> => {
  const sorted = Float64Array.from(times).sort()
  const p50 = sorted[rankOf(sorted.length, 50) - 1]
  const p90 = sorted[rankOf(sorted.length, 90) - 1]
  return p50 === undefined || p90 === undefined ? [] : [{ start, metric, p50, p90 }]
}

const noAmounts: UsageAmounts = {
  requests: 0,
  failures: 0,
  estimatedCalls: 0,
  inputTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  costMicros: 0,
}

const amountsOf = (entry: UsageEntry): UsageAmounts => ({
  requests: 1,
  failures: entry.outcome === 'failed' ? 1 : 0,
  estimatedCalls: entry.measured ? 0 : 1,
  inputTokens: entry.inputTokens,
  cachedTokens: entry.cachedTokens,
  cacheWriteTokens: entry.cacheWriteTokens,
  outputTokens: entry.outputTokens,
  costMicros: entry.costMicros,
})

const addAmounts = (left: UsageAmounts, right: UsageAmounts): UsageAmounts => ({
  requests: left.requests + right.requests,
  failures: left.failures + right.failures,
  estimatedCalls: left.estimatedCalls + right.estimatedCalls,
  inputTokens: left.inputTokens + right.inputTokens,
  cachedTokens: left.cachedTokens + right.cachedTokens,
  cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  costMicros: left.costMicros + right.costMicros,
})

const entryMisses = (entry: UsageEntry): CacheMisses => entry.cacheMisses ?? { ...noMisses, unclassified: Math.max(0, entry.inputTokens - entry.cachedTokens) }

const tokensOf = (amounts: UsageAmounts) => amounts.inputTokens + amounts.outputTokens

const keysOf = (entry: UsageEntry): UsageMix['keys'] => ({
  model: modelKeyOf(entry),
  provider: entry.provider,
  account: entry.account,
  project: entry.project,
  purpose: entry.purpose ?? 'other',
})

/** The rows a store that holds its calls in memory answers: one of each per call, and the latencies. */
const dashboardRowsOf = (read: UsageDashboardRead, entries: ReadonlyArray<UsageEntry>): UsageDashboardRows => {
  const inWindows = entries.filter(
    entry =>
      entry.at >= read.previousFrom &&
      entry.at < read.to &&
      (read.purpose === undefined || (entry.purpose ?? 'other') === read.purpose) &&
      (read.account === undefined || entry.account === read.account),
  )
  const calls = inWindows.filter(entry => entry.at >= read.from).map(entry => ({ entry, amounts: amountsOf(entry), keys: keysOf(entry) }))
  const before = inWindows.filter(entry => entry.at < read.from)
  return {
    times: calls.map(({ entry, amounts, keys }) => ({ ...amounts, start: startOf(read.times, entry.at, read.offset), key: keys[read.group] })),
    modelTimes: calls.map(({ entry, amounts, keys }) => ({ ...amounts, start: startOf(read.times, entry.at, read.offset), key: keys.model })),
    mixes: calls.map(({ entry, amounts, keys }) => ({ ...amounts, keys, misses: entryMisses(entry) })),
    threads: calls.flatMap(({ entry, amounts, keys }) =>
      entry.thread === undefined
        ? []
        : [
            {
              thread: entry.thread,
              project: entry.project,
              key: keys[read.group],
              lastAt: entry.at,
              requests: 1,
              tokens: tokensOf(amounts),
              costMicros: entry.costMicros,
            },
          ],
    ),
    previous: {
      ...before.map(amountsOf).reduce(addAmounts, noAmounts),
      threads: new Set(before.flatMap(entry => entry.thread ?? [])).size,
      misses: sumMisses(before.map(entry => ({ misses: entryMisses(entry) }))),
    },
    latencies: read.bars.flatMap(bar => {
      const answered = inWindows.filter(entry => entry.outcome === 'succeeded' && entry.at >= bar.from && entry.at < bar.to)
      return measures.flatMap(metric =>
        latencyOf(
          bar.start,
          metric,
          answered.flatMap(entry => (metric === 'ttft' ? entry.ttftMs : entry.durationMs) ?? []),
        ),
      )
    }),
  }
}

const totalsOf = (rows: ReadonlyArray<UsageAmounts>, threads: number): UsageTotals => ({ ...rows.reduce(addAmounts, noAmounts), threads })

/** Costliest first; equal costs by requests, then by key, so the order never depends on the store's row order. */
const byCost = <A extends { readonly key: string | null; readonly costMicros: number; readonly requests: number }>(left: A, right: A) =>
  right.costMicros - left.costMicros || right.requests - left.requests || String(left.key).localeCompare(String(right.key))

const sharesOf = (mixes: ReadonlyArray<UsageMix>, dimension: UsageDimension): ReadonlyArray<UsageShare> => {
  const shares = new Map<string | null, UsageShare>()
  for (const mix of mixes) {
    const key = mix.keys[dimension]
    const share = shares.get(key) ?? { key, requests: 0, tokens: 0, costMicros: 0 }
    shares.set(key, { key, requests: share.requests + mix.requests, tokens: share.tokens + tokensOf(mix), costMicros: share.costMicros + mix.costMicros })
  }
  return [...shares.values()].toSorted(byCost)
}

const bucketOf = (options: {
  readonly start: number
  readonly times: ReadonlyArray<UsageTime>
  readonly latencies: ReadonlyMap<string, UsageLatency>
  readonly series: ReadonlyArray<string | null>
  readonly other: boolean
}): UsageBucket => {
  const amounts = options.series.map(() => ({ requests: 0, tokens: 0, costMicros: 0 }))
  const rest = { requests: 0, tokens: 0, costMicros: 0 }
  for (const time of options.times) {
    const amount = amounts[options.series.indexOf(time.key)] ?? rest
    amount.requests += time.requests
    amount.tokens += tokensOf(time)
    amount.costMicros += time.costMicros
  }
  const { inputTokens, cachedTokens, cacheWriteTokens, outputTokens, requests, failures } = options.times.reduce(addAmounts, noAmounts)
  const ttft = options.latencies.get(`${options.start}:ttft`)
  const duration = options.latencies.get(`${options.start}:duration`)
  return {
    start: options.start,
    series: options.other ? [...amounts, rest] : amounts,
    uncachedTokens: Math.max(0, inputTokens - cachedTokens - cacheWriteTokens),
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    requests,
    failures,
    ttftP50: ttft?.p50 ?? null,
    ttftP90: ttft?.p90 ?? null,
    durationP50: duration?.p50 ?? null,
    durationP90: duration?.p90 ?? null,
  }
}

/** Times grouped under the grain start that holds each one; every start of the window is present, empty or not. */
const groupByStart = (times: ReadonlyArray<UsageTime>, starts: ReadonlyArray<number>, grain: UsageGrain, offset: number) => {
  const grouped = new Map<number, Array<UsageTime>>(starts.map(start => [start, []]))
  for (const time of times) grouped.get(startOf(grain, time.start, offset))?.push(time)
  return grouped
}

const topCount = 10

/** The threads each key counts, and the costliest ones: kept as a short list, since a year holds too many to sort. */
const threadsOf = (rows: ReadonlyArray<UsageOfThread>) => {
  const byKey = new Map<string | null, Set<string>>()
  const threads = new Map<string, { key: string; project: string | null; lastAt: number; requests: number; tokens: number; costMicros: number }>()
  for (const row of rows) {
    const ofKey = byKey.get(row.key) ?? new Set<string>()
    byKey.set(row.key, ofKey.add(row.thread))
    const thread = threads.get(row.thread) ?? { key: row.thread, project: row.project, lastAt: row.lastAt, requests: 0, tokens: 0, costMicros: 0 }
    threads.set(row.thread, thread)
    if (row.lastAt >= thread.lastAt) thread.project = row.project
    thread.lastAt = Math.max(row.lastAt, thread.lastAt)
    thread.requests += row.requests
    thread.tokens += row.tokens
    thread.costMicros += row.costMicros
  }
  let top: ReadonlyArray<typeof threads extends Map<string, infer Thread> ? Thread : never> = []
  for (const thread of threads.values()) {
    const last = top[topCount - 1]
    if (last === undefined || byCost(thread, last) < 0) top = [...top, thread].toSorted(byCost).slice(0, topCount)
  }
  return {
    count: threads.size,
    ofKey: (key: string | null) => byKey.get(key)?.size ?? 0,
    top: top.map(({ key, project, requests, tokens, costMicros }) => ({ thread: key, project, requests, tokens, costMicros })),
  }
}

/** The dashboard a plan draws from what the store read for it. */
const foldDashboard = (plan: DashboardPlan, rows: UsageDashboardRows): UsageDashboard => {
  const group = plan.group
  const threads = threadsOf(rows.threads)

  const tallies = [...Map.groupBy(rows.mixes, mix => mix.keys[group])].map(([key, mixes]) => ({ key, ...totalsOf(mixes, threads.ofKey(key)) })).toSorted(byCost)
  const other = tallies.length > maxSeries + 1
  const series = tallies.slice(0, other ? maxSeries : tallies.length).map(row => row.key)

  const latencies = new Map(rows.latencies.map(latency => [`${latency.start}:${latency.metric}`, latency]))
  const byStart = groupByStart(rows.times, plan.starts, plan.grain, plan.offset)
  const buckets = plan.starts.map(start => bucketOf({ start, times: byStart.get(start) ?? [], latencies, series, other }))
  // The cache hit of each model, bar by bar: the models with the most input tokens in the window, at most four, whatever the split.
  const modelByStart = groupByStart(rows.modelTimes, plan.starts, plan.grain, plan.offset)
  const cacheByModel = [...Map.groupBy(rows.mixes, mix => mix.keys.model)]
    .flatMap(([key, mixes]) => (key === null ? [] : [{ key, inputTokens: mixes.reduce((sum, mix) => sum + mix.inputTokens, 0) }]))
    .toSorted((left, right) => right.inputTokens - left.inputTokens || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
    .slice(0, cacheModels)
    .map(({ key }) => ({
      key,
      points: plan.starts.map(start => {
        const total = (modelByStart.get(start) ?? []).filter(time => time.key === key).reduce(addAmounts, noAmounts)
        return { start, requests: total.requests, inputTokens: total.inputTokens, cachedTokens: total.cachedTokens }
      }),
    }))

  // The calendar is always days: the last 366 of the window when it is longer.
  const dayStarts = plan.dayStarts.slice(-maxBuckets)
  const byDay = groupByStart(rows.times, dayStarts, 'day', plan.offset)
  const days = dayStarts.map(start => {
    const total = (byDay.get(start) ?? []).reduce(addAmounts, noAmounts)
    return { start, requests: total.requests, tokens: tokensOf(total), costMicros: total.costMicros }
  })
  const { misses: previousMisses, ...previous } = rows.previous

  return {
    from: plan.from,
    to: plan.to,
    previousFrom: plan.previousFrom,
    grain: plan.grain,
    group,
    totals: totalsOf(rows.mixes, threads.count),
    previous,
    cacheMisses: { current: sumMisses(rows.mixes), previous: previousMisses },
    series,
    other,
    buckets,
    cacheByModel,
    rows: tallies,
    shares: {
      model: sharesOf(rows.mixes, 'model'),
      account: sharesOf(rows.mixes, 'account'),
      project: sharesOf(rows.mixes, 'project'),
      purpose: sharesOf(rows.mixes, 'purpose'),
    },
    days,
    topThreads: threads.top,
    ...(rows.threadsUncountedBefore === undefined ? {} : { threadsUncountedBefore: rows.threadsUncountedBefore }),
    ...(rows.latenciesUncountedBefore === undefined ? {} : { latenciesUncountedBefore: rows.latenciesUncountedBefore }),
  }
}

/** `usage.dashboard`'s plan, the memory store's rows and the fold the two stores share. */
export class UsageDashboards {
  static readonly measures = measures
  static readonly latencyOf = latencyOf
  static readonly sumMisses = sumMisses
  static readonly entryMisses = entryMisses
  static readonly addAmounts = addAmounts
  static readonly noAmounts = noAmounts
  static readonly noMisses = noMisses
  static readonly plan = planDashboard
  static readonly rowsOf = dashboardRowsOf
  static readonly fold = foldDashboard
}
