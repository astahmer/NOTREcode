import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The email plugin's own operations (M51): a test mail a person sends themselves from Settings › Notifications › Email
 * or `notre inbox email test`, and the state of their mail, so a relay's permanent refusal reads in Settings instead of
 * in a log nobody opens. Both answer for the caller only: nobody reads another person's address or failed mail.
 */

/** The caller has no address in `inbox.email.recipients`: the router may say yes, but there is nowhere to mail. */
export class EmailAddressMissing extends Schema.TaggedError<EmailAddressMissing>()('EmailAddressMissing', {
  participant: Schema.String,
  hint: Schema.String,
}) {}

/** The caller sent a test mail moments ago: one per window, so a stuck button or a loop cannot flood the relay or the inbox. */
export class EmailTestTooSoon extends Schema.TaggedError<EmailTestTooSoon>()('EmailTestTooSoon', {
  retryInSeconds: Schema.Int,
  hint: Schema.String,
}) {}

export class EmailStorageFailure extends Schema.TaggedError<EmailStorageFailure>()('EmailStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What the router answered for the caller's email channel: `deliver`, or `suppress` and why (left off, muted, quiet hours). */
const RoutedEmail = Schema.NullOr(Schema.Struct({ decision: Schema.String, reason: Schema.String }))

export const EmailTestResult = Schema.Struct({
  /** The address the test went to: the caller's own entry in `inbox.email.recipients`. */
  to: Schema.String,
  /** `sent` when the relay took it, `failed` when it did not (the reason says what it answered). */
  state: Schema.Literals(['sent', 'failed']),
  reason: Schema.NullOr(Schema.String),
  /**
   * Why a failed test failed, so nobody reads a busy relay as a dead address: `mail` the relay refused this address for
   * good (listed with the refused mail), `relay` it refuses the server settings (the login, the sender; reported as the
   * relay problem), `later` it could not take it now (a 4xx, a dropped connection; send again). Absent when sent, and
   * from an older email plugin.
   */
  failure: Schema.optionalKey(Schema.Literals(['mail', 'relay', 'later'])),
  /**
   * The router's answer for this kind on email now. The test mails whatever it says (a test checks the relay, and a
   * person tests before turning email on), and names the answer so nobody mistakes a working relay for a rule that
   * sends.
   */
  routed: RoutedEmail,
})
export type EmailTestResult = typeof EmailTestResult.Type

export const emailTest = defineOperation({
  id: 'inbox.email.test',
  kind: 'mutation',
  description:
    'Mail one clearly labelled test to the calling person’s own address through the configured SMTP relay, after asking the notification router what it would do with email for that kind (or every kind) now; report whether the relay took it, what it answered if it refused, and the router’s answer. Never mails anyone else. Runs only when the person asked to test email.',
  input: Schema.Struct({
    kind: Schema.optionalKey(
      Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120)).annotate({
        description: 'The notification kind the router is asked about, as Settings › Notification rules lists it; omitted asks about every kind.',
      }),
    ),
  }),
  output: EmailTestResult,
  error: Schema.Union([EmailAddressMissing, EmailTestTooSoon, EmailStorageFailure]),
  /** Like the inbox's own operations: each person tests mail to their own address, so a member may call it remotely. */
  exposure: ['default'],
  /**
   * It asks the notification router (`notify.route`) by id: a boot without the router mails and never
   * says what it would do. `true`: the router itself looks up push and the decision advisor by
   * id, and no contract names what those reach. A mail must not go out half-routed.
   */
  callsOthersById: true,
})

/** One mail the relay refused for good, or never confirmed (`reason` says which): it is not retried, and stays listed until the outbox forgets settled rows. */
const FailedMail = Schema.Struct({
  title: Schema.String,
  kind: Schema.String,
  reason: Schema.String,
  at: Schema.Int,
})

/**
 * The relay refused the server settings themselves (the login, the sender, STARTTLS): every mail would get the same
 * answer, so mail stays queued and the outbox tries again at `retryAt`, backing off, or as soon as the settings change.
 */
const RelayProblem = Schema.Struct({
  /** The relay's answer for the owner; a member, who cannot change the settings, reads that the owner has to. */
  reason: Schema.String,
  at: Schema.Int,
  retryAt: Schema.Int,
})

export const emailStatus = defineOperation({
  id: 'inbox.email.status',
  kind: 'query',
  description:
    'The calling person’s email delivery: the address mail goes to (null without an entry in inbox.email.recipients), how mail is sent (each or digest), the most recent mails the relay refused for good or never confirmed, each with the reason, and whether the relay refuses the server settings (the SMTP username or the sender), which holds everyone’s mail until they change. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    address: Schema.NullOr(Schema.String),
    mode: Schema.Literals(['each', 'digest']),
    failed: Schema.Array(FailedMail),
    /** Set while the relay refuses the server settings: nobody's mail goes until they change or the relay takes it. */
    relay: Schema.NullOr(RelayProblem),
  }),
  error: EmailStorageFailure,
  exposure: ['default'],
})

/** A participant id `config.set` could not name as one row of `inbox.email.recipients`, or a write the store refused. */
export class EmailAddressRefused extends Schema.TaggedError<EmailAddressRefused>()('EmailAddressRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** An address as the SMTP envelope carries it: nothing that could close its angle brackets or start another line. */
const OwnAddress = Schema.String.check(
  Schema.isMaxLength(254),
  Schema.isPattern(/^[^\s<>@,;"]+@[^\s<>@,;"]+$/u, { message: 'an email address such as you@example.com, with no spaces or angle brackets' }),
)

export const emailSetAddress = defineOperation({
  id: 'inbox.email.setAddress',
  kind: 'mutation',
  description:
    'Save the calling person’s own email address in inbox.email.recipients, or clear it with null. Writes only the caller’s own row, never another person’s and never the relay settings. Runs only when the person asked to change their address.',
  input: Schema.Struct({
    address: Schema.NullOr(OwnAddress).annotate({ description: 'Your address, or null to stop getting mail.' }),
  }),
  output: Schema.Struct({ address: Schema.NullOr(Schema.String) }),
  error: EmailAddressRefused,
  /**
   * A remote member has no other way to give their address: `config.set` is the owner's (admin). Safe for any caller,
   * since the row it writes is keyed by the caller's own participant id.
   */
  exposure: ['default'],
  /**
   * The row is written through `config.set` by id (the inbox imports no config package). `true`: no contract names what
   * that write calls in turn, and a write must not stop half-way.
   */
  callsOthersById: true,
})

export const emailOperations = [emailTest, emailStatus, emailSetAddress] as const
