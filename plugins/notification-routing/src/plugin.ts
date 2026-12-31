import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { reportHealth } from '@notrecode/health/contracts'
import { migrate, type Migration } from '@notrecode/storage'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import {
  inAppChannel,
  type NotificationSeverity,
  notifyRoute,
  type RouteChannelDecision,
  type RouteOutcome,
  type UrgencyAdvice,
} from '@notrecode/runtime-contracts/notifications'
import { Cause, Clock, Effect, Option, Ref, Result, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  NotificationSelectors,
  type NotificationAudienceUnsupported,
  type NotificationKindInfo,
  type NotificationRecipient,
  NotificationSettingDenied,
  NotificationSettingInvalid,
  notificationsMute,
  notificationsPreferences,
  notificationsSendTest,
  notificationsSetPreference,
  notificationsSetQuietHours,
  notificationsUnmute,
  type PreferencesView,
  type QuietHours,
  RoutingStorageFailure,
  type RouteRequest,
  type SentTest,
} from './contracts.ts'
import { makePreferencesStore, migrations, type Principal, PreferenceRules, type RuleRecord } from './preferences-store.ts'
import { notificationRulesSection } from './ui-metadata.ts'
import { QuietHoursWindow } from './quiet-hours.ts'

export interface NotificationRoutingOptions {
  /** The channels this installation can dispatch to. Default `['in-app']`: the record a person reads, nothing external. */
  readonly channels?: ReadonlyArray<string> | undefined
  /** The severities that interrupt a quiet window unless the person's own preference says otherwise. Default `['blocking']`. */
  readonly breakthrough?: ReadonlyArray<NotificationSeverity> | undefined
  /**
   * `off` (default) decides quiet hours by severity alone. `decide` asks a judge — the `decide.ask` seam, by operation
   * id — whether a notification held back by quiet hours is urgent, records the answer on the route decision and orders
   * the in-app row first. The judge's advice is an opinion: it may break a window only where the person set
   * `quietHours.breakthroughByAdvice`, never a mute or a channel preference. It spends one judge call per kind and
   * subject per window, so it stays off until a measurement shows it pays.
   */
  readonly urgencyAdvice?: 'off' | 'decide' | undefined
  /**
   * Trusted resolvers for the Owner, Team and Thread audiences (composed from the members and team plugins). Absent,
   * those audiences answer `Unsupported`: an audience is a selector, never a broadcast.
   */
  readonly resolveAudience?:
    | ((input: {
        readonly request: RouteRequest
        readonly invocation: Invocation
      }) => Effect.Effect<ReadonlyArray<NotificationRecipient>, NotificationAudienceUnsupported, Kernel>)
    | undefined
  /** How many recipients one event may fan out to. Default 200. */
  readonly maxRecipients?: number | undefined
  /** The kinds this installation's producers declared, in the order a settings surface lists them. Default none. */
  readonly kinds?: ReadonlyArray<NotificationKindInfo> | undefined
  /**
   * Channels that stay off until the person turns them on for a kind. Default `['email']`: a mailbox is outside the
   * installation, so nothing reaches it that the person did not route there.
   */
  readonly optInChannels?: ReadonlyArray<string> | undefined
}

const defaultChannels: ReadonlyArray<string> = [inAppChannel]
const defaultBreakthrough: ReadonlyArray<NotificationSeverity> = ['blocking']
const defaultMaxRecipients = 200

/** The judge seam, reached by id: this plugin depends on no decide package, only on the operation being loaded. */
const decideAsk = 'decide.ask'

const urgencyQuestion = 'Is this notification urgent enough to interrupt the person during their quiet hours?'

const urgencyCriteria =
  'Urgent means the person has to act before their quiet hours end: something they own is failing now, a blocking decision waits on them, or their silence stops somebody else. A status update, a routine completion, a progress report, or a repeat of an event already routed is not urgent.'

/** How long one advice holds for one kind and subject: a burst of the same event asks the judge once. */
const adviceCacheMillis = 5 * 60_000

/** Only a readable verdict, reason and author count: an answer in any other shape is an abstention, never an urgent. */
const JudgeAnswer = Schema.Struct({ verdict: Schema.Literals(['pass', 'fail']), reason: Schema.String, decidedBy: Schema.String })
const decodeJudgeAnswer = Schema.decodeUnknownOption(JudgeAnswer)
const decodeDeviceRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ device: Schema.String })))

/** The channels a device row narrows: a push reaches one subscription, while desktop and email belong to the account. */
const deviceChannels: ReadonlySet<string> = new Set(['push'])

/** The email plugin's test mail, reached by id like `push.list`: present only while `inbox.email` is configured. */
const emailTestOperation = 'inbox.email.test'
const decodeMailAnswer = Schema.decodeUnknownOption(Schema.Struct({ to: Schema.String, state: Schema.String, reason: Schema.NullOr(Schema.String) }))

/**
 * What a refused test mail says to the person: the email plugin's own hint (no address yet: where to add one) when its
 * typed error carries one, else the first line of the cause. A raw `Cause.pretty` line reads as a stack frame tag.
 */
const refusalText = (cause: Cause.Cause<unknown>): string => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause))
  const said =
    typeof error === 'object' && error !== null && 'hint' in error && typeof error.hint === 'string'
      ? error.hint
      : error instanceof Error
        ? error.message
        : Cause.pretty(cause).split('\n')[0]
  return (said === undefined || said === '' ? 'the test mail was refused' : said).slice(0, 300)
}

/**
 * `notre notifications send-test`: gated on the mail's state, never its address, so a mail that could not go because the
 * person has no address yet still prints as failed with the hint that says where to add one.
 */
export const sendTestRender: RenderSpec = {
  _tag: 'Text',
  lines: [
    'test notice sent for {kind}',
    '{title}',
    'channels {channels|join:,|default:in-app only: every channel is off for that row}',
    { each: 'held', lines: ['held {channel}: {reason}'] },
    { when: '{mail.state|default:}', lines: ['mail to {mail.to|default:you (no address)}: {mail.state}[[: {mail.reason}]]'] },
  ],
}

/** The web-push plugin's subscription list, reached by id so routing imports no inbox package. */
const pushListOperation = 'push.list'
const PushDevices = Schema.Struct({ subscriptions: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.NullOr(Schema.String) })) })
const decodePushDevices = Schema.decodeUnknownOption(PushDevices)

/**
 * The advice permission is a column on the window row it narrows, so re-saving quiet hours keeps the person's answer
 * about advice instead of dropping it with the times.
 */
const advicePermissionMigration: Migration = {
  id: '002-notification-routing-advice',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(sql`ALTER TABLE notification_routing_quiet_hours ADD COLUMN breakthrough_by_advice INTEGER`),
  ),
}

const principalOf = (recipient: NotificationRecipient): Principal => ({ participant: recipient.id, installation: recipient.installation })

const denied = (message: string, hint: string): RouteOutcome => ({ _tag: 'Denied', message, hint })

const invalid = (field: string, message: string, hint: string) => new NotificationSettingInvalid({ field, message, hint })

/**
 * The routing and policy adapter: it resolves an event's audience to concrete recipients and answers, per recipient and
 * channel, whether that channel may deliver now. It owns the person's settings too — preferences, mutes, a device that
 * cannot use a channel, quiet hours — read through `effect/sql`, so the same plugin runs on SQLite, D1 and a Durable
 * Object.
 *
 * It implements no channel and imports no inbox: a dispatcher asks, then delivers through its own seam. Routing is
 * in-process only — a transport caller may not enumerate recipients — and every setting belongs to the calling person,
 * scoped to `(participant, installation)`, with no parameter that could name somebody else.
 */
export const notificationRoutingPlugin = (options: NotificationRoutingOptions = {}) =>
  definePlugin({
    id: 'notification-routing',
    version: '0.1.0',
    operations: [
      notifyRoute,
      notificationsPreferences,
      notificationsSetPreference,
      notificationsSetQuietHours,
      notificationsMute,
      notificationsUnmute,
      notificationsSendTest,
    ],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'notification-routing', migrations: [...migrations, advicePermissionMigration] })
      const store = makePreferencesStore({ sql })
      const channels = options.channels ?? defaultChannels
      const knownChannels = new Set(channels)
      const breakthrough = options.breakthrough ?? defaultBreakthrough
      const maxRecipients = options.maxRecipients ?? defaultMaxRecipients
      const urgencyAdvice = options.urgencyAdvice ?? 'off'
      const kinds = options.kinds ?? []
      const optIn = new Set(options.optInChannels ?? ['email'])
      /** Every kind no narrower rule names first, then each declared kind: the rows a settings surface draws. */
      const listedKinds = ['*', ...kinds.map(kind => kind.id)]
      const adviceCache = yield* Ref.make(new Map<string, { readonly advice: UrgencyAdvice; readonly at: number }>())

      const callerPrincipal = (invocation: Invocation): Principal => ({
        participant: invocation.participant.id,
        installation: invocation.participant.installation ?? null,
      })

      /** A storage failure with the recovery path a person can act on, never a bare driver message. */
      const storageFailure =
        (what: string) =>
        (error: unknown): RoutingStorageFailure =>
          new RoutingStorageFailure({
            message: `${what}: ${error instanceof Error ? error.message.slice(0, 400) : String(error)}`,
            hint: 'Check that the SQLite database under NOTRECODE_HOME is writable, then retry; the notification itself is unaffected.',
          })

      /** The devices whose stored window lets the judge's advice break through; the account row reads as `''`. */
      const adviceDevices = (principal: Principal) =>
        sql`SELECT device FROM notification_routing_quiet_hours
          WHERE participant = ${principal.participant} AND installation = ${principal.installation ?? ''} AND breakthrough_by_advice = 1`.pipe(
          Effect.flatMap(rows => decodeDeviceRows(rows)),
          Effect.map(rows => new Set(rows.map(row => row.device))),
          Effect.mapError(storageFailure('quiet hours could not be read')),
          Effect.withSpan('notification routing read advice permission'),
        )

      /**
       * The calling person's push devices, as `push.list` answers for them. Without web push loaded (or when it cannot
       * answer) the list is empty and the settings read as the account alone, as before devices existed.
       */
      const pushDevices: Effect.Effect<ReadonlyArray<{ readonly id: string; readonly label: string | null }>, never, Kernel> = Effect.gen(function* () {
        const kernel = yield* Kernel
        if (Option.isNone(yield* Effect.option(kernel.operation(pushListOperation)))) return []
        const listed = yield* kernel.invokeEncoded(pushListOperation, {}).pipe(Effect.option)
        if (Option.isNone(listed)) return []

        return Option.match(decodePushDevices(listed.value), { onNone: () => [], onSome: decoded => decoded.subscriptions })
      })

      /**
       * One kind's answer on one channel for one device: the account answer first, and only when it lets the channel
       * through does the device's own rule narrow it. That is the order a routed push is asked in, so the grid shows
       * what a device actually gets.
       */
      const deviceDecision = (input: {
        readonly rules: ReadonlyArray<RuleRecord>
        readonly kind: string
        readonly channel: string
        readonly device: string
      }) => {
        const account = PreferenceRules.decide({
          rules: input.rules,
          kind: input.kind,
          subject: undefined,
          channel: input.channel,
          device: undefined,
          optIn: optIn.has(input.channel),
        })
        if (account.decision !== 'enabled') return account
        return PreferenceRules.decide({
          rules: input.rules,
          kind: input.kind,
          subject: undefined,
          channel: input.channel,
          device: input.device,
          optIn: optIn.has(input.channel),
        })
      }

      /** Everything the calling person's settings read back, and nothing of anybody else's. */
      const viewFor = (principal: Principal): Effect.Effect<PreferencesView, RoutingStorageFailure, Kernel> =>
        Effect.gen(function* () {
          const rules = yield* store.rules(principal)
          const windows = yield* store.quietWindows(principal)
          const allowed = yield* adviceDevices(principal)
          const subscribed = yield* pushDevices
          // A device a row still names after its subscription went away stays listed, so its rows can be cleared.
          const named = [...rules.map(rule => rule.device), ...windows.map(window => window.device)].filter(
            (device): device is string => device !== null && !subscribed.some(entry => entry.id === device),
          )
          const devices = [...subscribed.map(entry => ({ id: entry.id, label: entry.label })), ...[...new Set(named)].map(id => ({ id, label: null }))]
          const narrowed = channels.filter(channel => deviceChannels.has(channel))
          const deviceEffective = devices.flatMap(device =>
            listedKinds.flatMap(kind =>
              narrowed.map(channel => ({ device: device.id, kind, channel, ...deviceDecision({ rules, kind, channel, device: device.id }) })),
            ),
          )

          const effective = listedKinds.flatMap(kind =>
            channels.map(channel => ({
              kind,
              channel,
              ...PreferenceRules.decide({ rules, kind, subject: undefined, channel, device: undefined, optIn: optIn.has(channel) }),
            })),
          )
          return {
            channels: [...channels],
            kinds: kinds.map(kind => ({ id: kind.id, title: kind.title, severity: kind.severity })),
            effective,
            urgencyAdvice,
            rules: rules.map(rule => ({ ...rule })),
            quietWindows: windows.map(window => ({
              // The flag lives beside the window, so the settings read as the person saved them.
              quiet: allowed.has(window.device ?? '') ? { ...window.quiet, breakthroughByAdvice: true } : window.quiet,
              device: window.device,
              updatedAt: window.updatedAt,
            })),
            devices,
            deviceEffective,
          }
        })

      /**
       * The device row a setting may write. A local caller may write the account row and any of its own device rows; a
       * transport caller (a paired device, an MCP session, another person's browser) may only narrow its own device: its
       * installation, or one of the push subscriptions it made itself (`push.list` answers only the caller's own).
       *
       * One exception, `optInChannel`: a rule for a channel nobody gets until they ask (email) may land on the account row
       * too. A remote member has no machine of their own here, so the account row is the only place their "mail me" can
       * live (M51), and it is keyed by the caller's own principal: it never reaches another person's rows, and turning it
       * on only sends to the address that member set for themselves.
       */
      const writableDevice = (
        invocation: Invocation,
        device: string | undefined,
        optInChannel = false,
      ): Effect.Effect<string | null, NotificationSettingDenied, Kernel> =>
        Effect.gen(function* () {
          const grant = yield* CallerGrant
          if (grant === undefined) return device ?? null
          if (device === undefined && optInChannel) return null
          if (device !== undefined && device === invocation.participant.installation) return device
          if (device !== undefined && (yield* pushDevices).some(entry => entry.id === device)) return device
          return yield* Effect.fail(
            new NotificationSettingDenied({
              message: 'a paired device can only write a setting scoped to its own device',
              hint: `Pass device: "${invocation.participant.installation ?? '<this device>'}" for this device's own row, or change the account setting from the machine that owns it.`,
            }),
          )
        })

      /** Who one event reaches: an explicit participant or the caller resolves here; every other audience needs a resolver. */
      const audienceOf = (request: RouteRequest, invocation: Invocation): Effect.Effect<ReadonlyArray<NotificationRecipient>, RouteOutcome, Kernel> =>
        Effect.gen(function* () {
          if (request.audience._tag === 'Participant')
            return [{ id: request.audience.participant, kind: 'human', installation: invocation.participant.installation ?? null }]
          if (request.audience._tag === 'Caller') {
            const caller = invocation.participant
            return [{ id: caller.id, kind: caller.kind, installation: caller.installation ?? null }]
          }
          const resolver = options.resolveAudience
          if (resolver === undefined)
            return yield* Effect.fail<RouteOutcome>({
              _tag: 'Unsupported',
              audience: request.audience._tag,
              message: `no ${request.audience._tag} resolver is configured, so this event reaches nobody here`,
              hint: 'Compose the members (or team) notification audience resolver into the routing plugin; an audience is a selector, never a broadcast.',
            })
          return yield* resolver({ request, invocation }).pipe(
            Effect.mapError(error => ({ _tag: 'Unsupported', audience: error.audience, message: error.message, hint: error.hint }) satisfies RouteOutcome),
          )
        })

      /** The recipients, in a stable order, or the typed reason the event reaches nobody. */
      const recipientsFor = (request: RouteRequest, invocation: Invocation) =>
        Effect.result(
          Effect.gen(function* () {
            const resolved = yield* audienceOf(request, invocation)
            const unique = new Map(resolved.map(recipient => [`${recipient.id}\u0000${recipient.installation ?? ''}`, recipient]))
            const ordered = [...unique.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, recipient]) => recipient)
            if (ordered.length > maxRecipients)
              return yield* Effect.fail<RouteOutcome>(
                denied(
                  `this event resolves to ${ordered.length} recipients, over the ${maxRecipients} this installation routes`,
                  'Narrow the audience: address one participant or one thread, or raise maxRecipients with the fan-out measured.',
                ),
              )

            return ordered
          }),
        )

      /**
       * What the judge says about one notification, asked at most once per kind and subject inside a window. A missing
       * implementation, an abstain, a refusal (timeout, budget, an unreadable answer) answers `undefined`, and the
       * quiet-hours rule stands exactly as it would without any advice.
       */
      const adviceFor = (input: RouteRequest, window: QuietHours, now: number) =>
        Effect.gen(function* () {
          const key = `${input.kind}\u0000${input.subject.kind}\u0000${input.subject.id}`
          const cached = (yield* Ref.get(adviceCache)).get(key)
          if (cached !== undefined && now - cached.at < adviceCacheMillis) return cached.advice
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation(decideAsk)))) return undefined
          const answer = yield* kernel
            .invokeEncoded(decideAsk, {
              caller: 'notification-routing/urgency',
              question: urgencyQuestion,
              criteria: urgencyCriteria,
              evidence: [
                `kind: ${input.kind}`,
                `severity: ${input.severity}`,
                `subject: ${input.subject.kind} ${input.subject.id}`,
                `quiet hours: ${window.zone} ${window.start}-${window.end} (${window.days.join(', ')})`,
              ]
                .join('; ')
                .slice(0, 1_000),
            })
            .pipe(
              Effect.timeoutOption('10 seconds'),
              Effect.catchCause(cause => Effect.logDebug('notification routing: the urgency advice abstained', cause).pipe(Effect.as(Option.none<unknown>()))),
            )
          if (Option.isNone(answer)) return undefined
          const decoded = decodeJudgeAnswer(answer.value)
          if (Option.isNone(decoded)) return undefined
          const advice: UrgencyAdvice = {
            urgency: decoded.value.verdict === 'pass' ? 'urgent' : 'routine',
            reason: decoded.value.reason.slice(0, 4_000),
            decidedBy: decoded.value.decidedBy,
          }
          yield* Ref.update(adviceCache, entries => new Map(entries).set(key, { advice, at: now }))

          return advice
        }).pipe(Effect.withSpan('notification routing urgency advice', { attributes: { kind: input.kind } }))

      const route = (input: RouteRequest): Effect.Effect<RouteOutcome, RoutingStorageFailure, Kernel> =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          // A transport caller (a paired device, an MCP session) must not enumerate recipients or read their decisions.
          if ((yield* CallerGrant) !== undefined)
            return denied(
              'a transport caller cannot route a notification',
              'Raise the event through its producer (NotificationKinds.publish), or let the delivery coordinator route it in-process.',
            )
          const resolved = yield* recipientsFor(input, invocation)
          if (Result.isFailure(resolved)) return resolved.failure
          const now = yield* Clock.currentTimeMillis
          const requested = input.channels ?? channels
          /** Everything that decides one recipient's channels, read once so the judge can be asked once for the whole event. */
          const settings = yield* Effect.forEach(
            resolved.success,
            recipient =>
              Effect.gen(function* () {
                const principal = principalOf(recipient)
                const rules = yield* store.rules(principal)
                const window = PreferenceRules.quietWindow({ records: yield* store.quietWindows(principal), device: input.device })
                const quiet = window !== undefined && QuietHoursWindow.active({ quiet: window.quiet, at: now })
                const breaks =
                  window === undefined ? breakthrough.includes(input.severity) : (window.quiet.breakthrough ?? breakthrough.includes(input.severity))
                // Only a window the person opened to advice may be broken by one; read only when it could matter.
                const adviceBreaks = quiet && window !== undefined ? (yield* adviceDevices(principal)).has(window.device ?? '') : false

                return { recipient, rules, window: window?.quiet, quiet, breaks, adviceBreaks }
              }),
            { concurrency: 'unbounded' },
          )
          const quietSettings = settings.find(entry => entry.quiet && entry.window !== undefined)
          // One question per notification, asked only when quiet hours actually hold something back. Never for a test
          // (Send test, `inbox.email.test`): a person checking a channel must not spend model credits on it, and a test is
          // never urgent, so quiet hours answer it exactly as they would with no judge.
          const advice =
            urgencyAdvice === 'decide' && input.subject.kind !== 'test' && quietSettings !== undefined && quietSettings.window !== undefined
              ? yield* adviceFor(input, quietSettings.window, now)
              : undefined

          const recipients = settings.map(entry => {
            const decided = requested.map((channel): RouteChannelDecision => {
              // A channel this installation has no adapter for cannot deliver, whatever the rules say.
              if (!knownChannels.has(channel)) return { channel, decision: 'suppress', reason: 'permission' }
              const preference = PreferenceRules.decide({
                rules: entry.rules,
                kind: input.kind,
                subject: input.subject,
                channel,
                device: input.device,
                optIn: optIn.has(channel),
              })
              if (preference.decision !== 'enabled') return { channel, decision: 'suppress', reason: preference.reason }
              // The in-app row is the record a person reads later, so quiet hours silence interruptions only.
              if (!entry.quiet || channel === inAppChannel) return { channel, decision: 'deliver', reason: preference.reason }
              if (entry.breaks) return { channel, decision: 'deliver', reason: 'breakthrough' }
              // The advice is an opinion, so it breaks only a window the person opened to it; a mute returned above and stands.
              if (entry.adviceBreaks && advice?.urgency === 'urgent') return { channel, decision: 'deliver', reason: 'advice' }
              return { channel, decision: 'suppress', reason: 'quiet-hours' }
            })
            // For an urgent notification the row the person reads comes first, ahead of the interruption that woke them.
            const ordered =
              entry.quiet && advice?.urgency === 'urgent'
                ? [...decided].sort((left, right) => Number(right.channel === inAppChannel) - Number(left.channel === inAppChannel))
                : decided
            return advice === undefined ? { participant: entry.recipient, channels: ordered } : { participant: entry.recipient, channels: ordered, advice }
          })
          return { _tag: 'Routed', recipients } satisfies RouteOutcome
        }).pipe(Effect.withSpan('notification routing route', { attributes: { kind: input.kind, audience: input.audience._tag } }))

      /**
       * The test mail, through the email plugin's `inbox.email.test` (reached by id: this plugin imports no inbox). A
       * refusal (no address for this person, the relay saying no) is the answer's `failed` line, never the test's failure:
       * the inbox row and the desktop notice already went.
       */
      const mailTest = (kind: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation(emailTestOperation)))) return undefined
          return yield* kernel.invokeEncoded(emailTestOperation, kind === '*' ? {} : { kind }).pipe(
            Effect.map(answer => Option.getOrUndefined(decodeMailAnswer(answer))),
            Effect.catchCause(cause => Effect.succeed({ to: '', state: 'failed', reason: refusalText(cause) })),
          )
        })

      /** A selector a rule stores, refused when it could never match. */
      const kindSelector = (kind: string): Effect.Effect<string, NotificationSettingInvalid> =>
        NotificationSelectors.kind(kind)
          ? Effect.succeed(kind)
          : Effect.fail(
              invalid('kind', `"${kind}" is not a kind selector`, 'Use "*" for every kind, a namespace like "runs.*", or one kind like "runs.failed".'),
            )

      const setPreference = (input: {
        readonly kind: string
        readonly channel: string
        readonly decision: 'enabled' | 'muted' | 'unavailable'
        readonly subject?: typeof notificationsSetPreference.input.Type.subject
        readonly device?: string | undefined
      }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const principal = callerPrincipal(invocation)
          yield* kindSelector(input.kind)
          if (!NotificationSelectors.channel(input.channel))
            return yield* Effect.fail(
              invalid('channel', `"${input.channel}" is not a channel selector`, 'Use "*" for every channel, or one channel id such as "desktop".'),
            )
          // The in-app row is the record, not an interruption: muting it would lose the notification instead of silencing it.
          if (input.channel === inAppChannel && input.decision === 'muted')
            return yield* Effect.fail(
              invalid(
                'channel',
                'the in-app record cannot be muted',
                'Mute the kind or the subject instead: the row stays readable and the interruptions stop.',
              ),
            )
          const device = yield* writableDevice(invocation, input.device, optIn.has(input.channel))
          yield* store.saveRule({
            principal,
            rule: { kind: input.kind, subject: input.subject ?? null, channel: input.channel, decision: input.decision, device },
            at: yield* Clock.currentTimeMillis,
          })
          return yield* viewFor(principal)
        }).pipe(Effect.withSpan('notification routing set preference'))

      const setQuietHours = (input: { readonly quiet: typeof notificationsSetQuietHours.input.Type.quiet; readonly device?: string | undefined }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const principal = callerPrincipal(invocation)
          if (input.quiet !== null) {
            yield* QuietHoursWindow.assertZone(input.quiet.zone)
            if (input.quiet.start === input.quiet.end)
              return yield* Effect.fail(
                invalid(
                  'quiet',
                  'quiet hours that start where they end cover no time',
                  'Set different start and end wall times; to silence a whole day, mute the kind with notifications.mute.',
                ),
              )
            if (input.quiet.days.length === 0)
              return yield* Effect.fail(invalid('quiet', 'quiet hours with no weekday never apply', 'Select at least one weekday the window opens on.'))
          }
          const device = yield* writableDevice(invocation, input.device)
          yield* store.saveQuiet({ principal, quiet: input.quiet, device, at: yield* Clock.currentTimeMillis })
          // The advice permission rides on the same row, so saving the window's times keeps the person's answer about it.
          if (input.quiet !== null)
            yield* sql`UPDATE notification_routing_quiet_hours SET breakthrough_by_advice = ${input.quiet.breakthroughByAdvice === true ? 1 : 0}
              WHERE participant = ${principal.participant} AND installation = ${principal.installation ?? ''} AND device = ${device ?? ''}`.pipe(
              Effect.asVoid,
              Effect.mapError(storageFailure('quiet hours could not store the advice permission')),
            )
          return yield* viewFor(principal)
        }).pipe(Effect.withSpan('notification routing set quiet hours'))

      const muteSelector = (input: { readonly kind?: string | undefined; readonly subject?: typeof notificationsMute.input.Type.subject }) =>
        Effect.gen(function* () {
          if (input.kind === undefined && input.subject === undefined)
            return yield* Effect.fail(
              invalid('kind', 'a mute needs a kind or a subject', 'Pass kind: "runs.failed" (or "runs.*"), or subject: { kind, id } to mute one item.'),
            )
          const kind = input.kind ?? '*'
          yield* kindSelector(kind)

          return { kind, subject: input.subject ?? null }
        })

      return [
        DecisionCallers.declare({
          plugin: 'notification-routing',
          callers: [{ id: 'urgency', operation: 'notify.route', question: urgencyQuestion, active: urgencyAdvice === 'decide' }],
        }),
        contribute(notifyRoute).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            route(input).pipe(
              // A receiver that could not read the rows reports it, with the recovery path, instead of routing blind.
              Effect.catchTag('RoutingStorageFailure', error =>
                Effect.andThen(
                  reportHealth({ source: 'notification.routing', problem: `routing could not read settings: ${error.message}`, hint: error.hint }),
                  Effect.succeed<RouteOutcome>({ _tag: 'Failed', message: `${error.message} ${error.hint}` }),
                ),
              ),
            ),
        }),
        contribute(notificationsPreferences).impl({
          name: 'sqlite',
          strength: 'default',
          run: () => Effect.flatMap(CurrentInvocation, invocation => viewFor(callerPrincipal(invocation))),
        }),
        contribute(notificationsSetPreference).impl({ name: 'sqlite', strength: 'default', run: setPreference }),
        contribute(notificationsSetQuietHours).impl({ name: 'sqlite', strength: 'default', run: setQuietHours }),
        contribute(notificationsMute).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const principal = callerPrincipal(invocation)
              const selector = yield* muteSelector(input)
              const device = yield* writableDevice(invocation, input.device)
              yield* store.saveRule({
                principal,
                rule: { ...selector, channel: '*', decision: 'muted', device },
                at: yield* Clock.currentTimeMillis,
              })
              return yield* viewFor(principal)
            }),
        }),
        contribute(notificationsUnmute).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const principal = callerPrincipal(invocation)
              const selector = yield* muteSelector(input)
              const device = yield* writableDevice(invocation, input.device)
              yield* store.clearMute({ principal, ...selector, device })
              return yield* viewFor(principal)
            }),
        }),
        /**
         * The settings surface's test notice, answered by the router as a real notification of that kind would be (M51):
         * the person's rules, their quiet hours and the channels this installation dispatches all decide it, so a test
         * never claims a channel that would stay silent. It goes through `notifications.send`, so it lands in the inbox
         * (marked as a test by its source) and the desktop and push fire through the real delivery plugins; email the
         * router lets through is mailed by `inbox.email.test`, the email plugin's own path to the relay. The route is
         * asked in-process for the caller alone, so a paired browser learns only its own person's answer.
         */
        contribute(notificationsSendTest).impl({
          name: 'sqlite',
          strength: 'default',
          run: (input): Effect.Effect<SentTest, RoutingStorageFailure, Kernel> =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const kind = input.kind ?? '*'
              const now = yield* Clock.currentTimeMillis
              const outcome = yield* route({
                audience: { _tag: 'Caller' },
                kind,
                severity: kinds.find(each => each.id === kind)?.severity ?? 'info',
                subject: { kind: 'test', id: `${kind}:${String(now)}` },
                channels,
              }).pipe(Effect.provideService(CallerGrant, undefined))
              const decided = outcome._tag === 'Routed' ? (outcome.recipients[0]?.channels ?? []) : []
              const delivered = decided.filter(decision => decision.decision === 'deliver').map(decision => decision.channel)
              const held = decided
                .filter(decision => decision.decision === 'suppress')
                .map(decision => ({ channel: decision.channel, reason: decision.reason }))
              const inboxChannels = delivered.flatMap(channel =>
                channel === inAppChannel ? ['inApp'] : channel === 'desktop' || channel === 'push' ? [channel] : [],
              )
              const title = kind === '*' ? 'Test notification: every kind' : `Test notification: ${kinds.find(each => each.id === kind)?.title ?? kind}`
              const kernel = yield* Kernel
              yield* kernel
                .invokeEncoded('notifications.send', {
                  participant: {
                    id: invocation.participant.id,
                    kind: invocation.participant.kind,
                    installation: invocation.participant.installation ?? null,
                  },
                  title,
                  body: 'This is a test notification from Settings › Notification rules. Nothing else happened.',
                  source: { kind: 'test', id: `${kind}:${String(now)}` },
                  route: { category: 'test', channels: inboxChannels.length === 0 ? ['inApp'] : inboxChannels, sound: null },
                })
                .pipe(
                  // The real path's own refusal becomes the routing error the settings surface shows, never a raw wiring tag.
                  Effect.mapError(
                    () =>
                      new RoutingStorageFailure({
                        message: 'the test notification could not be recorded: the inbox refused it',
                        hint: 'Enable the inbox plugin (plugins.builtin.inbox), then send the test again.',
                      }),
                  ),
                )
              const mail = delivered.includes('email') ? yield* mailTest(kind) : undefined
              const sentTo = mail === undefined || mail.state === 'failed' ? delivered.filter(channel => channel !== 'email') : delivered

              return { kind, title, channels: sentTo, held, ...(mail === undefined ? {} : { mail }) }
            }),
        }),
        contributeUi({ plugin: 'notification-routing', entries: [notificationRulesSection] }),
        // Optional, like every exposure: the router loads without the MCP plugin and exposes its tools once it is there.
        whenLoaded(
          exposeTools({
            name: 'notification-routing',
            entries: [
              {
                _tag: 'Internal',
                operation: notifyRoute.id,
                reason:
                  'The delivery coordinator asks it in-process for one event; a transport caller must not enumerate recipients or read their preference decisions.',
              },
              { _tag: 'Tool', operation: notificationsPreferences.id },
              { _tag: 'Tool', operation: notificationsSetPreference.id },
              { _tag: 'Tool', operation: notificationsSetQuietHours.id },
              { _tag: 'Tool', operation: notificationsMute.id },
              { _tag: 'Tool', operation: notificationsUnmute.id },
              { _tag: 'Tool', operation: notificationsSendTest.id, render: sendTestRender },
            ],
          }),
        ),
      ]
    }),
  })
