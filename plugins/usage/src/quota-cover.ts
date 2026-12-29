import { type ForecastAccountInput, QuotaForecasts, hourMs } from './quota-forecast.ts'
import type { AccountForecast, ServicePlan, WindowForecast } from './usage-forecast-contracts.ts'

/**
 * The accounts of one service as one pool: each adds 100%, and their paces add up, because the work of an account that
 * is spent goes on with another one. dshfiles' `quota-coverage-model.ts` carried each account on alone, which emptied
 * nobody sooner when another stopped.
 */

const hoursAhead = 168
const hoursBack = 72
/** Rounding of a sum of paces is no work left over. */
const nothing = 1e-6

interface Planned {
  readonly account: AccountForecast
  readonly window: WindowForecast
}

type Point = ServicePlan['past'][number]

/** One account while the week is played forward. */
interface Tank {
  readonly planned: Planned
  readonly left: number
  readonly resetsAt: number | null
}

const refilled = (tank: Tank, at: number): Tank => {
  if (tank.resetsAt === null || at < tank.resetsAt) return tank
  const { resetsAt, startsAt } = tank.planned.window
  const length = resetsAt === null || startsAt === null ? null : resetsAt - startsAt
  return { ...tank, left: 100, resetsAt: length === null || length <= 0 ? null : tank.resetsAt + length }
}

/** A shorter window with nothing left closes an account whose week still has room. */
const isClosed = ({ planned: { account } }: Tank, at: number) => account.spent !== null && (account.spent.until === null || at < account.spent.until)

/** Quota left at a reset is lost, so the account that resets soonest goes first. */
const byReset = (left: Tank, right: Tank) => (left.resetsAt ?? Number.POSITIVE_INFINITY) - (right.resetsAt ?? Number.POSITIVE_INFINITY)

/** Takes one hour's work from the open accounts, in turn. `unmet` is the work none of them had quota for. */
const drained = (tanks: ReadonlyArray<Tank>, work: number, at: number) => {
  const taken = new Map<string, number>()
  let unmet = work
  const open = tanks.filter(tank => tank.left > nothing && !isClosed(tank, at)).toSorted(byReset)
  for (const tank of open) {
    const take = Math.min(tank.left, unmet)
    taken.set(tank.planned.account.id, take)
    unmet -= take
  }
  return {
    serving: open[0] === undefined || unmet > nothing ? null : open[0].planned.account.id,
    tanks: tanks.map(tank => ({ ...tank, left: tank.left - (taken.get(tank.planned.account.id) ?? 0) })),
  }
}

/** The coming week, hour by hour at the pace of all accounts together. */
const playForward = (planned: ReadonlyArray<Planned>, pace: number, now: number) => {
  const start = Math.floor(now / hourMs) * hourMs
  const capacity = planned.length * 100
  const usedOf = (tanks: ReadonlyArray<Tank>) => tanks.reduce((total, tank) => total - tank.left, capacity)
  const segments: Array<{ start: number; end: number; account: string | null }> = []
  const resets: Array<{ at: number; account: string }> = []
  let tanks: ReadonlyArray<Tank> = planned.map(entry => ({ planned: entry, left: 100 - entry.window.used, resetsAt: entry.window.resetsAt }))
  const series = [{ at: now, used: usedOf(tanks) }]
  // Without one reading there is nothing to plan, which is not a week with nothing free.
  for (let at = start; planned.length > 0 && at < start + hoursAhead * hourMs; at += hourMs) {
    const end = at + hourMs
    for (const { planned: entry, resetsAt } of tanks) if (resetsAt !== null && at >= resetsAt) resets.push({ at: resetsAt, account: entry.account.id })
    const hour = drained(
      tanks.map(tank => refilled(tank, at)),
      (pace * (end - Math.max(now, at))) / hourMs,
      at,
    )
    tanks = hour.tanks
    series.push({ at: end, used: usedOf(tanks) })
    const last = segments.at(-1)
    if (last !== undefined && last.account === hour.serving) last.end = end
    else segments.push({ start: at, end, account: hour.serving })
  }
  return { start, end: start + hoursAhead * hourMs, segments, resets, ahead: series }
}

/** What all accounts together had used, each hour of the last three days in which every one of them had a reading. */
const lookBack = (planned: ReadonlyArray<Planned>, inputs: ReadonlyArray<ForecastAccountInput>, now: number): ServicePlan['past'] => {
  const readers = planned.map(({ account, window }) =>
    QuotaForecasts.usedAt({ readings: inputs.find(input => input.id === account.id)?.readings ?? [], window: window.id, now }),
  )
  return Array.from({ length: hoursBack }, (_, index) => now - (hoursBack - index) * hourMs).flatMap(at => {
    const used = readers.map(read => read(at))
    return used.some(value => value === null) ? [] : [{ at, used: used.reduce<number>((total, value) => total + (value ?? 0), 0) }]
  })
}

/** Rounding bends no line. */
const isStraight = (before: Point, point: Point, after: Point) =>
  Math.abs((point.used - before.used) * (after.at - point.at) - (after.used - point.used) * (point.at - before.at)) < nothing * hourMs

/** The points where the line bends. */
const cornersOf = (points: ServicePlan['past']) =>
  points.filter((point, index) => {
    const [before, after] = [points[index - 1], points[index + 1]]
    return before === undefined || after === undefined || !isStraight(before, point, after)
  })

const servicePlan = (
  kind: string,
  members: ReadonlyArray<AccountForecast>,
  options: { readonly inputs: ReadonlyArray<ForecastAccountInput>; readonly now: number },
): ServicePlan => {
  const { inputs, now } = options
  const planned = members.flatMap(account => (account.window === null ? [] : [{ account, window: account.window }]))
  const paces = planned.flatMap(({ window }) => (window.pacePerHour === null ? [] : [window.pacePerHour]))
  const pacePerHour = paces.length === 0 ? null : paces.reduce((total, pace) => total + pace, 0)
  const { ahead, end, resets, segments, start } = playForward(planned, pacePerHour ?? 0, now)
  const turn = (id: string) => {
    const index = segments.findIndex(segment => segment.account === id)
    return index === -1 ? segments.length : index
  }
  return {
    kind,
    start,
    end,
    accounts: planned.map(({ account }) => account.id).toSorted((left, right) => turn(left) - turn(right)),
    capacity: planned.length * 100,
    used: planned.reduce((total, { window }) => total + window.used, 0),
    pacePerHour,
    past: planned.length === 0 ? [] : cornersOf([...lookBack(planned, inputs, now), ...ahead.slice(0, 1)]),
    ahead: planned.length === 0 ? [] : cornersOf(ahead),
    resets,
    segments,
    noneFreeHours: segments.reduce((total, { account, end: to, start: from }) => total + (account === null ? (to - from) / hourMs : 0), 0),
    unread: members.flatMap(account => (account.window === null ? [account.id] : [])),
  }
}

/** The first hour with none free; a service with none comes after, and one nobody read last. */
const urgency = (plan: ServicePlan) => {
  if (plan.segments.length === 0) return Number.POSITIVE_INFINITY
  return plan.segments.find(segment => segment.account === null)?.start ?? plan.end
}

/** The coming week of every service, the first to have nothing left first. */
const servicePlans = (options: {
  readonly accounts: ReadonlyArray<AccountForecast>
  readonly inputs: ReadonlyArray<ForecastAccountInput>
  readonly now: number
}): ReadonlyArray<ServicePlan> =>
  [...Map.groupBy(options.accounts, account => account.kind)]
    .map(([kind, members]) => servicePlan(kind, members, options))
    .toSorted((left, right) => urgency(left) - urgency(right))

/** The accounts of one service as one pool. */
export class QuotaCover {
  static readonly plans = servicePlans
}
