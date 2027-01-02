/* oxlint-disable antislop/no-export-bag -- the snooze preset seam: its Schema is the thread setting, its resolver the one place a preset becomes a wake time, and both the settings and the list read them from here. */
import { Schema } from 'effect'

/** The furthest a `minutes` preset may wake out, 30 days: a snooze, not an archive. */
const MAX_SNOOZE_PRESET_MINUTES = 30 * 24 * 60
/** At most how many presets the Snooze submenu holds. */
export const MAX_SNOOZE_PRESETS = 8

/** Days a preset can wake on: today, tomorrow, or the next occurrence of a weekday. */
const SnoozePresetDay = Schema.Literals(['today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'])
type SnoozePresetDay = typeof SnoozePresetDay.Type

/**
 * One Snooze menu option: `after` wakes a fixed number of minutes from now; `at` wakes at a local time on that day
 * (`today` is left out once that time has passed).
 */
export const SnoozePreset = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('after'),
    minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_SNOOZE_PRESET_MINUTES })),
  }),
  Schema.Struct({
    kind: Schema.Literal('at'),
    day: SnoozePresetDay,
    time: Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/u)),
  }),
])
export type SnoozePreset = typeof SnoozePreset.Type

export const SnoozePresetSettings = Schema.Array(SnoozePreset).check(Schema.isMaxLength(MAX_SNOOZE_PRESETS))
export type SnoozePresetSettings = typeof SnoozePresetSettings.Type

/** Today's menu: for an hour and until tomorrow 09:00; a pack or person can replace the list. */
export const DEFAULT_SNOOZE_PRESETS: SnoozePresetSettings = [
  { kind: 'after', minutes: 60 },
  { kind: 'at', day: 'tomorrow', time: '09:00' },
]

/** One resolved preset: its stable id, its menu words and the epoch-ms time it wakes at. */
interface ResolvedSnoozePreset {
  readonly id: string
  readonly label: string
  readonly whenLabel: string
  readonly snoozedUntil: number
}

const WEEKDAY_INDEX = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
} satisfies Record<Exclude<SnoozePresetDay, 'today' | 'tomorrow'>, number>
const WEEKDAY_NAME = {
  sunday: 'Sunday',
  monday: 'Monday',
  tuesday: 'Tuesday',
  wednesday: 'Wednesday',
  thursday: 'Thursday',
  friday: 'Friday',
  saturday: 'Saturday',
} satisfies Record<keyof typeof WEEKDAY_INDEX, string>
const WEEKDAY_SHORT = {
  sunday: 'Sun',
  monday: 'Mon',
  tuesday: 'Tue',
  wednesday: 'Wed',
  thursday: 'Thu',
  friday: 'Fri',
  saturday: 'Sat',
} satisfies Record<keyof typeof WEEKDAY_INDEX, string>

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** "In 1 hour", "In 3 hours", "In 30 minutes": the largest unit that divides evenly. */
const durationLabel = (minutes: number): string => {
  if (minutes % (24 * 60) === 0) return `In ${plural(minutes / (24 * 60), 'day', 'days')}`
  if (minutes % 60 === 0) return `In ${plural(minutes / 60, 'hour', 'hours')}`
  return `In ${plural(minutes, 'minute', 'minutes')}`
}

const daysAheadOf = (day: SnoozePresetDay, now: Date): number => {
  if (day === 'today') return 0
  if (day === 'tomorrow') return 1
  return (WEEKDAY_INDEX[day] - now.getDay() + 7) % 7 || 7
}

/** The wake instant at a local hour and minute, built in one call so a DST gap does not carry into the next day. */
const localDateAt = (base: Date, daysAhead: number, hour: number, minute: number): Date =>
  new Date(base.getFullYear(), base.getMonth(), base.getDate() + daysAhead, hour, minute)

/** A preset's stable id, also what a saved menu choice names: `after:60`, `at:tomorrow:09:00`. */
export const snoozePresetId = (preset: SnoozePreset): string => (preset.kind === 'after' ? `after:${preset.minutes}` : `at:${preset.day}:${preset.time}`)

const dayLabel = (day: SnoozePresetDay, daysAhead: number): string => {
  if (daysAhead === 0) return 'Later today'
  if (daysAhead === 1) return 'Tomorrow'
  if (daysAhead === 7) return 'Next week'
  if (day === 'today' || day === 'tomorrow') return ''
  return WEEKDAY_NAME[day]
}

const whenLabelOf = (day: SnoozePresetDay, time: string, daysAhead: number): string => {
  if (daysAhead <= 1 || day === 'today' || day === 'tomorrow') return time
  return `${WEEKDAY_SHORT[day]} ${time}`
}

const resolveAt = (preset: Extract<SnoozePreset, { kind: 'at' }>, now: Date, nowMillis: number): ResolvedSnoozePreset | null => {
  const daysAhead = daysAheadOf(preset.day, now)
  const hour = Number(preset.time.slice(0, 2))
  const minute = Number(preset.time.slice(3))
  const wake = localDateAt(now, daysAhead, hour, minute)
  // A "today" option whose time has passed is left out until tomorrow.
  if (wake.getTime() <= nowMillis) return null

  return {
    id: snoozePresetId(preset),
    label: dayLabel(preset.day, daysAhead),
    whenLabel: whenLabelOf(preset.day, preset.time, daysAhead),
    snoozedUntil: wake.getTime(),
  }
}

/**
 * The presets as the menu shows them at `now` (epoch ms): each with its stable id, menu words and wake time. A "today"
 * wake whose time already passed is left out, so the menu never offers a snooze in the past. Pure; local time.
 */
export const resolveSnoozePresets = (presets: ReadonlyArray<SnoozePreset>, now: number): ReadonlyArray<ResolvedSnoozePreset> => {
  const date = new Date(now)
  const resolved: Array<ResolvedSnoozePreset> = []
  for (const preset of presets) {
    if (preset.kind === 'after') {
      resolved.push({
        id: snoozePresetId(preset),
        label: durationLabel(preset.minutes),
        whenLabel: '',
        snoozedUntil: now + preset.minutes * 60_000,
      })
    } else {
      const entry = resolveAt(preset, date, now)
      if (entry !== null) resolved.push(entry)
    }
  }
  return resolved
}
