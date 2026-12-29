import type { CacheMisses } from '@notrecode/runtime-contracts/usage'

/**
 * The cache hit of each model, judged one UTC day at a time, and whether it fell. Pure: the rows come from the store
 * (`UsageStore.cacheDays`), the thresholds from the `cacheAlert` setting, and the same rows always give the same answer.
 *
 * A model's day counts when it has at least `minCalls` model calls and some input. Its hit is cached tokens over input
 * tokens. Its usual hit is the median of its last counted days (of the seven before the judged day) when there are at least
 * three; otherwise it is compared with the other model of its provider that had the most calls on its counted days of those
 * seven, and only when the judged model was the most called of its provider that day. The judged day is counted up to the
 * judging moment only. A model with no counted day in the judged day or the two before it has no row a notice can wait on
 * (`countedDay` tells the alert which one). A drop of `dropPoints` or more is a fall; less than half of it is steady; the
 * rest is between, and the alert says nothing about it.
 */

/** The causes of a cache miss that name one. `unclassified` is what a call whose recorder named none counts as. */
const namedCauses = ['newText', 'compaction', 'expired', 'rewritten', 'firstCall', 'switched'] as const
type NamedCause = (typeof namedCauses)[number]

const dayMs = 86_400_000
const comparisonDays = 7
const minimumBaseline = 3
export const threadsShown = 3
/** A model with a counted day in the judged day or the two before it is still in use: its alert is not closed. */
export const recentDays = 3

/** One model's calls of one UTC day, in one thread (`null` when the calls were archived without theirs). */
export interface CacheDay {
  readonly day: number
  readonly provider: string
  readonly model: string
  readonly thread: string | null
  readonly modelCalls: number
  readonly inputTokens: number
  readonly cachedTokens: number
  readonly misses: CacheMisses
}

type CacheState = 'fallen' | 'steady' | 'between' | 'unknown'

interface CacheFallThread {
  readonly thread: string
  readonly missedTokens: number
}

export interface CacheFallModel {
  readonly provider: string
  readonly model: string
  readonly state: CacheState
  /** Model calls on the judged day. */
  readonly calls: number
  /** The judged day's cache hit in per cent, two decimals; `null` when it has no input. */
  readonly hit: number | null
  /** The usual hit it is compared with, in per cent; `null` when it is unknown. */
  readonly usual: number | null
  readonly comparedWith: string | null
  /** The cause that rose most on the judged day, or `null` when none is named. */
  readonly cause: NamedCause | null
  /** The three threads that missed the most tokens on the judged day. */
  readonly threads: ReadonlyArray<CacheFallThread>
  /**
   * The latest UTC day, on or before the judged day, on which this model counts (`null` when none of the read days does).
   * A model whose counted day is within the last three UTC days is still "recent": its open alert stays open.
   */
  readonly countedDay: number | null
}

export interface CacheFalls {
  /** The judged day's start, epoch milliseconds (UTC). */
  readonly day: number
  readonly dropPoints: number
  readonly minCalls: number
  readonly models: ReadonlyArray<CacheFallModel>
}

export interface CacheFallOptions {
  readonly at: number
  readonly dropPoints: number
  readonly minCalls: number
}

interface Sums {
  modelCalls: number
  input: number
  cached: number
  misses: CacheMisses
  /** Tokens missed per thread on this day. */
  threads: Map<string, number>
}

interface Series {
  readonly provider: string
  readonly model: string
  readonly days: Map<number, Sums>
}

const noMisses: CacheMisses = { newText: 0, compaction: 0, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 }

const round2 = (value: number) => Math.round(value * 100) / 100

const addMisses = (left: CacheMisses, right: CacheMisses): CacheMisses => ({
  newText: left.newText + right.newText,
  compaction: left.compaction + right.compaction,
  expired: left.expired + right.expired,
  rewritten: left.rewritten + right.rewritten,
  firstCall: left.firstCall + right.firstCall,
  switched: left.switched + right.switched,
  unclassified: left.unclassified + right.unclassified,
})

const missedOf = (misses: CacheMisses) => namedCauses.reduce((sum, cause) => sum + misses[cause], misses.unclassified)
const namedOf = (misses: CacheMisses) => namedCauses.reduce((sum, cause) => sum + misses[cause], 0)

const hitOf = (sums: Sums) => round2((sums.cached / sums.input) * 100)

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : round2((sorted[middle - 1]! + sorted[middle]!) / 2)
}

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

/** Whether a day of a model counts: enough model calls, and some input to read a hit from. */
const countedOn = (sums: Sums | undefined, minCalls: number): sums is Sums => sums !== undefined && sums.input > 0 && sums.modelCalls >= minCalls

const unknownModel = (series: Series, judged: Sums | undefined, countedDay: number | null): CacheFallModel => ({
  provider: series.provider,
  model: series.model,
  state: 'unknown',
  calls: judged?.modelCalls ?? 0,
  hit: judged !== undefined && judged.input > 0 ? hitOf(judged) : null,
  usual: null,
  comparedWith: null,
  cause: null,
  threads: [],
  countedDay,
})

/** The named cause that rose most, or `null` when the misses name none or the rise is not a rise. */
const causeOf = (judged: Sums, baseline: ReadonlyArray<Sums>): NamedCause | null => {
  const judgedMissed = missedOf(judged.misses)
  if (judgedMissed === 0) return null
  const base = baseline.reduce((sum, day) => ({ input: sum.input + day.input, misses: addMisses(sum.misses, day.misses) }), { input: 0, misses: noMisses })
  const dominated = (misses: CacheMisses) => {
    const total = missedOf(misses)
    return total > 0 && misses.unclassified * 2 > total
  }
  // Named causes answer for the misses only when they are at least half of the judged day's misses.
  if (dominated(judged.misses) || dominated(base.misses)) {
    if (namedOf(judged.misses) * 2 < judgedMissed) return null
    const top = namedCauses.reduce<{ cause: NamedCause; count: number } | null>(
      (best, cause) => (best === null || judged.misses[cause] > best.count ? { cause, count: judged.misses[cause] } : best),
      null,
    )
    return top === null || top.count === 0 ? null : top.cause
  }
  // Otherwise: the cause whose share of the input rose most against the baseline, if any rose.
  const rises = namedCauses.map(cause => ({
    cause,
    rise: judged.misses[cause] / judged.input - base.misses[cause] / base.input,
  }))
  const top = rises.reduce((best, each) => (each.rise > best.rise ? each : best))
  return top.rise > 0 ? top.cause : null
}

const threadsOf = (judged: Sums): ReadonlyArray<CacheFallThread> =>
  [...judged.threads]
    .filter(([, missed]) => missed > 0)
    .toSorted(([leftThread, leftMissed], [rightThread, rightMissed]) => rightMissed - leftMissed || compareText(leftThread, rightThread))
    .slice(0, threadsShown)
    .map(([thread, missedTokens]) => ({ thread, missedTokens }))

/**
 * The state of every model that has a judged day: the judged day is the UTC day `at` falls in. A model with no judged
 * day has no row; a judged day that does not count answers `unknown`.
 */
export const judgeCacheFalls = (rows: ReadonlyArray<CacheDay>, options: CacheFallOptions): CacheFalls => {
  const day = Math.floor(options.at / dayMs) * dayMs
  const prior = Array.from({ length: comparisonDays }, (_, index) => day - (index + 1) * dayMs)
  const series = new Map<string, Series>()
  for (const row of rows) {
    const key = `${row.provider}\u0000${row.model}`
    const found = series.get(key) ?? { provider: row.provider, model: row.model, days: new Map<number, Sums>() }
    series.set(key, found)
    const sums = found.days.get(row.day) ?? { modelCalls: 0, input: 0, cached: 0, misses: noMisses, threads: new Map<string, number>() }
    sums.modelCalls += row.modelCalls
    sums.input += row.inputTokens
    sums.cached += row.cachedTokens
    sums.misses = addMisses(sums.misses, row.misses)
    if (row.thread !== null) sums.threads.set(row.thread, (sums.threads.get(row.thread) ?? 0) + row.inputTokens - row.cachedTokens)
    found.days.set(row.day, sums)
  }

  const recentFrom = day - (recentDays - 1) * dayMs
  const models: Array<CacheFallModel> = []
  for (const current of series.values()) {
    const judged = current.days.get(day)
    const counted = [day, ...prior].find(each => countedOn(current.days.get(each), options.minCalls))
    const countedDay = counted ?? null
    // A model with no judged row answers only while it still counts within the recent days: its alert then stays as it is.
    if (judged === undefined && (countedDay === null || countedDay < recentFrom)) continue
    if (judged === undefined || !countedOn(judged, options.minCalls)) {
      models.push(unknownModel(current, judged, countedDay))
      continue
    }
    const own = prior.map(priorDay => current.days.get(priorDay)).filter((sums): sums is Sums => countedOn(sums, options.minCalls))
    let baseline: ReadonlyArray<Sums>
    let comparedWith: string
    if (own.length >= minimumBaseline) {
      baseline = own
      comparedWith = current.model
    } else {
      // The model used before it: only when this model was the most called of its provider on the judged day.
      const peers = [...series.values()].filter(peer => peer.provider === current.provider && peer !== current && peer.days.has(day))
      if (peers.some(peer => (peer.days.get(day)?.modelCalls ?? 0) > judged.modelCalls)) {
        models.push(unknownModel(current, judged, day))
        continue
      }
      // The replaced model: the peer with the most calls on its counted days of the seven before, and at least three of them.
      const candidates = [...series.values()]
        .filter(peer => peer.provider === current.provider && peer.model !== current.model)
        .map(peer => {
          const counted = prior.map(priorDay => peer.days.get(priorDay)).filter((sums): sums is Sums => countedOn(sums, options.minCalls))
          return { peer, days: counted, calls: counted.reduce((sum, sums) => sum + sums.modelCalls, 0) }
        })
        .filter(candidate => candidate.days.length >= minimumBaseline)
        .toSorted((left, right) => right.calls - left.calls || compareText(left.peer.model, right.peer.model))
      const best = candidates[0]
      if (best === undefined) {
        models.push(unknownModel(current, judged, day))
        continue
      }
      baseline = best.days
      comparedWith = best.peer.model
    }

    const usual = median(baseline.map(hitOf))
    const hit = hitOf(judged)
    const drop = round2(usual - hit)
    const state: CacheState = drop >= options.dropPoints ? 'fallen' : drop < options.dropPoints / 2 ? 'steady' : 'between'
    models.push({
      provider: current.provider,
      model: current.model,
      state,
      calls: judged.modelCalls,
      hit,
      usual,
      comparedWith,
      cause: causeOf(judged, baseline),
      threads: threadsOf(judged),
      countedDay: day,
    })
  }

  return {
    day,
    dropPoints: options.dropPoints,
    minCalls: options.minCalls,
    models: models.toSorted((left, right) => right.calls - left.calls || compareText(left.model, right.model)),
  }
}
