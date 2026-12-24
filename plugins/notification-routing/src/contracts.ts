import { defineOperation } from '@notrecode/kernel/operation'
import {
  NotificationAudienceUnsupported,
  NotificationRecipient,
  NotificationSeverity,
  RouteReason,
  RouteRequest,
} from '@notrecode/runtime-contracts/notifications'
import { Schema } from 'effect'

/**
 * The routing policy contract: who a notification event reaches and which channels each recipient actually gets, after
 * their own preferences, mutes, device permissions and quiet hours. A producer never imports this module; the neutral
 * event and the delivery seam live in `@notrecode/runtime-contracts/notifications`.
 */

const BoundedId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The weekdays a quiet-hours window can open on, in ISO order. */
const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const
export const Weekday = Schema.Literals(weekdays)
export type Weekday = typeof Weekday.Type

/** One local wall-clock time, `HH:MM`, in the zone its quiet-hours window names. */
export const WallClock = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/u))
export type WallClock = typeof WallClock.Type

/**
 * When a person does not want to be interrupted: a local window in one IANA zone, on selected weekdays, opening at
 * `start` and closing at `end`. A window whose `end` is earlier than its `start` runs overnight, so `22:00`–`07:00`
 * opened on Wednesday is quiet until Thursday morning.
 */
export const QuietHours = Schema.Struct({
  /** An IANA zone id from the person's own preference; never the process zone or a guessed locale. */
  zone: BoundedId,
  /** The weekdays the window opens on. */
  days: Schema.Array(Weekday),
  start: WallClock,
  end: WallClock,
  /**
   * Whether `blocking` events still interrupt inside this window. Absent, the installation's policy decides (blocking
   * by default). This can only narrow a quiet window; it never overrides OS Focus or a refused permission.
   */
  breakthrough: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether a judge's urgency advice may interrupt this window when the installation asks for one. Absent or `false`
   * keeps every non-breaking event held back; it can only widen this window, never a mute, a channel preference or the
   * OS's own Focus mode.
   */
  breakthroughByAdvice: Schema.optionalKey(Schema.Boolean.annotate({ description: "Let a judge's urgency advice break this quiet window. Default false." })),
})
export type QuietHours = typeof QuietHours.Type

/** The chosen zone is not an IANA id this process knows, so its quiet hours cannot be honored. */
export class QuietHoursZoneUnknown extends Schema.TaggedError<QuietHoursZoneUnknown>()('QuietHoursZoneUnknown', {
  zone: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What one recipient's rule decides for one channel of one kind. */
export const PreferenceDecision = Schema.Literals(['enabled', 'muted', 'unavailable'])
export type PreferenceDecision = typeof PreferenceDecision.Type

/** The subject a rule or an event is about, so a rule can narrow to one item instead of a whole kind. */
export const NotificationSubjectRef = Schema.Struct({ kind: BoundedId, id: BoundedId })
export type NotificationSubjectRef = typeof NotificationSubjectRef.Type

/** The selectors a stored rule uses: one helper answers "does this rule cover that kind or channel". */
export class NotificationSelectors {
  /** A kind selector is `*` (every kind), `runs.*` (one namespace) or `runs.failed` (exactly one kind). */
  static readonly kind = (value: string): boolean => {
    if (value === '*') return true
    if (value.length === 0) return false
    const wildcard = value.indexOf('*')
    if (wildcard === -1) return !value.includes(' ')
    return value.endsWith('.*') && wildcard === value.length - 1 && value.length > 2
  }

  /** A channel selector is `*` (every channel) or exactly one channel id. */
  static readonly channel = (value: string): boolean => value === '*' || (value.length > 0 && !value.includes('*'))

  /** Whether one kind matches a selector: a namespace selector also names the namespace itself. */
  static readonly matchesKind = (input: { readonly selector: string; readonly kind: string }): boolean => {
    if (input.selector === '*') return true
    if (!input.selector.endsWith('.*')) return input.kind === input.selector
    const namespace = input.selector.slice(0, -2)
    return input.kind === namespace || input.kind.startsWith(`${namespace}.`)
  }
}

/** The neutral audience vocabulary the router answers, re-exported so a reader of this entry needs one import. */
export { NotificationAudienceUnsupported, NotificationRecipient, RouteRequest }

/**
 * One stored rule as the settings surface reads it back: the selectors it covers, what it decides, and whether it is
 * narrowed to one of the person's devices (`null` for the account).
 */
const PreferenceRule = Schema.Struct({
  kind: BoundedId,
  subject: Schema.NullOr(NotificationSubjectRef),
  channel: BoundedId,
  decision: PreferenceDecision,
  device: Schema.NullOr(BoundedId),
  updatedAt: Millis,
})

/** One stored quiet window, and the device it is narrowed to (`null` for the account). */
const QuietHoursPreference = Schema.Struct({ quiet: QuietHours, device: Schema.NullOr(BoundedId), updatedAt: Millis })

/** One kind a producer declared, as a settings surface lists it: its id, its title and how much it interrupts. */
export const NotificationKindInfo = Schema.Struct({ id: BoundedId, title: Schema.String, severity: NotificationSeverity })
export type NotificationKindInfo = typeof NotificationKindInfo.Type

/**
 * What one kind gets on one channel for the person's account, after every rule they stored: the same precedence a routed
 * event uses, so a settings surface shows the answer instead of re-deriving it. `*` is every kind no narrower rule names.
 */
const EffectivePreference = Schema.Struct({ kind: BoundedId, channel: BoundedId, decision: PreferenceDecision, reason: RouteReason })

/** One device a person's settings can be narrowed to: its id (the push subscription's) and the label it was given. */
const NotificationDevice = Schema.Struct({ id: BoundedId, label: Schema.NullOr(Schema.String) })

/** One kind's answer on one channel for one device, as the per-device rows of a settings surface draw it. */
const DeviceEffectivePreference = Schema.Struct({ device: BoundedId, ...EffectivePreference.fields })

/**
 * Everything one person's settings read back: every rule and window they own, and nothing of anybody else's; the channels
 * this installation dispatches to, the kinds its producers declared, each kind's effective answer per channel, and whether
 * the installation asks a judge about urgency (so a surface offers the advice switch only where it can matter).
 */
export const PreferencesView = Schema.Struct({
  rules: Schema.Array(PreferenceRule),
  quietWindows: Schema.Array(QuietHoursPreference),
  channels: Schema.Array(BoundedId),
  kinds: Schema.Array(NotificationKindInfo),
  effective: Schema.Array(EffectivePreference),
  urgencyAdvice: Schema.Literals(['off', 'decide']),
  /**
   * The person's devices a rule or quiet window can name: each push subscription (a phone's installed app, a browser),
   * by the label it was subscribed with, then any device a stored row still names. Absent from an older router.
   */
  devices: Schema.optionalKey(Schema.Array(NotificationDevice)),
  /**
   * What each kind gets on each per-device channel for each device: the account answer, narrowed by the device's own
   * rules. A device row never makes a channel louder than the account row, because the account answer is asked first.
   */
  deviceEffective: Schema.optionalKey(Schema.Array(DeviceEffectivePreference)),
})
export type PreferencesView = typeof PreferencesView.Type

/** The preference rows could not be decoded or persisted; the notification itself is unaffected. */
export class RoutingStorageFailure extends Schema.TaggedError<RoutingStorageFailure>()('RoutingStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A setting the caller sent that cannot be stored as sent, with the field and the fix. */
export class NotificationSettingInvalid extends Schema.TaggedError<NotificationSettingInvalid>()('NotificationSettingInvalid', {
  field: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * A transport caller writing a setting it does not own: a paired device may narrow its own row, never rewrite the
 * person's account row, until an explicit device-to-person delegation exists.
 */
export class NotificationSettingDenied extends Schema.TaggedError<NotificationSettingDenied>()('NotificationSettingDenied', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Served to the web page (`@ui`), like the push operations beside them: Settings › Notification rules reads and writes
 * through these, and every one answers for the caller only, so a page needs no `server.expose` entry to show the section.
 */
const settingsPage = ['ui'] as const

/** Every way a setting read or write can be refused, so each tag keeps its own meaning and hint. */
const NotificationSettingRefused = Schema.Union([NotificationSettingInvalid, NotificationSettingDenied, QuietHoursZoneUnknown, RoutingStorageFailure])

export const notificationsPreferences = defineOperation({
  id: 'notifications.preferences',
  exposure: settingsPage,
  kind: 'query',
  version: '1',
  description:
    "The caller's own notification preferences: one rule per kind, channel and device, plus every quiet window they own. Runs only when the user asks what their notification settings are.",
  input: Schema.Struct({}),
  output: PreferencesView,
  error: NotificationSettingRefused,
})

export const notificationsSetPreference = defineOperation({
  id: 'notifications.setPreference',
  exposure: settingsPage,
  kind: 'mutation',
  version: '1',
  description:
    'Set one notification rule for the calling person: a kind selector, a channel selector and a decision, optionally narrowed to one subject or one device. Runs only when the user changes a notification setting.',
  input: Schema.Struct({
    kind: BoundedId,
    channel: BoundedId,
    decision: PreferenceDecision,
    /** Narrow the rule to one subject (`{ kind, id }`); absent, it covers the whole kind selector. */
    subject: Schema.optionalKey(NotificationSubjectRef),
    /** Narrow the rule to one of the person's devices; absent, it covers the account. */
    device: Schema.optionalKey(BoundedId),
  }),
  output: PreferencesView,
  error: NotificationSettingRefused,
})

export const notificationsSetQuietHours = defineOperation({
  id: 'notifications.setQuietHours',
  exposure: settingsPage,
  kind: 'mutation',
  version: '1',
  description:
    "Set, replace or clear (with `quiet: null`) the calling person's quiet-hours window: an IANA zone, the weekdays it opens on, and its local start and end. Runs only when the user changes their quiet hours.",
  input: Schema.Struct({ quiet: Schema.NullOr(QuietHours), device: Schema.optionalKey(BoundedId) }),
  output: PreferencesView,
  error: NotificationSettingRefused,
})

export const notificationsMute = defineOperation({
  id: 'notifications.mute',
  exposure: settingsPage,
  kind: 'mutation',
  version: '1',
  description:
    'Mute one kind or one subject for the calling person: interruptions stop while the in-app record still arrives. Runs only when the user mutes a notification.',
  input: Schema.Struct({ kind: Schema.optionalKey(BoundedId), subject: Schema.optionalKey(NotificationSubjectRef), device: Schema.optionalKey(BoundedId) }),
  output: PreferencesView,
  error: NotificationSettingRefused,
})

export const notificationsUnmute = defineOperation({
  id: 'notifications.unmute',
  exposure: settingsPage,
  kind: 'mutation',
  version: '1',
  description: 'Undo a mute for the calling person, by the same kind or subject selector it was set with. Runs only when the user unmutes a notification.',
  input: Schema.Struct({ kind: Schema.optionalKey(BoundedId), subject: Schema.optionalKey(NotificationSubjectRef), device: Schema.optionalKey(BoundedId) }),
  output: PreferencesView,
  error: NotificationSettingRefused,
})

/** One test notification's outcome: for which kind row it was sent, and the channels that row has switched on. */
export const SentTest = Schema.Struct({
  kind: BoundedId,
  title: Schema.String,
  /** The channels the notice went to, in this plugin's own words (`in-app`, `desktop`, `push`, `email`). */
  channels: Schema.Array(BoundedId),
  /**
   * The channels the router held back for this person now, and why (quiet hours, a mute, email left off): the test is
   * answered by the router as a real notification of that kind would be, so it never claims a channel that would stay
   * silent. Absent from an older router.
   */
  held: Schema.optionalKey(Schema.Array(Schema.Struct({ channel: BoundedId, reason: RouteReason }))),
  /** The test mail's outcome when the router let email through: the address, and the relay's refusal if it refused. */
  mail: Schema.optionalKey(Schema.Struct({ to: Schema.String, state: Schema.String, reason: Schema.NullOr(Schema.String) })),
})
export type SentTest = typeof SentTest.Type

/**
 * A settings surface's test notification: one clearly labelled notification, published through the real path so it lands in
 * the inbox and fires the desktop notification, to exactly the channels one kind's row has checked (every kind `*` with none).
 */
export const notificationsSendTest = defineOperation({
  id: 'notifications.sendTest',
  exposure: settingsPage,
  kind: 'mutation',
  version: '1',
  description:
    'Send one clearly labelled test notification through the real notification path, to the channels the router lets through for this person and one notification kind now (or every kind when none is named): it appears in the inbox marked as a test, fires the desktop notification and the push where they are on, mails it where email is on, and names each channel held back (quiet hours, a mute, email left off). Runs only when the user asked.',
  input: Schema.Struct({
    kind: Schema.optionalKey(
      BoundedId.annotate({ description: 'The notification kind whose row to test, as Settings › Notification rules lists it; omitted tests every kind.' }),
    ),
  }),
  output: SentTest,
  error: NotificationSettingRefused,
})
