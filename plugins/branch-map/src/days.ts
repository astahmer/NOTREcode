/**
 * The branch map's day markers, read on the sequence axis (ported from the approved mockup's
 * `research/branch-map-mockups-v5.html` day ruler and "on main" notches).
 *
 * The map spaces branches by order, not by time, so a calendar day's edges are read through the roots that leave main:
 * a time between two roots sits between their two positions, older than the oldest root keeps the mockup's two world
 * units an hour, and newer than the newest root stretches from its position to the end of main (`layout.now`). Local
 * midnight starts each day, so days follow the person's clock, DST included.
 */
import type { Layout } from './layout.ts'

const hour = 3_600_000
const maxDays = 400
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

interface Anchor {
  readonly at: number
  readonly x: number
}

const startOfDay = (value: number): number => {
  const date = new Date(value)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

const daysBefore = (midnight: number, days: number): number => {
  const date = new Date(midnight)
  date.setDate(date.getDate() - days)
  return date.getTime()
}

const noonOf = (midnight: number): number => {
  const date = new Date(midnight)
  date.setHours(12, 0, 0, 0)
  return date.getTime()
}

const labelOf = (midnight: number, daysAgo: number): string => {
  const date = new Date(midnight)
  const since = `${months[date.getMonth()] ?? ''} ${date.getDate()}`
  if (daysAgo === 0) return `Today · ${since}`
  if (daysAgo === 1) return `Yesterday · ${since}`
  return `${weekdays[date.getDay()] ?? ''}, ${since}`
}

/** Where the stacks leave main, oldest first: the anchors the days are read against. */
const anchorsOf = (layout: Layout): ReadonlyArray<Anchor> => layout.units.filter(unit => unit.parentUnit === null).map(unit => ({ at: unit.forkAt, x: unit.x }))

const xOfTime = (input: { readonly anchors: ReadonlyArray<Anchor>; readonly now: number; readonly end: number; readonly at: number }): number => {
  const { anchors, now, end, at } = input
  const first = anchors[0]
  if (first === undefined) return 0
  if (at <= first.at) return first.x - ((first.at - at) / hour) * 2
  for (let index = 1; index < anchors.length; index++) {
    const older = anchors[index - 1]
    const newer = anchors[index]
    if (older === undefined || newer === undefined || at > newer.at) continue
    const span = newer.at - older.at
    return older.x + (span === 0 ? 0 : ((at - older.at) / span) * (newer.x - older.x))
  }
  const last = anchors.at(-1)
  if (last === undefined) return 0
  if (now <= last.at) return last.x
  return last.x + ((at - last.at) / (now - last.at)) * (end - last.x)
}

/** Where on main a moment sits, in world x: how the map places main's and its remote's heads. */
export const xOnMain = (input: { readonly layout: Layout; readonly now: number; readonly at: number }): number =>
  xOfTime({ anchors: anchorsOf(input.layout), now: input.now, end: input.layout.now, at: input.at })

/**
 * Each local day's world x span, newest first (`daysAgo: 0` is today: from its midnight to `now`), back until a day
 * starts left of `floor`, plus the midnight (big) and noon (small) ticks that fall inside that range, left to right.
 */
export const dayMarks = (input: { readonly layout: Layout; readonly now: number; readonly floor: number }) => {
  const anchors = anchorsOf(input.layout)
  const xAt = (at: number) => xOfTime({ anchors, now: input.now, end: input.layout.now, at })
  const today = startOfDay(input.now)
  const days: Array<{ readonly daysAgo: number; readonly label: string; readonly startX: number; readonly endX: number; readonly midnight: number }> = []
  let newerX = input.layout.now
  for (let daysAgo = 0; daysAgo < maxDays; daysAgo++) {
    const midnight = daysBefore(today, daysAgo)
    const startX = xAt(midnight)
    days.push({ daysAgo, label: labelOf(midnight, daysAgo), startX, endX: newerX, midnight })
    newerX = startX
    if (startX < input.floor) break
  }
  const ticks: Array<{ readonly x: number; readonly midnight: boolean }> = []
  for (const day of days) {
    ticks.push({ x: day.startX, midnight: true })
    const noon = noonOf(day.midnight)
    if (noon <= input.now) ticks.push({ x: xAt(noon), midnight: false })
  }
  return { days, ticks: ticks.toSorted((a, b) => a.x - b.x) }
}
