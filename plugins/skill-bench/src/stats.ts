/**
 * The numbers a match reports, as pure functions so they test without a run: a paired bootstrap interval for the score
 * difference, a Wilson interval for the win rate, and Elo over pair outcomes. A seeded generator keeps the bootstrap
 * the same for the same scores, so a stored match reads back as it was shown.
 */

/** Mulberry32: a small seeded generator, enough for resampling. */
const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const mean = (values: ReadonlyArray<number>) => (values.length === 0 ? 0 : values.reduce((total, value) => total + value, 0) / values.length)

/** The value at a fraction of a sorted list, interpolated between neighbours. */
const quantile = (sorted: ReadonlyArray<number>, at: number) => {
  if (sorted.length === 0) return 0
  const position = (sorted.length - 1) * at
  const low = Math.floor(position)
  const high = Math.ceil(position)
  return (sorted[low] ?? 0) + ((sorted[high] ?? 0) - (sorted[low] ?? 0)) * (position - low)
}

/**
 * The mean of paired differences with a 95 % percentile bootstrap interval. Under three pairs a bootstrap only echoes the
 * values back (two equal deltas give a zero-width interval), so the interval is the whole range and the verdict stays
 * `unclear` until there are pairs enough to say something.
 */
const pairedDelta = (deltas: ReadonlyArray<number>, options: { readonly resamples?: number; readonly seed?: number } = {}) => {
  const center = mean(deltas)
  if (deltas.length < 3) return { mean: center, low: deltas.length === 0 ? 0 : -1, high: deltas.length === 0 ? 0 : 1 }
  const next = seeded(options.seed ?? 1)
  const resamples = options.resamples ?? 2_000
  const means = Array.from({ length: resamples }, () => mean(Array.from({ length: deltas.length }, () => deltas[Math.floor(next() * deltas.length)] ?? 0)))
  const sorted = means.toSorted((left, right) => left - right)

  return { mean: center, low: quantile(sorted, 0.025), high: quantile(sorted, 0.975) }
}

/** A win rate with its 95 % Wilson interval: honest at small counts, where a plain ± interval leaves [0, 1]. */
const wilson = (wins: number, total: number) => {
  if (total === 0) return null
  const z = 1.959_964
  const rate = wins / total
  const denominator = 1 + (z * z) / total
  const center = (rate + (z * z) / (2 * total)) / denominator
  const margin = (z * Math.sqrt((rate * (1 - rate)) / total + (z * z) / (4 * total * total))) / denominator

  return { rate, low: Math.max(0, center - margin), high: Math.min(1, center + margin) }
}

/**
 * What the evidence says, first from the judge's pairwise preferences, then from the scores: a side wins only when its
 * interval excludes chance, and the two disagreeing is `unclear` rather than a pick.
 */
const verdictOf = (input: {
  readonly delta: { readonly low: number; readonly high: number }
  readonly win: { readonly low: number; readonly high: number } | null
}): 'a' | 'b' | 'unclear' => {
  const side = (low: number, high: number, chance: number) => (low > chance ? 'a' : high < chance ? 'b' : null)
  const byScore = side(input.delta.low, input.delta.high, 0)
  const byJudge = input.win === null ? null : side(input.win.low, input.win.high, 0.5)
  if (byScore !== null && byJudge !== null && byScore !== byJudge) return 'unclear'

  return byJudge ?? byScore ?? 'unclear'
}

interface Outcome {
  readonly a: string
  readonly b: string
  readonly winner: 'a' | 'b' | 'tie'
}

interface Rating {
  readonly player: string
  readonly rating: number
  readonly wins: number
  readonly losses: number
  readonly ties: number
}

/** A's rating change for one game against B: K × (actual − expected), where 1 is A's win and 0.5 a tie. */
const eloStep = (a: number, b: number, actual: number, k: number) => k * (actual - 1 / (1 + 10 ** ((b - a) / 400)))

/**
 * Each match's rating change for each of its players, the matches in the order played: the same updates `elo` makes,
 * summed per match, so a player's changes add up to its rating less the start.
 */
const eloChanges = (
  matches: ReadonlyArray<{ readonly id: string; readonly outcomes: ReadonlyArray<Outcome> }>,
  options: { readonly start?: number; readonly k?: number } = {},
): ReadonlyArray<{ readonly id: string; readonly player: string; readonly change: number }> => {
  const start = options.start ?? 1_000
  const k = options.k ?? 32
  const ratings = new Map<string, number>()
  const rating = (player: string) => ratings.get(player) ?? start
  return matches.flatMap(match => {
    const before = new Map<string, number>()
    for (const outcome of match.outcomes) {
      if (outcome.a === outcome.b) continue
      for (const player of [outcome.a, outcome.b]) if (!before.has(player)) before.set(player, rating(player))
      const change = eloStep(rating(outcome.a), rating(outcome.b), outcome.winner === 'a' ? 1 : outcome.winner === 'b' ? 0 : 0.5, k)
      ratings.set(outcome.a, rating(outcome.a) + change)
      ratings.set(outcome.b, rating(outcome.b) - change)
    }
    return [...before].map(([player, was]) => ({ id: match.id, player, change: rating(player) - was }))
  })
}

/** Elo over pair outcomes in the order they were played: start 1000, K 32, a tie half a win. */
const elo = (outcomes: ReadonlyArray<Outcome>, options: { readonly start?: number; readonly k?: number } = {}): ReadonlyArray<Rating> => {
  const start = options.start ?? 1_000
  const k = options.k ?? 32
  const table = new Map<string, Rating>()
  const of = (player: string) => table.get(player) ?? { player, rating: start, wins: 0, losses: 0, ties: 0 }
  for (const outcome of outcomes) {
    if (outcome.a === outcome.b) continue
    const a = of(outcome.a)
    const b = of(outcome.b)
    const actual = outcome.winner === 'a' ? 1 : outcome.winner === 'b' ? 0 : 0.5
    const change = eloStep(a.rating, b.rating, actual, k)
    table.set(a.player, {
      ...a,
      rating: a.rating + change,
      wins: a.wins + (actual === 1 ? 1 : 0),
      losses: a.losses + (actual === 0 ? 1 : 0),
      ties: a.ties + (actual === 0.5 ? 1 : 0),
    })
    table.set(b.player, {
      ...b,
      rating: b.rating - change,
      wins: b.wins + (actual === 0 ? 1 : 0),
      losses: b.losses + (actual === 1 ? 1 : 0),
      ties: b.ties + (actual === 0.5 ? 1 : 0),
    })
  }

  return [...table.values()].toSorted((left, right) => right.rating - left.rating || left.player.localeCompare(right.player))
}

/**
 * A rough 95 % margin on an Elo rating from its games: the score share's standard error carried through the Elo curve,
 * 1.96 × 400 ÷ ln 10 ÷ √(n·p·(1 − p)), with p held inside 10…90 % so a clean sweep does not read as certain.
 */
const eloMargin = (input: { readonly wins: number; readonly losses: number; readonly ties: number }) => {
  const games = input.wins + input.losses + input.ties
  if (games === 0) return null
  const share = Math.min(0.9, Math.max(0.1, (input.wins + input.ties / 2) / games))

  return Math.round((1.96 * 400) / Math.LN10 / Math.sqrt(games * share * (1 - share)))
}

/** The judge's win rate still crosses 50 %: the score lead is real, but the judge has not settled it yet. */
const judgeOpen = (result: { readonly winRate: number | null; readonly winRateLow: number | null; readonly winRateHigh: number | null }) =>
  result.winRate !== null && (result.winRateLow ?? 0) <= 0.5 && (result.winRateHigh ?? 1) >= 0.5

export class Stats {
  static readonly mean = mean
  static readonly pairedDelta = pairedDelta
  static readonly wilson = wilson
  static readonly verdict = verdictOf
  static readonly judgeOpen = judgeOpen
  static readonly elo = elo
  static readonly eloChanges = eloChanges
  static readonly eloMargin = eloMargin
}
