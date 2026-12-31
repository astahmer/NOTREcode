import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Option, Record, Result, Schema } from 'effect'
import { emailSetAddress, emailStatus, emailTest, EmailTestResult } from '../email/contracts.ts'

/**
 * Settings › Notifications › Email (M51): the relay notification mail goes through, edited as a form instead of JSON in
 * `plugins.builtin.inbox.config.email`, with a Send test that mails the person through the same relay and the same
 * router question a notification asks, and the mails the relay refused for good with what it answered. The password is
 * never typed here: the form picks a `secret:ALIAS` from the secret store, the only form the config schema accepts.
 *
 * The owner sees the whole form and writes the whole `inbox.email` value at once (`config.set`), so a recipient the
 * form does not show and the link survive a save untouched. Anyone else sees only their own address and how mail is
 * sent: the relay is the owner's, `config.set` refuses them, and their Save writes their own row alone
 * (`inbox.email.setAddress`), so nobody fills in a form whose Save is refused.
 */

/** The config key the form reads and writes: the inbox built-in's `email` field (`plugins.builtin.inbox.config.email`). */
export const emailSettingKey = 'inbox.email'

const Security = Schema.Literals(['starttls', 'tls', 'none'])
const Mode = Schema.Literals(['each', 'digest'])

/** The value as the inbox config schema stores it, read loosely: a field the form does not know passes through. */
const StoredEmail = Schema.Struct({
  smtp: Schema.Struct({
    host: Schema.String,
    port: Schema.optionalKey(Schema.Number),
    security: Schema.optionalKey(Security),
    username: Schema.optionalKey(Schema.String),
    password: Schema.optionalKey(Schema.String),
  }),
  from: Schema.String,
  recipients: Schema.Record(Schema.String, Schema.String),
  federatedRecipients: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))),
  mode: Schema.optionalKey(Mode),
  digestMinutes: Schema.optionalKey(Schema.Number),
  link: Schema.optionalKey(Schema.String),
})
type StoredEmail = typeof StoredEmail.Type
const decodeStored = Schema.decodeUnknownOption(StoredEmail)

/** Every field as the person types it: text until Save checks it, so a half-typed port is never rejected mid-word. */
export const EmailForm = Schema.Struct({
  host: Schema.String,
  port: Schema.String,
  security: Security,
  username: Schema.String,
  /** The secret alias holding the SMTP password (`ALIAS` of `secret:ALIAS`), `''` for none. */
  password: Schema.String,
  from: Schema.String,
  mode: Mode,
  digestMinutes: Schema.String,
  /** The person's own address: their entry in `recipients`, `''` for none. */
  address: Schema.String,
})
export type EmailForm = typeof EmailForm.Type

const FormField = Schema.Literals(['host', 'port', 'username', 'from', 'digestMinutes', 'address'])
type FormField = typeof FormField.Type

export const FailedMail = Schema.Struct({ title: Schema.String, reason: Schema.String, at: Schema.Number })

/** What one read answers: the stored value (null before email is set up), the aliases it may pick, the person's mail state. */
export const EmailSnapshot = Schema.Struct({
  stored: Schema.NullOr(Schema.Json),
  aliases: Schema.Array(Schema.String),
  /** `inbox.email.status`, absent while the email plugin is not loaded (not set up yet, or a save not applied). */
  failed: Schema.NullOr(Schema.Array(FailedMail)),
  /** The person this page speaks for, whose address the form edits. */
  me: Schema.String,
  /** Whether this person owns the installation, the one who sets the relay; everyone else edits their own address only. */
  owner: Schema.Boolean,
  /** The relay refuses the server settings (`inbox.email.status`): nobody's mail goes until they change, or `retryAt`. */
  relay: Schema.NullOr(Schema.Struct({ reason: Schema.String, retryAt: Schema.Number })),
})
export type EmailSnapshot = typeof EmailSnapshot.Type

const blank: EmailForm = { host: '', port: '', security: 'starttls', username: '', password: '', from: '', mode: 'each', digestMinutes: '', address: '' }

/** A plain address, the shape `inbox.email.setAddress` takes, checked here so the problem reads beside the field. */
const addressPattern = /^[^\s<>@,;"]+@[^\s<>@,;"]+$/u
const addressProblem = 'A plain address, e.g. you@example.com.'

const aliasOf = (reference: string | undefined) => (reference !== undefined && reference.startsWith('secret:') ? reference.slice('secret:'.length) : '')

/** Where the Send test mail went, or what the relay said about it. */
const testOutcome = (sent: EmailTestResult): string => {
  const said = sent.reason ?? 'no reason given'
  if (sent.state === 'sent') return `Test mail sent to ${sent.to}.`
  if (sent.failure === 'later') return `The test mail to ${sent.to} was not sent for now: ${said}. Send it again in a moment.`
  if (sent.failure === 'relay') return `The mail server refuses the server settings (the login or the sender): ${said}. Mail waits until they are fixed.`
  return `The relay refused the test mail to ${sent.to} for good: ${said}. Check the address, then send again.`
}

/** Whether the person's Notification rules would mail what the Send test sent, after the outcome. */
const testRule = (sent: EmailTestResult): string => {
  if (sent.routed?.decision === 'deliver') return ' Your Notification rules send this to email.'
  if (sent.routed?.reason === 'quiet-hours') return ' Your quiet hours hold email right now.'
  if (sent.routed?.reason === 'mute') return ' You muted email for it in Notification rules.'
  return ' Email stays off until you turn it on for a kind in Settings › Notification rules.'
}

/**
 * The form's two directions: the stored value as fields, and the fields back as the value `config.set` takes, checked
 * the way the config schema will check it so the person reads the problem beside the field rather than after a round
 * trip. Pure, so the rules are tested without a page.
 */
export class EmailSettingsForm {
  static readonly blank = blank

  static readonly fromStored = (stored: Schema.Json | null, me: string): EmailForm => {
    const value = Option.getOrUndefined(decodeStored(stored))
    if (value === undefined) return blank
    return {
      host: value.smtp.host,
      port: value.smtp.port === undefined ? '' : String(value.smtp.port),
      security: value.smtp.security ?? 'starttls',
      username: value.smtp.username ?? '',
      password: aliasOf(value.smtp.password),
      from: value.from,
      mode: value.mode ?? 'each',
      digestMinutes: value.digestMinutes === undefined ? '' : String(value.digestMinutes),
      address: value.recipients[me] ?? '',
    }
  }

  /** The value to write, or the first problem per field. Another person's address, a federated one too, and the link are kept as stored. */
  static readonly toStored = (input: {
    readonly form: EmailForm
    readonly stored: Schema.Json | null
    readonly me: string
  }): Result.Result<StoredEmail, ReadonlyArray<{ readonly field: FormField; readonly message: string }>> => {
    const { form } = input
    const previous = Option.getOrUndefined(decodeStored(input.stored))
    const issues: Array<{ readonly field: FormField; readonly message: string }> = []
    const host = form.host.trim()
    const from = form.from.trim()
    const address = form.address.trim()
    const port = form.port.trim() === '' ? undefined : Number(form.port.trim())
    const digest = form.digestMinutes.trim() === '' ? undefined : Number(form.digestMinutes.trim())
    if (host === '') issues.push({ field: 'host', message: 'Name the relay, e.g. smtp.fastmail.com, or 127.0.0.1 for one on this machine.' })
    if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65_535))
      issues.push({ field: 'port', message: 'A port is a whole number from 1 to 65535; leave it empty for the usual one.' })
    if (from === '') issues.push({ field: 'from', message: 'Every mail needs a From, e.g. notrecode <bot@example.com>.' })
    if (address !== '' && !addressPattern.test(address)) issues.push({ field: 'address', message: addressProblem })
    if (digest !== undefined && !(Number.isInteger(digest) && digest >= 1 && digest <= 1_440))
      issues.push({ field: 'digestMinutes', message: 'From 1 to 1440 minutes; leave it empty for an hour.' })
    if (issues.length > 0) return Result.fail(issues)
    const others = Record.remove(previous?.recipients ?? {}, input.me)
    const username = form.username.trim()
    return Result.succeed({
      smtp: {
        host,
        ...(port === undefined ? {} : { port }),
        security: form.security,
        ...(username === '' ? {} : { username }),
        ...(form.password === '' ? {} : { password: `secret:${form.password}` }),
      },
      from,
      recipients: address === '' || input.me === '' ? others : { ...others, [input.me]: address },
      mode: form.mode,
      ...(digest === undefined ? {} : { digestMinutes: digest }),
      ...(previous?.link === undefined ? {} : { link: previous.link }),
      // People of other installations write their own rows (`inbox.email.setAddress`); the owner's form keeps them.
      ...(previous?.federatedRecipients === undefined ? {} : { federatedRecipients: previous.federatedRecipients }),
    })
  }

  /** A member's Save: their own address, `null` to stop mail, or the problem beside the field. */
  static readonly ownAddress = (form: EmailForm): Result.Result<string | null, ReadonlyArray<{ readonly field: FormField; readonly message: string }>> => {
    const address = form.address.trim()
    if (address === '') return Result.succeed(null)
    return addressPattern.test(address) ? Result.succeed(address) : Result.fail([{ field: 'address', message: addressProblem }])
  }

  /** How the owner set mail to be sent, as a member reads it beside their address. */
  static readonly sendingText = (form: EmailForm): string =>
    form.mode === 'digest'
      ? `Sending: a digest every ${form.digestMinutes === '' ? '60' : form.digestMinutes} minutes, as the owner set it.`
      : 'Sending: one mail per notification, as the owner set it.'

  /** The Send test answer as one sentence: where it went or what the relay said, and whether a rule would mail. */
  static readonly testNotice = (sent: EmailTestResult): string => testOutcome(sent) + testRule(sent)
}

export const EmailSettingsMessage = UiSchema.TaggedEnum({
  Loaded: { snapshot: EmailSnapshot },
  Edited: { field: FormField, value: Schema.String },
  PickedSecurity: { value: Schema.String },
  PickedMode: { value: Schema.String },
  PickedPassword: { value: Schema.String },
  Saved: { notice: Schema.String },
  ClickedSave: {},
  ClickedTest: {},
  Tested: { notice: Schema.String, refused: Schema.Boolean },
  Failed: { error: Schema.String },
  ReadFailed: { error: Schema.String },
  /** Retry, after a first read that failed. */
  Retried: {},
})

/** The secret store's aliases, decoded from `secrets.list` (a runtime built-in, reached by id). */
const AliasesAnswer = Schema.decodeUnknownEffect(Schema.Struct({ secrets: Schema.Array(Schema.Struct({ alias: Schema.String })) }))
/** `members.me`, by id: the members plugin decides who owns the installation; without it there is one person, the owner. */
const MeAnswer = Schema.decodeUnknownEffect(Schema.Struct({ installationOwner: Schema.Boolean }))
const SettingAnswer = Schema.decodeUnknownEffect(Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) }))
/**
 * The email plugin's own answers, reached by id: before email is set up `email` is not loaded, and the page hides a
 * section whose island's typed call is refused as not served (`reportingNotExposed`), which would hide the one form that
 * sets email up. A by-id call is never read that way.
 */
const StatusAnswer = Schema.decodeUnknownEffect(emailStatus.output)
const TestAnswer = Schema.decodeUnknownEffect(EmailTestResult)

/** Reads the stored value, the aliases and the person's failed mail; a part that cannot be read leaves its blank. */
export class LoadEmail extends Command.Service<LoadEmail>()('email-settings/Load', { args: {}, success: EmailSettingsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const [setting, aliases, status, owner] = yield* Effect.all(
            [
              Effect.flatMap(client.invokeById('config.get', { key: emailSettingKey }), SettingAnswer),
              client.invokeById('secrets.list', {}).pipe(
                Effect.flatMap(AliasesAnswer),
                Effect.map(answer => answer.secrets.map(secret => secret.alias)),
                // Without the list the select offers none: a password reference is then set in config, as before.
                Effect.orElseSucceed(() => []),
              ),
              client.invokeById(emailStatus.id, {}).pipe(Effect.flatMap(StatusAnswer), Effect.option),
              client.invokeById('members.me', {}).pipe(
                Effect.flatMap(MeAnswer),
                Effect.map(me => me.installationOwner),
                // No members plugin (a solo install) or no answer: the owner's own page, as before multiplayer.
                Effect.orElseSucceed(() => true),
              ),
            ],
            { concurrency: 'unbounded' },
          )
          const stored = setting.settings[0]?.value ?? null

          return EmailSettingsMessage.Loaded({
            snapshot: {
              stored,
              aliases: [...new Set(aliases)].sort(),
              failed: Option.isNone(status) ? null : status.value.failed.map(mail => ({ title: mail.title, reason: mail.reason, at: mail.at })),
              me: Option.getOrElse(viewer.participant, () => ''),
              owner,
              relay: Option.isNone(status) || status.value.relay === null ? null : { reason: status.value.relay.reason, retryAt: status.value.relay.retryAt },
            },
          })
        }).pipe(Effect.catch(error => Effect.succeed(EmailSettingsMessage.ReadFailed({ error: describeError(error) }))))
    }),
  )
}

/** Writes the whole `inbox.email` value; the runtime applies it in a new generation, which loads or reloads `email`. */
export class SaveEmail extends Command.Service<SaveEmail>()('email-settings/Save', { args: { value: Schema.Json }, success: EmailSettingsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ value }: { readonly value: Schema.Json }) =>
        client.invokeById('config.set', { key: emailSettingKey, value }).pipe(
          Effect.as(EmailSettingsMessage.Saved({ notice: 'Saved. Mail goes through this relay from now on; send a test to check it.' })),
          Effect.catch(error => Effect.succeed(EmailSettingsMessage.Failed({ error: `The email settings were not saved: ${describeError(error)}` }))),
        )
    }),
  )
}

/** `inbox.email.setAddress`: a member's own row of `recipients`, the one part of `inbox.email` they write. */
export class SaveAddress extends Command.Service<SaveAddress>()('email-settings/SaveAddress', {
  args: { address: Schema.NullOr(Schema.String) },
  success: EmailSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ address }: { readonly address: string | null }) =>
        client.invokeById(emailSetAddress.id, { address }).pipe(
          Effect.as(
            EmailSettingsMessage.Saved({
              notice: address === null ? 'Your address is removed: you get no mail.' : `Saved. Mail you turn email on for goes to ${address}.`,
            }),
          ),
          Effect.catch(error => Effect.succeed(EmailSettingsMessage.Failed({ error: `Your address was not saved: ${describeError(error)}` }))),
        )
    }),
  )
}

/** `inbox.email.test`: one mail to the person, through the router question and the relay a notification uses. */
export class TestEmail extends Command.Service<TestEmail>()('email-settings/Test', { args: {}, success: EmailSettingsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById(emailTest.id, {}).pipe(
          Effect.flatMap(TestAnswer),
          Effect.map(sent => EmailSettingsMessage.Tested({ notice: EmailSettingsForm.testNotice(sent), refused: sent.state === 'failed' })),
          Effect.catch(error => Effect.succeed(EmailSettingsMessage.Failed({ error: `The test mail was not sent: ${describeError(error)}` }))),
        )
    }),
  )
}

const Issue = Schema.Struct({ field: FormField, message: Schema.String })

const Model = Schema.Struct({
  loaded: Schema.Boolean,
  stored: Schema.NullOr(Schema.Json),
  form: EmailForm,
  aliases: Schema.Array(Schema.String),
  failed: Schema.NullOr(Schema.Array(FailedMail)),
  me: Schema.String,
  owner: Schema.Boolean,
  relay: Schema.NullOr(Schema.Struct({ reason: Schema.String, retryAt: Schema.Number })),
  issues: Schema.Array(Issue),
  busy: Schema.Boolean,
  notice: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
})
export type EmailSettingsModel = typeof Model.Type

const started: EmailSettingsModel = {
  loaded: false,
  stored: null,
  form: blank,
  aliases: [],
  failed: null,
  me: '',
  owner: true,
  relay: null,
  issues: [],
  busy: false,
  notice: null,
  error: null,
}

const styles = {
  grid: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: 2,
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, fontSize: 'xs', color: 'fg-muted' }),
  input: css.class({
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
    '&[aria-invalid="true"]': { borderColor: 'danger' },
    phone: { minHeight: 'tap', fontSize: 'md' },
    touch: { minHeight: 'tap' },
  }),
  issue: css.class({ margin: 0, color: 'danger-ink', fontSize: 'xs' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }),
  heading: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  failed: css.class({ margin: 0, paddingLeft: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 1 }),
  failedRow: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
  reason: css.class({ color: 'danger-ink', fontSize: 'xs', fontFamily: 'mono' }),
  /**
   * The phone's New button floats 64 px over the bottom of the page (56 px and its margin, `phone-nav.ts`), so the
   * last line here, a refused mail's reason, sat under it with no way to scroll it out: the panel ends with that much
   * room and some air, as a list under Gmail's compose button does.
   */
  panel: css.class({ phone: { $raw: { paddingBottom: '88px' } } }),
  /** A member's form: their address alone, as wide as one column of the owner's grid. */
  own: css.class({ display: 'flex', flexDirection: 'column', gap: 1, maxWidth: '420px' }),
}

const issueOf = (model: EmailSettingsModel, field: FormField) => model.issues.find(issue => issue.field === field)?.message

const fieldPlaceholders = {
  host: 'smtp.example.com',
  port: 'usual for the security',
  username: 'no username',
  from: 'notrecode <bot@example.com>',
  digestMinutes: '60',
  address: 'you@example.com',
} satisfies Record.ReadonlyRecord<FormField, string>

const securityOptions = [
  { value: 'starttls', label: 'STARTTLS (port 587)' },
  { value: 'tls', label: 'TLS (port 465)' },
  { value: 'none', label: 'None: a relay on this machine (port 25)' },
]

const modeOptions = [
  { value: 'each', label: 'One mail per notification' },
  { value: 'digest', label: 'A digest' },
]

const Definition = Html.component({ name: 'EmailSettings', model: Model, message: EmailSettingsMessage, events: IslandEvents })

const textField = Definition.fragment(
  (h, model: EmailSettingsModel, options: { readonly field: FormField; readonly label: string; readonly value: string; readonly numeric?: boolean }) => {
    const issue = issueOf(model, options.field)
    return h.label.class(styles.field).children(
      options.label,
      h.input
        .attr('id', `email-${options.field}`)
        .attr('type', options.field === 'address' ? 'email' : 'text')
        .attr('inputmode', options.numeric === true ? 'numeric' : undefined)
        .attr('autocomplete', 'off')
        .attr('spellcheck', 'false')
        .attr('placeholder', fieldPlaceholders[options.field])
        .attr('aria-invalid', String(issue !== undefined))
        .attr('disabled', model.busy ? '' : undefined)
        .class(styles.input)
        .value(options.value)
        .on('input', ({ value }) => EmailSettingsMessage.Edited({ field: options.field, value })),
      issue !== undefined && h.p.attr('data-email-issue', options.field).class(styles.issue).children(issue),
    )
  },
)

/** The status line over the form: still reading, or whether mail goes out, in the words of the person reading it. */
const statusText = (model: EmailSettingsModel, configured: boolean): string => {
  if (!model.loaded) return model.error === null ? 'Reading the email settings…' : ''
  if (!model.owner) {
    return configured
      ? 'The owner runs the mail relay. Add your address to get by mail what you turn email on for in Notification rules.'
      : 'Email is not set up here yet: the owner names a mail relay in Settings › Notifications › Email.'
  }
  return configured
    ? 'Notifications you turn email on for in Notification rules are mailed through this relay.'
    : 'Email is off: name a relay and save to mail notifications you turn email on for.'
}

/** When a failed mail was refused, as the person's own clock reads it. */
const whenOf = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export const EmailSettingsNoDeps = Definition.make({
  init: $ => $.set(started).run(LoadEmail.make()),
  update: {
    Loaded: ($, { snapshot }) =>
      $.evolve({
        loaded: true,
        stored: snapshot.stored,
        form: EmailSettingsForm.fromStored(snapshot.stored, snapshot.me),
        aliases: snapshot.aliases,
        failed: snapshot.failed,
        me: snapshot.me,
        owner: snapshot.owner,
        relay: snapshot.relay,
        busy: false,
        issues: [],
      }),
    Edited: ($, { field, value }) =>
      $.evolve({ form: { ...$.model.form, [field]: value }, issues: $.model.issues.filter(issue => issue.field !== field), notice: null }),
    PickedSecurity: ($, { value }) => $.evolve({ form: { ...$.model.form, security: value === 'tls' ? 'tls' : value === 'none' ? 'none' : 'starttls' } }),
    PickedMode: ($, { value }) => $.evolve({ form: { ...$.model.form, mode: value === 'digest' ? 'digest' : 'each' } }),
    PickedPassword: ($, { value }) => $.evolve({ form: { ...$.model.form, password: value } }),
    ClickedSave: $ => {
      if (!$.model.owner) {
        const address = EmailSettingsForm.ownAddress($.model.form)
        if (Result.isFailure(address)) return $.evolve({ issues: address.failure, notice: null, error: null })
        return $.evolve({ busy: true, issues: [], notice: null, error: null }).run(SaveAddress.make({ address: address.success }))
      }
      const value = EmailSettingsForm.toStored({ form: $.model.form, stored: $.model.stored, me: $.model.me })
      if (Result.isFailure(value)) return $.evolve({ issues: value.failure, notice: null, error: null })
      return $.evolve({ busy: true, issues: [], notice: null, error: null }).run(SaveEmail.make({ value: value.success }))
    },
    Saved: ($, { notice }) => $.evolve({ busy: false, notice, error: null }).run(LoadEmail.make()),
    ClickedTest: $ => $.evolve({ busy: true, notice: null, error: null }).run(TestEmail.make()),
    Tested: ($, { notice, refused }) => {
      const next = refused ? $.evolve({ busy: false, notice: null, error: notice }) : $.evolve({ busy: false, notice, error: null })
      return next.run(LoadEmail.make())
    },
    Failed: ($, { error }) => $.evolve({ busy: false, error }),
    // Before a first answer the view says what could not be read, and this is only why.
    ReadFailed: ($, { error }) => $.evolve({ busy: false, error: $.model.loaded ? `The email settings could not be read: ${error}` : error }),
    Retried: $ => $.evolve({ error: null }).run(LoadEmail.make()),
  },
  view: (h, model) => {
    const form = model.form
    const passwordOptions = [
      { value: '', label: 'No password' },
      ...model.aliases.map(alias => ({ value: alias, label: `secret:${alias}` })),
      ...(form.password === '' || model.aliases.includes(form.password) ? [] : [{ value: form.password, label: `secret:${form.password} (not in the store)` }]),
    ]
    const configured = model.stored !== null
    const addressField = textField(h, model, { field: 'address', label: model.me === '' ? 'Your address' : `Your address (${model.me})`, value: form.address })
    // The relay is the owner's: anyone else edits their own address and reads how mail is sent, never a field whose
    // Save `config.set` would refuse them.
    const fields = model.owner
      ? [
          textField(h, model, { field: 'host', label: 'SMTP server', value: form.host }),
          textField(h, model, { field: 'port', label: 'Port', value: form.port, numeric: true }),
          h.div.class(styles.field).children(
            'Security',
            SelectField(h, {
              key: 'email-security',
              props: { id: 'email-security', label: 'Security', value: form.security, options: securityOptions, wide: true, disabled: model.busy },
              onEmit: ({ value }) => EmailSettingsMessage.PickedSecurity({ value }),
            }),
          ),
          textField(h, model, { field: 'from', label: 'From', value: form.from }),
          textField(h, model, { field: 'username', label: 'Username', value: form.username }),
          h.div.class(styles.field).children(
            'Password (from the secret store)',
            SelectField(h, {
              key: 'email-password',
              props: { id: 'email-password', label: 'Password secret', value: form.password, options: passwordOptions, wide: true, disabled: model.busy },
              onEmit: ({ value }) => EmailSettingsMessage.PickedPassword({ value }),
            }),
          ),
          h.div.class(styles.field).children(
            'Send',
            SelectField(h, {
              key: 'email-mode',
              props: { id: 'email-mode', label: 'Send', value: form.mode, options: modeOptions, wide: true, disabled: model.busy },
              onEmit: ({ value }) => EmailSettingsMessage.PickedMode({ value }),
            }),
          ),
          form.mode === 'digest'
            ? textField(h, model, { field: 'digestMinutes', label: 'Digest every (minutes)', value: form.digestMinutes, numeric: true })
            : null,
          addressField,
        ]
      : [addressField, h.p.attr('id', 'email-mode-text').class(settingsNote).children(EmailSettingsForm.sendingText(form))]
    // Before the owner sets email up there is nothing a member can save: their address row needs a relay to belong to.
    const editable = model.owner || configured
    return h.div
      .attr('data-email-settings', model.loaded ? (configured ? 'configured' : 'off') : 'loading')
      .attr('data-email-view', model.owner ? 'owner' : 'member')
      .class(classes(settingsPanel, phoneTargets, styles.panel))
      .children(
        h.p.attr('id', 'email-status').attr('role', 'status').class(settingsNote).children(statusText(model, configured)),
        model.relay !== null &&
          h.p
            .attr('id', 'email-relay')
            .attr('role', 'alert')
            .class(inlineError)
            .children(
              // A member's status carries the server's generic words for them, not the relay's answer (the login and
              // the sender are the owner's): the page says it in its own words once rather than quoting them twice.
              model.owner
                ? `The mail server refuses the server settings: ${model.relay.reason}. Mail waits; it is tried again at ${whenOf(model.relay.retryAt)}.`
                : `The mail server refuses the server settings, and only the owner can fix them. Mail waits; it is tried again at ${whenOf(model.relay.retryAt)}.`,
            ),
        editable &&
          h.form
            .attr('id', 'email-form')
            .attr('aria-label', model.owner ? 'Email relay' : 'Your email address')
            .on('submit', EmailSettingsMessage.ClickedSave())
            .children(h.div.class(model.owner ? styles.grid : styles.own).children(...fields)),
        editable &&
          h.div.class(styles.actions).children(
            h.button
              .attr('type', 'submit')
              .attr('form', 'email-form')
              .attr('id', 'email-save')
              .attr('disabled', model.busy || !model.loaded ? '' : undefined)
              .class(buttonClasses.primarySm)
              .children('Save'),
            h.button
              .attr('type', 'button')
              .attr('id', 'email-test')
              .attr('disabled', model.busy || model.failed === null ? '' : undefined)
              .attr(
                'data-tip',
                model.failed === null
                  ? model.owner
                    ? 'Save the relay first: the test mails through the saved one.'
                    : 'Save your address first: the test mails it.'
                  : 'Mail yourself one test through this relay.',
              )
              .class(buttonClasses.secondarySm)
              .on('click', EmailSettingsMessage.ClickedTest())
              .children(model.busy ? 'Working…' : 'Send test'),
          ),
        model.error !== null &&
          (model.loaded
            ? h.p.attr('id', 'email-error').attr('role', 'alert').class(inlineError).children(model.error)
            : h.div.attr('id', 'email-error').children(
                PanelParts.failedRead(h, {
                  title: 'Couldn’t read the email settings. Nothing was changed.',
                  reason: model.error,
                  retry: EmailSettingsMessage.Retried(),
                }),
              )),
        model.notice !== null && h.p.attr('id', 'email-notice').class(settingsNote).children(model.notice),
        model.failed !== null &&
          model.failed.length > 0 &&
          h.section.attr('aria-labelledby', 'email-failed-title').children(
            h.h3.attr('id', 'email-failed-title').class(styles.heading).children('Mail that may not have arrived'),
            h.p.class(settingsNote).children('None of these is sent again: the relay refused it for good, or never confirmed it.'),
            h.ul
              .attr('id', 'email-failed')
              .class(styles.failed)
              .children(
                ...model.failed.map((mail, index) =>
                  h.li
                    .attr('data-email-failed', String(index))
                    .class(styles.failedRow)
                    .children(
                      h.span.children(`${mail.title} · ${whenOf(mail.at)}`),
                      h.span.attr('data-email-reason', String(index)).class(styles.reason).children(mail.reason),
                    ),
                ),
              ),
          ),
      )
  },
})

export const EmailSettingsEvents = IslandEvents

/** The section on Effect UI: its reads and writes go through the page's own connection. */
export const EmailSettings = EmailSettingsNoDeps.pipe(Component.provide([LoadEmail.layer, SaveEmail.layer, SaveAddress.layer, TestEmail.layer]))

export default { component: EmailSettings, events: EmailSettingsEvents } satisfies IslandModule
