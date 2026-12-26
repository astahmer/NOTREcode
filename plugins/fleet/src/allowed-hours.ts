import { DateTime, Effect, Option, Schema } from 'effect'

/**
 * The daily hours a host may run fleet work, in its own time zone: a machine somebody else uses in the daytime takes
 * work only from 00:00 to 08:00. `notification-routing`'s quiet hours answer "is it quiet now"; placement also needs
 * when the window ends, so work that could run past the end is never started, and `24:00` as an end.
 */

const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const
const HostDay = Schema.Literals(days)
type HostDay = typeof HostDay.Type

const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/u
const isZone = Schema.makeFilter<string>(zone =>
  Option.isSome(DateTime.zoneMakeNamed(zone)) ? undefined : `"${zone}" is not a time zone; use a name like Europe/Paris`,
)

export const AllowedHours = Schema.Struct({
  days: Schema.Array(HostDay)
    .check(Schema.isMinLength(1))
    .annotate({ description: 'The days the hours start on; hours that end the next morning belong to the day they started.' })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(days))),
  from: Schema.String.check(Schema.isPattern(time)).annotate({ description: 'When work may start, `HH:MM`, for example `00:00`.' }),
  to: Schema.String.check(Schema.isPattern(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/u)).annotate({
    description: 'When work must have ended, `HH:MM` up to `24:00`. At or before `from` it means the next day.',
  }),
  timeZone: Schema.String.check(isZone).annotate({ description: 'The time zone both times are read in, for example `Europe/Paris`.' }),
})
export type AllowedHours = typeof AllowedHours.Type

/** The hours at one instant. */
interface HoursNow {
  readonly open: boolean
  /** When the open window started; null while closed. */
  readonly since: number | null
  /** When it closes, or while closed when it opens next; null for hours that never close. */
  readonly changesAt: number | null
}

const dayMs = 24 * 60 * 60_000
/** Yesterday's window can reach into today, and a week and a day ahead always holds the next start. */
const lookedAt = [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8] as const

const partsOf = (wall: string) => ({ hour: Number(wall.slice(0, 2)), minute: Number(wall.slice(3)) })

/** The windows around `now`, oldest first, with windows that touch joined: nights that end at 24:00 run into the next. */
const windowsAround = (hours: AllowedHours, now: number): ReadonlyArray<{ readonly start: number; readonly end: number }> => {
  const local = Option.map(DateTime.makeZoned(now, { timeZone: hours.timeZone }), DateTime.toParts)
  if (Option.isNone(local)) return []
  const { year, month, day } = local.value
  const instant = (offset: number, wall: string) => {
    const date = DateTime.toPartsUtc(DateTime.add(DateTime.makeUnsafe({ year, month, day }), { days: offset }))
    const zoned = DateTime.makeZoned(
      { year: date.year, month: date.month, day: date.day, ...partsOf(wall) },
      { timeZone: hours.timeZone, adjustForTimeZone: true },
    )
    return Option.match(zoned, { onNone: () => Number.NaN, onSome: DateTime.toEpochMillis })
  }
  const joined: Array<{ start: number; end: number }> = []
  for (const offset of lookedAt) {
    // `weekDay` counts from Sunday, the list from Monday.
    const weekDay = days[(local.value.weekDay + offset + 13) % 7]
    if (weekDay === undefined || !hours.days.includes(weekDay)) continue
    const start = instant(offset, hours.from)
    const end = hours.to === '24:00' ? instant(offset + 1, '00:00') : instant(offset + (hours.to <= hours.from ? 1 : 0), hours.to)
    const last = joined.at(-1)
    if (last !== undefined && start <= last.end) last.end = Math.max(last.end, end)
    else joined.push({ start, end })
  }
  return joined
}

const at = (hours: AllowedHours, now: number): HoursNow => {
  const windows = windowsAround(hours, now)
  const open = windows.find(window => window.start <= now && now < window.end)
  if (open !== undefined) return { open: true, since: open.start, changesAt: open.end - now > 7 * dayMs ? null : open.end }
  return { open: false, since: null, changesAt: windows.find(window => window.start > now)?.start ?? null }
}

/** How long work started at `now` may run: 0 while closed, null without a limit. */
const leftMs = (hours: AllowedHours | null, now: number): number | null => {
  if (hours === null) return null
  const current = at(hours, now)
  if (!current.open) return 0
  return current.changesAt === null ? null : current.changesAt - now
}

/** When a window closes next: the open one's end, or while closed the end of the one that opens next. Null when none ends. */
const endsAt = (hours: AllowedHours, now: number): number | null => {
  const current = at(hours, now)
  return current.open || current.changesAt === null ? current.changesAt : at(hours, current.changesAt).changesAt
}

const short = (day: HostDay) => `${day.charAt(0).toUpperCase()}${day.slice(1, 3)}`

/** `every day`, `Mon–Fri` or `Sat, Sun`. */
const dayWords = (hours: AllowedHours): string => {
  const chosen = days.filter(day => hours.days.includes(day))
  const [first] = chosen
  const last = chosen.at(-1)
  if (chosen.length === days.length || first === undefined || last === undefined) return 'every day'
  const inARow = days.indexOf(last) - days.indexOf(first) === chosen.length - 1
  return inARow && chosen.length > 2 ? `${short(first)}–${short(last)}` : chosen.map(short).join(', ')
}

/** What a list says about a host's hours: `Allowed 00:00–08:00`, with its days when they are not every day. */
const words = (hours: AllowedHours): string => {
  const on = dayWords(hours)
  return `Allowed ${hours.from}–${hours.to}${on === 'every day' ? '' : ` ${on}`}`
}

export const HostHours = { days, at, leftMs, endsAt, dayWords, words }
