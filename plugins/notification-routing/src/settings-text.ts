import type { RouteReason } from '@notrecode/runtime-contracts/notifications'
import type { QuietHours, SentTest, Weekday } from './contracts.ts'

/**
 * The words both settings surfaces (the web section and the TUI screen) use for quiet hours and channels, so a window
 * reads the same everywhere: the days as Slack's schedule names them, the default window, and a channel's display name.
 */

const week: ReadonlyArray<{ readonly day: Weekday; readonly letter: string; readonly name: string }> = [
  { day: 'monday', letter: 'M', name: 'Monday' },
  { day: 'tuesday', letter: 'T', name: 'Tuesday' },
  { day: 'wednesday', letter: 'W', name: 'Wednesday' },
  { day: 'thursday', letter: 'T', name: 'Thursday' },
  { day: 'friday', letter: 'F', name: 'Friday' },
  { day: 'saturday', letter: 'S', name: 'Saturday' },
  { day: 'sunday', letter: 'S', name: 'Sunday' },
]

const workdays: ReadonlyArray<Weekday> = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday']

const channelNames = new Map([
  ['desktop', 'Desktop'],
  ['push', 'Push'],
  ['terminal', 'Terminal'],
  ['email', 'Email'],
])

/** Why the router held a channel back, in the words a person reads in the Send test notification. */
const heldReasons = {
  'quiet-hours': 'quiet hours',
  mute: 'muted',
  default: 'off until you turn it on',
  permission: 'not available here',
  preference: 'your rule',
  breakthrough: 'breaks through',
  advice: 'advice',
} satisfies Record<typeof RouteReason.Type, string>

/** The days as Slack's schedule names them: Every day, Weekdays, Weekends, or the days themselves. */
const daysLabel = (days: ReadonlyArray<Weekday>): string => {
  const set = new Set(days)
  if (set.size === 7) return 'Every day'
  if (set.size === 5 && workdays.every(day => set.has(day))) return 'Weekdays'
  if (set.size === 2 && set.has('saturday') && set.has('sunday')) return 'Weekends'
  return week
    .filter(entry => set.has(entry.day))
    .map(entry => entry.name.slice(0, 3))
    .join(', ')
}

export class SettingsText {
  /** The week in ISO order, with the one-letter toggle and the full name each day shows. */
  static readonly week = week

  /** One window as a line: `Weekdays, 22:00–07:30 (Europe/Paris)`, or `Off`. */
  static readonly quietSummary = (quiet: QuietHours | undefined): string =>
    quiet === undefined ? 'Off' : `${daysLabel(quiet.days)}, ${quiet.start}–${quiet.end} (${quiet.zone})`

  /** Slack's default schedule: every day, 22:00 to 08:00, in the zone the person's own device is in. */
  static readonly defaultQuiet = (zone: string): QuietHours => ({ zone, days: week.map(entry => entry.day), start: '22:00', end: '08:00' })

  /** A channel's name as a header: the ones notrecode ships, then the id as written. */
  static readonly channelLabel = (channel: string): string => channelNames.get(channel) ?? channel

  /**
   * The Send test notification: where the test went, what the router held back and why, and what became of the mail. The
   * router answers the test as it would a real notification (M51), so a held channel is named rather than silently
   * missing, and a relay's refusal reads here instead of in a log nobody opens.
   */
  static readonly sentNotice = (sent: SentTest): string => {
    const went = sent.channels.map(channel =>
      channel === 'in-app'
        ? 'In the inbox'
        : channel === 'email' && sent.mail !== undefined
          ? `${SettingsText.channelLabel(channel)} (${sent.mail.to})`
          : SettingsText.channelLabel(channel),
    )
    const held = (sent.held ?? []).map(entry => `${SettingsText.channelLabel(entry.channel)} (${heldReasons[entry.reason]})`)
    return [
      went.length === 0 ? `${sent.title} is in your inbox.` : `${sent.title} went to ${went.join(', ')}.`,
      ...(held.length === 0 ? [] : [`Held back: ${held.join(', ')}.`]),
      ...(sent.mail?.state === 'failed' ? [`The mail to ${sent.mail.to || 'you'} failed: ${sent.mail.reason ?? 'the relay refused it'}.`] : []),
    ].join(' ')
  }
}
