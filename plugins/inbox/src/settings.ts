import { participantKinds } from '@notrecode/kernel/vocabulary'
import { SecretReference } from '@notrecode/runtime-contracts/secret-reference'
import { Schema } from 'effect'
import { InboxBadge, NotificationCategory } from './contracts.ts'

/** `plugins.builtin.inbox.config.webPush`: present, the `web-push` plugin loads beside the inbox. */
const WebPushConfig = Schema.Struct({
  vapidKey: SecretReference.annotate({ description: "`secret:ALIAS` holding the private VAPID JWK JSON `{ kty: 'EC', crv: 'P-256', d, x, y }`." }),
  subject: Schema.String.check(Schema.isPattern(/^(mailto:|https:\/\/)/)).annotate({
    description: '`mailto:` or `https:` URL the push service can contact about this sender (VAPID requires one).',
  }),
  allowedEndpoints: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: 'Origins allowed on top of the browser push services: a local test server or a self-hosted push service.',
  }),
  ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 }))).annotate({
    description: 'How long a push service keeps an undelivered message, in seconds. Default 86400 (one day).',
  }),
})

/**
 * `plugins.builtin.inbox.config.email`: present, the `email` plugin loads beside the inbox. A relay a person already uses
 * (their provider's SMTP submission port, or a relay on this machine); notrecode calls no mail API of its own.
 */
const EmailConfig = Schema.Struct({
  smtp: Schema.Struct({
    host: Schema.NonEmptyString.annotate({ description: 'The SMTP relay to submit mail to, e.g. `smtp.fastmail.com` or `127.0.0.1` for a local relay.' }),
    port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))).annotate({
      description: 'Default 587 with `starttls`, 465 with `tls`, 25 with `none`.',
    }),
    security: Schema.optionalKey(Schema.Literals(['starttls', 'tls', 'none'])).annotate({
      description:
        '`starttls` (default): update after the greeting, port 587. `tls`: TLS from the first byte, port 465. `none`: a relay on this machine only; a password is never sent in the clear to another server.',
      default: 'starttls',
    }),
    username: Schema.optionalKey(Schema.String).annotate({ description: 'The SMTP username (AUTH PLAIN); absent, nothing authenticates.' }),
    password: Schema.optionalKey(SecretReference).annotate({ description: '`secret:ALIAS` holding the SMTP password, resolved per send.' }),
  }),
  from: Schema.NonEmptyString.annotate({ description: 'The `From:` of every mail, e.g. `notrecode <bot@example.com>`.' }),
  recipients: Schema.Record(Schema.String, Schema.String).annotate({
    description:
      'Participant id → address. Only a person listed here can get mail, and only for the kinds they turn email on for in Settings › Notification rules.',
  }),
  federatedRecipients: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))).annotate({
    description:
      'Installation id → participant id → address, for people of another installation. `alice` from there is not the `alice` in `recipients`: she gets mail only at the address given here, and none without one.',
  }),
  mode: Schema.optionalKey(Schema.Literals(['each', 'digest'])).annotate({
    description: '`each` (default): one mail per notification. `digest`: one mail gathering what arrived in `digestMinutes`.',
    default: 'each',
  }),
  digestMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_440 }))).annotate({
    description: 'How long a digest gathers before it is sent. Default 60.',
    default: 60,
  }),
  link: Schema.optionalKey(Schema.String).annotate({ description: 'The web address a mail links to, e.g. `https://notre.example.com/`.' }),
})
export type EmailConfig = typeof EmailConfig.Type

/** `plugins.builtin.inbox.config`. */
export const InboxConfig = Schema.Struct({
  directory: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.NonEmptyString, kind: Schema.Literals(participantKinds), name: Schema.optionalKey(Schema.String) })),
  ).annotate({ description: 'Participants `@name` mentions resolve to before they post in a thread.' }),
  terminalNotifications: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Record the notifications programs send with terminal escapes (OSC 9/99/777). On by default; the escapes are stripped from output either way.',
    default: true,
  }),
  badge: Schema.optionalKey(InboxBadge).annotate({
    description:
      'What the notification badges count (the bell, its Notifications panel, the phone’s menu row and the status line). `for-you` (default): only what waits on you, an unread For you or Needs action row; the agents’ finished and failed runs keep their own count inside the Agents tab. `everything`: every unread row, agents’ runs included.',
    default: 'for-you',
  }),
  categories: Schema.optionalKey(Schema.Array(NotificationCategory)).annotate({
    description:
      'Notification categories, in match order: which rows reach the desktop, web push and the in-app badge, and which OS sound plays (`null` = silent). A configured entry with a default id replaces that default; the remaining defaults follow. Absent = the six defaults (see `notifications.categories`).',
  }),
  autoArchive: Schema.optionalKey(
    Schema.Struct({
      readHours: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
        description: 'Archive a read row that asks nothing of you this many hours after it was read. Default 24; 0 turns it off.',
        default: 24,
      }),
      unreadDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
        description: 'Archive an unread row that asks nothing of you this many days after it arrived. Default 7; 0 turns it off.',
        default: 7,
      }),
      failedReadDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
        description: 'Archive a read failure this many days after it was read; an unread failure stays. Default 7; 0 turns it off.',
        default: 7,
      }),
    }),
  ).annotate({
    description:
      'An hourly pass archives what nobody needs to see again. Nothing is deleted: archived rows stay listable, and a material new event brings a row back. Open permission requests, snoozed rows and unread failures are never archived.',
  }),
  webPush: Schema.optionalKey(WebPushConfig).annotate({
    description:
      "Web Push (VISION §6.5): browser and installed-PWA subscriptions for a participant's inbox. Off by default, because it needs a key pair and nothing can be sent until `vapidKey` resolves. `push.publicKey`, `push.subscribe`, `push.list`, `push.unsubscribe` and `push.test` exist only while it is configured.",
  }),
  email: Schema.optionalKey(EmailConfig).annotate({
    description:
      'Email (VISION §6.5): mail through an SMTP relay for the kinds a person routes to email in Settings › Notification rules, held through their quiet hours. Off by default; even when configured, nobody gets mail until they turn email on for a kind.',
  }),
})
export type InboxConfig = typeof InboxConfig.Type
