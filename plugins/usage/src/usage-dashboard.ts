import type { UsageEntry, UsagePurpose } from '@notrecode/runtime-contracts/usage'
import { modelKeyOf } from './usage-model-key.ts'
import type { UsageBucket, UsageDashboard, UsageDashboardQuery, UsageDimension, UsageGrain, UsageShare, UsageTotals } from './usage-contracts.ts'

/**
 * `usage.dashboard`'s fold over the window and the one before it, added up per 15-minute slot: the SQL store sums the
 * slots and picks the latencies itself, the memory store answers one slot per call, and both go through this one fold.
 */

/** The most bars one chart draws: a year of days. A finer grain over a longer window is drawn one grain coarser. */
const maxBuckets = 366

/** The most series one chart names; the other keys add up under `Other`, as OpenAI's usage chart does. */
const maxSeries = 6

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

const slotMs = 15 * 60_000

/** The 15-minute slot that holds `at` on the reader's clock: every bar starts on one, so a slot never straddles two. */
const slotOf = (at: number, offset: number) => Math.floor((at + offset) / slotMs) * slotMs - offset

/** The calls of one slot of one window that share every key the dashboard splits or counts by, added up. */
export interface UsageSlot {
  readonly slot: number
  /** In `[from, to)`; otherwise in the window before it. */
  readonly current: boolean
  readonly model: string
  readonly provider: string
  readonly account: string | null
  readonly project: string | null
  readonly purpose: UsagePurpose | null
  readonly thread: string | null
  readonly lastAt: number
  readonly requests: number
  readonly failures: number
  readonly estimatedCalls: number
  readonly inputTokens: number
  readonly cachedTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly costMicros: number
}

/** The nearest-rank p50 and p90 of one bar's answered calls, for one measure; a bar with none measured has no row. */
interface UsageLatency {
  readonly start: number
  readonly metric: 'ttft' | 'duration'
  readonly p50: number
  readonly p90: number
}

/** What the store reads for one dashboard: both windows' slots, and each bar's latency over `[from, to)` of it. */
export interface UsageDashboardRead {
  readonly from: number
  readonly previousFrom: number
  readonly to: number
  readonly offset: number
  readonly purpose: UsagePurpose | undefined
  readonly account: string | undefined
  readonly bars: ReadonlyArray<{ readonly start: number; readonly from: number; readonly to: number }>
}

export interface UsageDashboardRows {
  readonly slots: ReadonlyArray<UsageSlot>
  readonly latencies: ReadonlyArray<UsageLatency>
}

interface DashboardPlan extends UsageDashboardRead {
  readonly grain: UsageGrain
  readonly group: UsageDimension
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
    bars: starts.map(start => ({ start, from: Math.max(start, from), to: Math.min(nextOf(grain, start, offset), to) })),
  }
}

/** Nearest rank, in integers so SQL picks the same one: the p90 of ten values is the ninth. */
const rankOf = (count: number, percent: 50 | 90) => Math.floor((count * percent + 99) / 100)

/**
 * The rows a store that holds its calls in memory answers: one slot per call, and the latencies picked the way the SQL
 * store's window functions pick them.
 */
const dashboardRowsOf = (read: UsageDashboardRead, entries: ReadonlyArray<UsageEntry>): UsageDashboardRows => {
  const inWindows = entries.filter(
    entry =>
      entry.at >= read.previousFrom &&
      entry.at < read.to &&
      (read.purpose === undefined || (entry.purpose ?? 'other') === read.purpose) &&
      (read.account === undefined || entry.account === read.account),
  )
  const slots = inWindows.map((entry): UsageSlot => ({
    slot: slotOf(entry.at, read.offset),
    current: entry.at >= read.from,
    model: entry.model,
    provider: entry.provider,
    account: entry.account,
    project: entry.project,
    purpose: entry.purpose,
    thread: entry.thread ?? null,
    lastAt: entry.at,
    requests: 1,
    failures: entry.outcome === 'failed' ? 1 : 0,
    estimatedCalls: entry.measured ? 0 : 1,
    inputTokens: entry.inputTokens,
    cachedTokens: entry.cachedTokens,
    cacheWriteTokens: entry.cacheWriteTokens,
    outputTokens: entry.outputTokens,
    costMicros: entry.costMicros,
  }))
  const latencies = read.bars.flatMap(bar => {
    const answered = inWindows.filter(entry => entry.outcome === 'succeeded' && entry.at >= bar.from && entry.at < bar.to)
    const measures = [
      ['ttft', answered.flatMap(entry => (entry.ttftMs === null ? [] : [entry.ttftMs]))],
      ['duration', answered.flatMap(entry => (entry.durationMs === null ? [] : [entry.durationMs]))],
    ] as const
    return measures.flatMap(([metric, values]): ReadonlyArray<UsageLatency> => {
      const sorted = values.toSorted((left, right) => left - right)
      const p50 = sorted[rankOf(sorted.length, 50) - 1]
      const p90 = sorted[rankOf(sorted.length, 90) - 1]
      return p50 === undefined || p90 === undefined ? [] : [{ start: bar.start, metric, p50, p90 }]
    })
  })
  return { slots, latencies }
}

const tokensOf = (slot: UsageSlot) => slot.inputTokens + slot.outputTokens

const keyOf = (slot: UsageSlot, dimension: UsageDimension): string | null => {
  switch (dimension) {
    case 'model':
      return modelKeyOf(slot)
    case 'provider':
      return slot.provider
    case 'account':
      return slot.account
    case 'project':
      return slot.project
    case 'purpose':
      return slot.purpose ?? 'other'
  }
}

const emptyTotals = (): UsageTotals => ({
  requests: 0,
  failures: 0,
  threads: 0,
  inputTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  costMicros: 0,
  estimatedCalls: 0,
})

/** A running total: the counts, and the thread ids behind `threads`. */
class Tally {
  totals = emptyTotals()
  readonly threadIds = new Set<string>()
  add(slot: UsageSlot) {
    const totals = this.totals
    this.totals = {
      requests: totals.requests + slot.requests,
      failures: totals.failures + slot.failures,
      threads: totals.threads,
      inputTokens: totals.inputTokens + slot.inputTokens,
      cachedTokens: totals.cachedTokens + slot.cachedTokens,
      cacheWriteTokens: totals.cacheWriteTokens + slot.cacheWriteTokens,
      outputTokens: totals.outputTokens + slot.outputTokens,
      costMicros: totals.costMicros + slot.costMicros,
      estimatedCalls: totals.estimatedCalls + slot.estimatedCalls,
    }
    if (slot.thread !== null) this.threadIds.add(slot.thread)
  }
  result(): UsageTotals {
    return { ...this.totals, threads: this.threadIds.size }
  }
}

const tallyOf = (slots: Iterable<UsageSlot>) => {
  const tally = new Tally()
  for (const slot of slots) tally.add(slot)
  return tally.result()
}

/** Costliest first; equal costs by requests, then by key, so the order never depends on the store's row order. */
const byCost = <A extends { readonly key: string | null; readonly costMicros: number; readonly requests: number }>(left: A, right: A) =>
  right.costMicros - left.costMicros || right.requests - left.requests || String(left.key).localeCompare(String(right.key))

const sharesOf = (slots: ReadonlyArray<UsageSlot>, dimension: UsageDimension): ReadonlyArray<UsageShare> => {
  const shares = new Map<string | null, UsageShare>()
  for (const slot of slots) {
    const key = keyOf(slot, dimension)
    const share = shares.get(key) ?? { key, requests: 0, tokens: 0, costMicros: 0 }
    shares.set(key, { key, requests: share.requests + slot.requests, tokens: share.tokens + tokensOf(slot), costMicros: share.costMicros + slot.costMicros })
  }
  return [...shares.values()].toSorted(byCost)
}

const bucketOf = (options: {
  readonly start: number
  readonly slots: ReadonlyArray<UsageSlot>
  readonly latencies: ReadonlyMap<string, UsageLatency>
  readonly group: UsageDimension
  readonly series: ReadonlyArray<string | null>
  readonly other: boolean
}): UsageBucket => {
  const amounts = options.series.map(() => ({ requests: 0, tokens: 0, costMicros: 0 }))
  const rest = { requests: 0, tokens: 0, costMicros: 0 }
  let cachedTokens = 0
  let cacheWriteTokens = 0
  let inputTokens = 0
  let outputTokens = 0
  let requests = 0
  let failures = 0
  for (const slot of options.slots) {
    const index = options.series.indexOf(keyOf(slot, options.group))
    const amount = amounts[index] ?? rest
    amount.requests += slot.requests
    amount.tokens += tokensOf(slot)
    amount.costMicros += slot.costMicros
    inputTokens += slot.inputTokens
    cachedTokens += slot.cachedTokens
    cacheWriteTokens += slot.cacheWriteTokens
    outputTokens += slot.outputTokens
    requests += slot.requests
    failures += slot.failures
  }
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

/** Slots grouped under the grain start that holds each one; every start of the window is present, empty or not. */
const groupByStart = (slots: ReadonlyArray<UsageSlot>, starts: ReadonlyArray<number>, grain: UsageGrain, offset: number) => {
  const grouped = new Map<number, Array<UsageSlot>>(starts.map(start => [start, []]))
  for (const slot of slots) grouped.get(startOf(grain, slot.slot, offset))?.push(slot)
  return grouped
}

const topThreadsOf = (slots: ReadonlyArray<UsageSlot>): UsageDashboard['topThreads'] => {
  const threads = new Map<string, { thread: string; project: string | null; at: number; requests: number; tokens: number; costMicros: number }>()
  for (const slot of slots) {
    if (slot.thread === null) continue
    const thread = threads.get(slot.thread) ?? { thread: slot.thread, project: slot.project, at: slot.lastAt, requests: 0, tokens: 0, costMicros: 0 }
    threads.set(slot.thread, {
      thread: slot.thread,
      project: slot.lastAt >= thread.at ? slot.project : thread.project,
      at: Math.max(slot.lastAt, thread.at),
      requests: thread.requests + slot.requests,
      tokens: thread.tokens + tokensOf(slot),
      costMicros: thread.costMicros + slot.costMicros,
    })
  }
  return [...threads.values()]
    .map(thread => ({ key: thread.thread, ...thread }))
    .toSorted(byCost)
    .slice(0, 10)
    .map(thread => ({ thread: thread.thread, project: thread.project, requests: thread.requests, tokens: thread.tokens, costMicros: thread.costMicros }))
}

/** The dashboard a plan draws from the slots and latencies the store read for it. */
const foldDashboard = (plan: DashboardPlan, rows: UsageDashboardRows): UsageDashboard => {
  const current = rows.slots.filter(slot => slot.current)
  const previous = rows.slots.filter(slot => !slot.current)
  const group = plan.group

  const tallies = [...Map.groupBy(current, slot => keyOf(slot, group))].map(([key, slots]) => ({ key, ...tallyOf(slots) })).toSorted(byCost)
  const other = tallies.length > maxSeries + 1
  const series = tallies.slice(0, other ? maxSeries : tallies.length).map(row => row.key)

  const latencies = new Map(rows.latencies.map(latency => [`${latency.start}:${latency.metric}`, latency]))
  const byStart = groupByStart(current, plan.starts, plan.grain, plan.offset)
  const buckets = plan.starts.map(start => bucketOf({ start, slots: byStart.get(start) ?? [], latencies, group, series, other }))

  // The calendar is always days: the last 366 of the window when it is longer.
  const dayStarts = startsOf({ grain: 'day', from: plan.from, to: plan.to, offset: plan.offset, limit: Number.POSITIVE_INFINITY }).slice(-maxBuckets)
  const byDay = groupByStart(current, dayStarts, 'day', plan.offset)
  const days = dayStarts.map(start => {
    const slots = byDay.get(start) ?? []
    return {
      start,
      requests: slots.reduce((total, slot) => total + slot.requests, 0),
      tokens: slots.reduce((total, slot) => total + tokensOf(slot), 0),
      costMicros: slots.reduce((total, slot) => total + slot.costMicros, 0),
    }
  })

  return {
    from: plan.from,
    to: plan.to,
    previousFrom: plan.previousFrom,
    grain: plan.grain,
    group,
    totals: tallyOf(current),
    previous: tallyOf(previous),
    series,
    other,
    buckets,
    rows: tallies,
    shares: {
      model: sharesOf(current, 'model'),
      account: sharesOf(current, 'account'),
      project: sharesOf(current, 'project'),
      purpose: sharesOf(current, 'purpose'),
    },
    days,
    topThreads: topThreadsOf(current),
  }
}

/** `usage.dashboard`'s plan, the memory store's rows and the fold the two stores share. */
export class UsageDashboards {
  static readonly slotMs = slotMs
  static readonly plan = planDashboard
  static readonly rowsOf = dashboardRowsOf
  static readonly fold = foldDashboard
}
