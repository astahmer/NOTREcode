import type { AccountForecast, WindowForecast } from './usage-forecast-contracts.ts'

/**
 * When an account runs out of quota, ported from dshfiles' `ai-accounts` (`quota-forecast-model.ts`): NOTREcode keeps
 * readings as spans that held from one time to another, and the provider names each window's length and kind, so nothing
 * is guessed from a label here.
 */

const minuteMs = 60_000
export const hourMs = 60 * minuteMs
export const dayMs = 24 * hourMs
const minPaceSpanMs = 30 * minuteMs
/** At or above this much used, a window counts as spent. */
const spentPercent = 99.5
/** A fall this large inside one window means the provider started it again. */
const restartDrop = 5

export interface ForecastReading {
  readonly firstAt: number
  readonly lastAt: number
  readonly windows: ReadonlyArray<ForecastWindowRead>
}

export interface ForecastWindowRead {
  readonly id: string
  readonly label: string
  readonly kind: string
  readonly usedPercent: number
  readonly resetsAt: number | null
  readonly windowMinutes: number | null
}

export interface ForecastAccountInput {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly state: AccountForecast['state']
  readonly readAt: number | null
  readonly windows: ReadonlyArray<ForecastWindowRead>
  readonly readings: ReadonlyArray<ForecastReading>
}

/** A window's percent used, held from one time to another. */
interface Held {
  readonly from: number
  readonly to: number
  readonly used: number
  readonly resetsAt: number | null
}

const clampPercent = (value: number) => Math.max(0, Math.min(100, value))

const heldOf = (readings: ReadonlyArray<ForecastReading>, id: string, now: number): ReadonlyArray<Held> =>
  readings
    .flatMap(reading => {
      const window = reading.windows.find(candidate => candidate.id === id)
      if (window === undefined || reading.firstAt > now) return []
      return [{ from: reading.firstAt, to: Math.min(now, reading.lastAt), used: clampPercent(window.usedPercent), resetsAt: window.resetsAt }]
    })
    .toSorted((left, right) => left.from - right.from)

const restarted = (before: Held, after: Held) =>
  before.used - after.used > restartDrop ||
  (before.resetsAt !== null && before.resetsAt <= after.from && (after.resetsAt === null || Math.abs(after.resetsAt - before.resetsAt) > hourMs))

/** The readings since the window last started again. */
const currentCycle = (held: ReadonlyArray<Held>): ReadonlyArray<Held> => {
  const start = held.findLastIndex((after, index) => {
    const before = held[index - 1]
    return before !== undefined && restarted(before, after)
  })
  return held.slice(Math.max(0, start))
}

/**
 * Points used per hour over the last quarter of the window's length (an hour to a day). Readings that reach back less
 * than a quarter of that say too little, so the average since the window started stands in when its start is known.
 */
const paceOf = (options: {
  readonly cycle: ReadonlyArray<Held>
  readonly used: number
  readonly startsAt: number | null
  readonly lengthMs: number | null
  readonly now: number
}): number | null => {
  const { now, startsAt, used } = options
  const lookback = Math.min(dayMs, Math.max(hourMs, (options.lengthMs ?? 4 * dayMs) / 4))
  const since = now - lookback
  const first = options.cycle.find(held => held.to >= since)
  const seenMs = first === undefined ? 0 : now - Math.max(first.from, since)
  const recent = first === undefined || seenMs < minPaceSpanMs ? null : Math.max(0, (used - first.used) / (seenMs / hourMs))
  if (recent !== null && seenMs >= lookback / 4) return recent
  if (startsAt !== null && now - startsAt >= minPaceSpanMs) return used / ((now - startsAt) / hourMs)
  return recent
}

const maxSeriesPoints = 120

const thinSeries = (points: ReadonlyArray<{ readonly at: number; readonly used: number }>) => {
  if (points.length <= maxSeriesPoints) return points
  const first = points[0]
  const last = points[points.length - 1]
  if (first === undefined || last === undefined) return points
  const span = last.at - first.at
  if (span <= 0) return [first, last]
  const steps = maxSeriesPoints - 1
  const kept = [first]
  let candidate: { readonly at: number; readonly used: number } | undefined
  let candidateStep = -1
  for (let index = 1; index < points.length; index += 1) {
    const point = points[index]
    if (point === undefined) continue
    const step = Math.min(steps - 1, Math.floor(((point.at - first.at) / span) * steps))
    if (candidate !== undefined && step !== candidateStep) kept.push(candidate)
    candidate = point
    candidateStep = step
  }
  if (candidate !== undefined) kept.push(candidate)
  return kept
}

const seriesOf = (cycle: ReadonlyArray<Held>, used: number, now: number): WindowForecast['series'] => {
  const points = [
    ...cycle.flatMap(held => [
      { at: held.from, used: held.used },
      { at: held.to, used: held.used },
    ]),
    { at: now, used },
  ]
  // A point level with both its neighbours draws nothing.
  const drawn = points.filter((point, index) => {
    const before = points[index - 1]
    const after = points[index + 1]
    return before === undefined || after === undefined || before.used !== point.used || after.used !== point.used
  })
  return thinSeries(drawn)
}

const forecastWindow = (options: {
  readonly window: ForecastWindowRead
  readonly readings: ReadonlyArray<ForecastReading>
  readonly now: number
}): WindowForecast => {
  const { now, window } = options
  const held = heldOf(options.readings, window.id, now)
  const lengthMs = window.windowMinutes === null || window.windowMinutes === 0 ? null : window.windowMinutes * minuteMs
  const shared = { id: window.id, label: window.label }
  // The reading is older than the reset it names: the window started again and nobody has read it since.
  if (window.resetsAt !== null && window.resetsAt <= now)
    return { ...shared, used: 0, resetsAt: null, startsAt: null, pacePerHour: null, lastingPerHour: null, runsOutAt: null, usedAtReset: null, series: [] }

  const resetsAt = window.resetsAt
  const used = clampPercent(window.usedPercent)
  const cycle = currentCycle(held)
  const startsAt = resetsAt !== null && lengthMs !== null ? resetsAt - lengthMs : null
  const pacePerHour = paceOf({ cycle, used, startsAt, lengthMs, now })
  const spentAt = used >= spentPercent ? now : pacePerHour !== null && pacePerHour > 0 ? Math.round(now + ((100 - used) / pacePerHour) * hourMs) : null
  const runsOutAt = spentAt !== null && (resetsAt === null || spentAt < resetsAt) ? spentAt : null
  const atReset = resetsAt === null || pacePerHour === null ? null : clampPercent(used + pacePerHour * ((resetsAt - now) / hourMs))
  return {
    ...shared,
    used,
    resetsAt,
    startsAt,
    pacePerHour,
    lastingPerHour: resetsAt === null ? null : (100 - used) / ((resetsAt - now) / hourMs),
    runsOutAt,
    usedAtReset: runsOutAt !== null && resetsAt !== null ? 100 : atReset,
    series: seriesOf(cycle, used, now),
  }
}

const earliest = (windows: ReadonlyArray<WindowForecast>) =>
  windows
    .filter(window => window.runsOutAt !== null)
    .toSorted((left, right) => (left.runsOutAt ?? 0) - (right.runsOutAt ?? 0))
    .at(0)

/**
 * The window that binds an account: the first to run out before its reset, else the one that ends up fullest. A window
 * shorter than a day leads only when nothing longer is reported, so a five-hour session does not hide a weekly limit on
 * the coming seven days. A model's own window narrows one model, so it leads only when no plan window is reported.
 */
const bindingWindow = (windows: ReadonlyArray<{ readonly read: ForecastWindowRead; readonly forecast: WindowForecast }>): WindowForecast | undefined => {
  const plan = windows.filter(({ read }) => read.kind !== 'model')
  const named = plan.length > 0 ? plan : windows
  const long = named.filter(({ read }) => read.windowMinutes === null || read.windowMinutes * minuteMs >= dayMs)
  const candidates = (long.length > 0 ? long : named).map(({ forecast }) => forecast)
  return earliest(candidates) ?? candidates.toSorted((left, right) => (right.usedAtReset ?? right.used) - (left.usedAtReset ?? left.used)).at(0)
}

/** The plan window with nothing left right now, and the last of them to come back when there are two. */
const spentWindow = (windows: ReadonlyArray<ForecastWindowRead>, now: number): AccountForecast['spent'] =>
  windows
    .filter(window => window.kind !== 'model' && window.usedPercent >= spentPercent && (window.resetsAt === null || window.resetsAt > now))
    .map(({ label, resetsAt }) => ({ label, until: resetsAt }))
    .toSorted((left, right) => (right.until ?? Number.POSITIVE_INFINITY) - (left.until ?? Number.POSITIVE_INFINITY))
    .at(0) ?? null

const forecastAccount = (account: ForecastAccountInput, now: number): AccountForecast => {
  const windows = account.windows.map(read => ({ read, forecast: forecastWindow({ window: read, readings: account.readings, now }) }))
  const window = bindingWindow(windows)
  const identity = { id: account.id, name: account.name, kind: account.kind, readAt: account.readAt }
  if (window === undefined) return { ...identity, state: account.state === 'known' ? 'unread' : account.state, window: null, spent: null, others: [] }
  return {
    ...identity,
    state: 'known',
    window,
    spent: spentWindow(account.windows, now),
    others: windows.flatMap(({ forecast }) => (forecast === window ? [] : [{ ...forecast, series: [] }])),
  }
}

const rank = ({ window }: AccountForecast): readonly [number, number] => {
  if (window === null) return [2, 0]
  if (window.runsOutAt !== null) return [0, window.runsOutAt]
  return [1, -(window.usedAtReset ?? window.used)]
}

/** Every account, the soonest to run out first. */
const forecastAccounts = (options: { readonly accounts: ReadonlyArray<ForecastAccountInput>; readonly now: number }): ReadonlyArray<AccountForecast> =>
  options.accounts
    .map(account => forecastAccount(account, options.now))
    .toSorted((left, right) => {
      const [leftGroup, leftValue] = rank(left)
      const [rightGroup, rightValue] = rank(right)
      return leftGroup - rightGroup || leftValue - rightValue
    })

/** How full one window of an account was at a time: null before its first reading, 0 once its reset passed unread. */
const usedAt = (options: { readonly readings: ReadonlyArray<ForecastReading>; readonly window: string; readonly now: number }) => {
  const held = heldOf(options.readings, options.window, options.now)
  return (at: number): number | null => {
    const last = held.findLast(({ from }) => from <= at)
    if (last === undefined) return null
    return last.resetsAt !== null && last.resetsAt <= at ? 0 : last.used
  }
}

/** What an account comes to at its present pace. */
export class QuotaForecasts {
  static readonly usedAt = usedAt
  static readonly accounts = forecastAccounts
}
