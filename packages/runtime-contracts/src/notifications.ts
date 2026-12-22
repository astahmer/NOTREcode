import { type EachContribution } from '@notrecode/kernel/contribution'
import { type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation, type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import { type CoreParticipantKind } from '@notrecode/kernel/vocabulary'
import { Cause, Context, Effect, Option, Schema } from 'effect'

/**
 * The neutral notification contract: what a producer publishes, and the operations an optional receiver (the center, a
 * delivery coordinator, one channel) implements. A producer imports this entry and nothing else; with no receiver
 * registered its publish is a cheap `NoAdapter`, so the publisher never depends on the inbox, a database, a channel or
 * the platform. Kinds are declared where their writer lives, then registered by the receiver that can render them.
 */

const BoundedId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const BoundedTitle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const BoundedBody = Schema.String.check(Schema.isMaxLength(2_000))
const BoundedKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400))
const BoundedLabel = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))
const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * How a producer addresses one occurrence of a notification: its kind, the execution that raised it, and which escape of
 * that execution it was. The execution is what makes two runs distinct — the same command line launched twice, or the
 * same agent taking two turns, is two occurrences — and a re-read of one occurrence stays one. Never the display text,
 * which is what a row shows and not what it is. Bounded well inside `BoundedKey`, since every producer builds one.
 */
export const notificationOccurrenceKey = (input: { readonly kind: string; readonly execution: string; readonly index: number }): string =>
  [input.kind.slice(0, 60), input.execution.slice(0, 120), input.index].join(':')

/** The title and body `notificationText` normalizes to: both non-blank and inside the envelope's bounds. */
export interface NotificationText {
  readonly title: string
  readonly body: string
}

/**
 * The bounded title and body one event carries, from what its producer knows: a blank title stays readable with the
 * fallback, a blank body repeats the title, and both fit the envelope. Shared so every typed producer of an escape
 * normalizes the same way; each keeps its own payload Schema and producer identity.
 */
export const notificationText = (input: { readonly fallback: string; readonly title: string; readonly body: string }): NotificationText => {
  const title = input.title.trim() === '' ? input.fallback : input.title.trim()
  const body = input.body.trim() === '' ? title : input.body.trim()
  return { title: title.slice(0, 200), body: body.slice(0, 2_000) }
}

/**
 * Who receives an event: a selector, not an authorization grant. The receiver resolves it against current membership
 * and visibility at publish, read and action time, and never guesses a missing resolver.
 */
const NotificationAudience = Schema.Union([
  Schema.TaggedStruct('Participant', { participant: BoundedId }),
  Schema.TaggedStruct('Caller', {}),
  Schema.TaggedStruct('Owner', {}),
  Schema.TaggedStruct('Team', { team: BoundedId, role: Schema.optionalKey(BoundedId) }),
  Schema.TaggedStruct('Thread', {
    thread: BoundedId,
    /** The participant to leave out, typically the author of the message the event is about. */
    except: Schema.optionalKey(BoundedId),
  }),
  /**
   * The people who may decide an approval in one thread and have a stake in it: its creator, the person whose turn asks
   * (`starter`) and the people it is shared with, each only while they hold the `approve` right there. Not every reader:
   * a viewer reads the receipt, never the ask.
   */
  Schema.TaggedStruct('Deciders', { thread: BoundedId, starter: Schema.optionalKey(BoundedId) }),
])
type NotificationAudience = typeof NotificationAudience.Type

/** What the event is about, so a surface can open it, group it and keep it readable after its producer unloads. */
export const NotificationSubject = Schema.Struct({
  kind: BoundedId,
  id: BoundedId,
  label: Schema.optionalKey(BoundedTitle),
  thread: Schema.optionalKey(BoundedId),
})
export type NotificationSubject = typeof NotificationSubject.Type

/** How much an event interrupts: `blocking` waits on a person, `failed`, `ready` finished something, `info` is a signal. */
const notificationSeverities = ['blocking', 'failed', 'ready', 'info'] as const
export const NotificationSeverity = Schema.Literals(notificationSeverities)
export type NotificationSeverity = typeof NotificationSeverity.Type

/**
 * A kind written as data (M69): what a plugin whose code does not run in the server's process (an isolated install, a
 * plugin written in another language) declares in its manifest's `notifications`. It names no producer and no owner, since
 * those are the plugin's own (`service:<plugin>`), and no payload schema, since a manifest holds no code: its payload is any
 * JSON object. The id still starts with `<plugin>.` and the runtime refuses one that does not.
 */
export const NotificationKindData = Schema.Struct({
  id: Schema.String.check(
    Schema.isMaxLength(200),
    Schema.isPattern(/^[a-z0-9][a-z0-9._-]*\.[a-zA-Z0-9][a-zA-Z0-9._-]*$/u, { message: 'a kind id is "<plugin>.<name>": letters, digits, ".", "_" or "-"' }),
  ),
  title: BoundedTitle,
  severity: NotificationSeverity,
  /** Bumped when what its notices mean changes; 1 when absent. */
  version: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
})
export type NotificationKindData = typeof NotificationKindData.Type

const NotificationActionStyle = Schema.Literals(['primary', 'secondary', 'danger'])
type NotificationActionStyle = typeof NotificationActionStyle.Type

/**
 * An ordered offer to run one operation: a descriptor, not a capability. The receiver re-authorizes the target
 * operation under the acting participant, validates an allowlisted field set and never trusts this object as a grant.
 */
export const NotificationAction = Schema.Struct({
  id: BoundedId,
  label: BoundedLabel,
  /** The operation the surface would run, by id, in the current generation. */
  operation: BoundedId,
  /** Editable input fields a surface may collect; unexpected keys are rejected at dispatch. */
  fields: Schema.Array(BoundedId),
  style: NotificationActionStyle,
  /** Whether the surface passes `confirm: true`, which the receiver requires before running it. */
  confirmation: Schema.optionalKey(Schema.Struct({ title: BoundedTitle, confirm: BoundedLabel, cancel: Schema.optionalKey(BoundedLabel) })),
})
export type NotificationAction = typeof NotificationAction.Type

/**
 * A producer's intent to notify, not an inbox row: no read, seen, archived or snoozed field, because those belong to
 * each recipient and to the receiver that stores them.
 */
export const NotificationEvent = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  /** Stable across retries of one source occurrence; `(producer, kind, eventId)` is the idempotency key. */
  eventId: BoundedId,
  producer: BoundedId,
  kind: BoundedId,
  kindVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** Monotonic per source key, for kinds whose source state changes; absent for immutable occurrences. */
  sourceRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  occurredAt: Millis,
  severity: NotificationSeverity,
  audience: NotificationAudience,
  subject: NotificationSubject,
  title: BoundedTitle,
  body: BoundedBody,
  url: Schema.optionalKey(BoundedId),
  /** Opaque, already redacted producer data; the receiver keeps it, never logs or pushes it. */
  payload: Schema.Json,
  actions: Schema.Array(NotificationAction),
  /** Groups successive occurrences of one subject into one row per recipient. */
  groupKey: BoundedKey,
  /** Optional: without it, one row per distinct `eventId`. */
  dedupeKey: Schema.optionalKey(BoundedKey),
  expiresAt: Schema.optionalKey(Millis),
})
export type NotificationEvent = typeof NotificationEvent.Type

/** What a receiver tells a producer: accepted, nothing registered to accept it, or an adapter that failed. */
export const PublishReceipt = Schema.Union([
  Schema.TaggedStruct('Accepted', {}),
  Schema.TaggedStruct('NoAdapter', {}),
  Schema.TaggedStruct('Failed', { message: Schema.String }),
])
export type PublishReceipt = typeof PublishReceipt.Type

/**
 * One concrete, stable recipient of a routed event: the participant id, its kind and the installation it belongs to, so
 * the same id on another installation is a different person to whoever dispatches. Neutral on purpose — the router, the
 * center and a channel adapter all name recipients this way, and none of them imports another.
 */
export const NotificationRecipient = Schema.Struct({ id: BoundedId, kind: BoundedId, installation: Schema.NullOr(BoundedId) })
export type NotificationRecipient = typeof NotificationRecipient.Type

/** The audience a resolver could not resolve, with the recovery path whoever published the event can act on. */
export class NotificationAudienceUnsupported extends Schema.TaggedError<NotificationAudienceUnsupported>()('NotificationAudienceUnsupported', {
  audience: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * What a routing adapter is asked about one event: it carries no body and no payload, only the audience, the kind, the
 * severity, the subject and the device, so nothing a resolver sees can leak to a channel.
 */
export const RouteRequest = Schema.Struct({
  audience: NotificationAudience,
  kind: BoundedId,
  severity: NotificationSeverity,
  subject: Schema.Struct({ kind: BoundedId, id: BoundedId }),
  /** The channels to decide; absent, the installation's own channel list. */
  channels: Schema.optionalKey(Schema.Array(BoundedId)),
  /** The device the answer is for (a paired phone); absent, the person's account. */
  device: Schema.optionalKey(BoundedId),
})
export type RouteRequest = typeof RouteRequest.Type

/**
 * Who one notification audience is (ownership-round-2 S5): a seam each roster plugin wraps (`around`) for the audiences
 * it decides, passing the rest on — membership answers Owner, Thread, Participant and Caller, the team plugin answers
 * Team — so a third roster plugin adds an audience without a core edit. What nobody decides is refused, never guessed.
 */
export const notificationsAudience = defineOperation({
  id: 'notifications.audience',
  kind: 'query',
  seam: true,
  version: '1',
  description:
    'Resolve one notification audience to its recipients through the roster plugin that decides it (membership: Owner, Thread, Participant, Caller; team: Team). Internal: the routing and inbox adapters ask it in-process when they publish, and an audience no loaded plugin decides is refused with the plugin to turn on.',
  input: RouteRequest,
  output: Schema.Array(NotificationRecipient),
  error: NotificationAudienceUnsupported,
})

/** A kernel failure on the way (the seam unreachable in this build): the same typed refusal, naming what stopped it. */
const audienceUnreachable = (audience: string, reason: string) =>
  new NotificationAudienceUnsupported({
    audience,
    message: `notifications.audience could not resolve the ${audience} audience: ${reason}`,
    hint: 'Retry; if it keeps failing, run `notre doctor` for the plugin that resolves audiences.',
  })

/**
 * The notification seams' one audience resolver: `notifications.audience`, which each roster plugin wraps for the
 * audiences it decides (membership: Owner, Thread, Participant, Caller; team: Team). The inbox and the router both ask it.
 */
const resolveNotificationAudience = Effect.fn('notification audience resolve')(function* (input: {
  readonly request: RouteRequest
  readonly invocation: Invocation
}): Effect.fn.Return<ReadonlyArray<NotificationRecipient>, NotificationAudienceUnsupported, Kernel> {
  const kernel = yield* Kernel
  return yield* kernel
    .invoke(notificationsAudience, input.request)
    .pipe(
      Effect.catch(error =>
        Effect.fail(error._tag === 'NotificationAudienceUnsupported' ? error : audienceUnreachable(input.request.audience._tag, error._tag)),
      ),
    )
})

/**
 * The in-app record is not an interruption channel: it is the row a person reads later, so no rule can switch it off and
 * a mute never hides it.
 */
export const inAppChannel = 'in-app'

/** Why one channel got its decision, so a surface can explain a silent notification instead of guessing. */
export const RouteReason = Schema.Literals(['default', 'preference', 'mute', 'quiet-hours', 'breakthrough', 'advice', 'permission'])
export type RouteReason = typeof RouteReason.Type

/** One channel's answer for one recipient: deliver now, or hold it back and say why. */
export const RouteChannelDecision = Schema.Struct({
  channel: BoundedId,
  decision: Schema.Literals(['deliver', 'suppress']),
  reason: RouteReason,
})
export type RouteChannelDecision = typeof RouteChannelDecision.Type

/**
 * What a judge answered about one notification's urgency, recorded on the route decision when the installation opted
 * into asking (`notificationRouting.urgencyAdvice: 'decide'`). It is an opinion, never an authorization: it orders the
 * in-app row first and may break a quiet window only where the person allowed it, and it changes nothing a mute or a
 * channel preference already decided.
 */
export const UrgencyAdvice = Schema.Struct({
  /** `urgent` means the person should hear it before the window closes; `routine` means it can wait. */
  urgency: Schema.Literals(['urgent', 'routine']),
  /** Why, in the judge's own words, so a surface can show the reason beside the row it ordered. */
  reason: Schema.String,
  /** The implementation that answered (`decide/judge-turn`, or the adapter a plugin contributed), so an advice is traceable. */
  decidedBy: Schema.String,
})
export type UrgencyAdvice = typeof UrgencyAdvice.Type

/** One authorized recipient and the effective decision per channel. */
const RouteRecipient = Schema.Struct({
  participant: NotificationRecipient,
  channels: Schema.Array(RouteChannelDecision),
  /** The judge's urgency advice for this notification, present only when the installation asked for one. */
  advice: Schema.optionalKey(UrgencyAdvice),
})

/**
 * What routing answered. `Routed` is the only form a dispatcher delivers from; `Unsupported` is a typed refusal to guess
 * an audience, `Denied` a refusal to route on behalf of a transport caller, and `Failed` a receiver that threw.
 * `NoAdapter` is what `routeNotification` returns when nothing implements routing: never a fabricated empty delivery.
 */
export const RouteOutcome = Schema.Union([
  Schema.TaggedStruct('Routed', { recipients: Schema.Array(RouteRecipient) }),
  Schema.TaggedStruct('Unsupported', { audience: BoundedId, message: Schema.String, hint: Schema.String }),
  Schema.TaggedStruct('Denied', { message: Schema.String, hint: Schema.String }),
  Schema.TaggedStruct('NoAdapter', {}),
  Schema.TaggedStruct('Failed', { message: Schema.String }),
])
export type RouteOutcome = typeof RouteOutcome.Type

/** The routing seam: a router plugin implements it, a dispatcher (the inbox) asks it without importing the router. */
export const notifyRoute = defineOperation({
  id: 'notify.route',
  kind: 'query',
  version: '1',
  description:
    'Resolve who receives one notification event and which channels each recipient actually gets, after their preferences, mutes, device permissions and quiet hours. Internal: a delivery coordinator calls it in-process.',
  input: RouteRequest,
  output: RouteOutcome,
})

const routeFailed = (message: string): RouteOutcome => ({ _tag: 'Failed', message })

/**
 * Ask the selected router for one event, the way a producer asks the neutral receiver to publish: absent, the answer is
 * `NoAdapter` and no work happens, and a router that throws is reported as `Failed` instead of a fabricated delivery.
 */
const routeNotification = Effect.fn('route notification')(function* (input: RouteRequest): Effect.fn.Return<RouteOutcome, never, Kernel> {
  const kernel = yield* Kernel
  const registered = yield* Effect.option(kernel.operation(notifyRoute.id))
  if (Option.isNone(registered)) return { _tag: 'NoAdapter' } satisfies RouteOutcome
  return yield* kernel.invoke(notifyRoute, input).pipe(
    // One tag, one answer: an unexpected failure stays visible instead of turning into "nobody to notify".
    Effect.catchTag('ResolutionError', error => Effect.succeed(routeFailed(`${error.kind}: ${error.message}`))),
    Effect.catchTag('InvalidInput', error => Effect.succeed(routeFailed(`InvalidInput: ${error.message}`))),
    Effect.catchTag('PlanDrift', error => Effect.succeed(routeFailed(`PlanDrift: ${error.message}`))),
    Effect.catchCause(cause => Effect.succeed(routeFailed(Cause.pretty(cause).split('\n')[0] ?? 'unknown cause'))),
  )
})

/** `Resolved`: the source closed the ask deliberately; `Expired`: its `expiresAt` passed first. */
export const NotificationResolution = Schema.Literals(['resolved', 'expired'])
export type NotificationResolution = typeof NotificationResolution.Type

/** Withdraw, or close, the events one producer owns, addressed by the same stable keys a publish uses. */
export const ResolveEvent = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  producer: BoundedId,
  kind: BoundedId,
  dedupeKey: Schema.optionalKey(BoundedKey),
  eventId: Schema.optionalKey(BoundedId),
  sourceRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  resolution: NotificationResolution,
  /** Only this participant's projection changes; absent, every recipient's does. */
  recipient: Schema.optionalKey(BoundedId),
  resolvedAt: Millis,
})
export type ResolveEvent = typeof ResolveEvent.Type

/** The kinds and subjects one producer owns, so a receiver can ask it for its complete current state. */
const ReconcileScope = Schema.Struct({
  producer: BoundedId,
  kinds: Schema.Array(BoundedId),
  subject: Schema.optionalKey(NotificationSubject),
})
type ReconcileScope = typeof ReconcileScope.Type

/**
 * `reconcile`: an authorized producer's complete snapshot of the events still open. `generation` orders snapshots; a
 * receiver commits absence as resolution only for the final page of the newest generation, so a partial, stale or
 * interrupted snapshot never closes anything.
 */
const ReconcileEvent = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  scope: ReconcileScope,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  page: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  final: Schema.Boolean,
  watermark: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  events: Schema.Array(NotificationEvent),
})
type ReconcileEvent = typeof ReconcileEvent.Type

export const notifyPublish = defineOperation({
  id: 'notify.publish',
  kind: 'mutation',
  version: '1',
  description:
    'Accept one validated notification event. Implemented by a notification receiver; absent, nothing stores it. Runs only when a producer plugin raises a notification.',
  input: NotificationEvent,
  output: PublishReceipt,
})

export const notifyResolve = defineOperation({
  id: 'notify.resolve',
  kind: 'mutation',
  version: '1',
  description: 'Withdraw or close the notifications one producer owns, by the stable keys it published them with. Runs only when that producer closes them.',
  input: ResolveEvent,
  output: PublishReceipt,
})

export const notifyReconcile = defineOperation({
  id: 'notify.reconcile',
  kind: 'mutation',
  version: '1',
  description:
    'Page a producer-owned snapshot of the notifications still open; only the final page of the newest generation closes absent ones. Runs only when that producer reconciles.',
  input: ReconcileEvent,
  output: PublishReceipt,
})

/** The declared payload shape of one kind: validates and encodes the producer data a receiver may keep or render. */
interface ActionDefinition {
  readonly descriptor: NotificationAction
  readonly target: Pick<OperationDef<never, never, never, UnaryKind>, 'id' | 'kind'>
  readonly fixed: (subject: NotificationSubject) => Readonly<Record<string, Schema.Json>>
  readonly outcome: 'keep' | 'archive' | 'resolve'
}

export const NotificationClick = Schema.Struct({
  eventId: BoundedId,
  action: BoundedId,
  fields: Schema.optionalKey(Schema.Json),
  confirm: Schema.optionalKey(Schema.Boolean),
})

/** Why a delivery channel’s click did not run: the reference no longer matches the recipient’s current row or its source refused. */
export class NotificationActionRefused extends Schema.TaggedError<NotificationActionRefused>()('NotificationActionRefused', {
  reason: Schema.Literals(['not-found', 'closed', 'denied', 'failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const notifyAct = defineOperation({
  id: 'notify.act',
  kind: 'mutation',
  description: 'Apply an action to the recipient’s matching event. Internal to delivery channels; runs only when the recipient clicks.',
  input: Schema.Struct({ ...NotificationClick.fields, producer: BoundedId, kind: BoundedId, kindVersion: Schema.Int, subjectId: BoundedId }),
  output: Schema.Void,
  error: NotificationActionRefused,
})

export interface NotificationKindDefinition<P> {
  readonly id: string
  /** What the kind is about, in a person's words ("A budget is exceeded"): the row a notification-settings surface lists. */
  readonly title: string
  readonly version: number
  readonly payload: Schema.Codec<P, Schema.Json>
  readonly severity: NotificationSeverity
  readonly producer: string
  readonly actions?: ReadonlyArray<ActionDefinition>
}

export interface NotificationKind<P> {
  readonly id: string
  readonly title: string
  readonly version: number
  readonly payload: Schema.Codec<P, Schema.Json>
  readonly severity: NotificationSeverity
  readonly producer: string
  readonly definition: NotificationKindDefinition<P>
}

/** A receiver registered but unusable is a reported failure with its diagnostic, never a silent `Accepted`. */
const invokeFailed = (message: string): PublishReceipt => PublishReceipt.make({ _tag: 'Failed', message })

const NoAdapterReceipt = PublishReceipt.make({ _tag: 'NoAdapter' })

/**
 * The whole message a cause squashes to. A receiver that died on a multi-line message keeps every line: the receipt is
 * what a producer reads to say why its notification went nowhere, so cutting it at the first line loses the reason.
 */
const causeMessage = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause)
  if (squashed instanceof Error && squashed.message.trim() !== '') return squashed.message
  if (typeof squashed === 'string' && squashed.trim() !== '') return squashed
  return Cause.pretty(cause)
}

/**
 * A receiver that died is logged before its cause is mapped to a `Failed` receipt: a defect is a bug in the receiver, and
 * the receipt alone names neither what died nor where. A typed failure is not logged — the receipt already carries its
 * message — and the producer still answers rather than failing its own run over an optional receiver.
 */
const reportsCause = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  self.pipe(Effect.tapCause(cause => (Cause.hasDies(cause) ? Effect.logWarning('notification receiver died', cause) : Effect.void)))

/**
 * The event fields a producer may omit. An omitted one is absent from the envelope, not `undefined`; adding each one by
 * a plain assignment keeps that difference visible to `exactOptionalPropertyTypes`.
 */
const optionalFields = (input: NotifyInput<unknown>): Pick<Partial<NotificationEvent>, OptionalEventKey> => {
  const fields: { -readonly [Key in OptionalEventKey]?: NotificationEvent[Key] } = {}
  if (input.sourceRevision !== undefined) fields.sourceRevision = input.sourceRevision
  if (input.url !== undefined) fields.url = input.url
  if (input.dedupeKey !== undefined) fields.dedupeKey = input.dedupeKey
  if (input.expiresAt !== undefined) fields.expiresAt = input.expiresAt
  return fields
}

type OptionalEventKey = 'sourceRevision' | 'url' | 'dedupeKey' | 'expiresAt'

export interface NotifyInput<P> {
  readonly kind: NotificationKind<P>
  readonly payload: P
  readonly audience: NotificationAudience
  readonly eventId: string
  readonly subject: NotificationSubject
  readonly title: string
  readonly occurredAt: number
  readonly body?: string | undefined
  readonly url?: string | undefined
  readonly actions?: ReadonlyArray<NotificationAction> | undefined
  readonly groupKey?: string | undefined
  readonly dedupeKey?: string | undefined
  readonly expiresAt?: number | undefined
  readonly sourceRevision?: number | undefined
}

export class NotificationKinds {
  /** Trusted binding: only the declared operation and producer-supplied input can back this offer. */
  static readonly action = <I, O, E>(options: {
    readonly descriptor: Omit<NotificationAction, 'operation'>
    readonly target: OperationDef<I, O, E, UnaryKind>
    readonly fixed: (subject: NotificationSubject) => Partial<NoInfer<I>> & Readonly<Record<string, Schema.Json>>
    readonly outcome?: ActionDefinition['outcome']
  }): ActionDefinition => ({
    descriptor: { ...options.descriptor, operation: options.target.id },
    target: options.target,
    fixed: options.fixed,
    outcome: options.outcome ?? 'keep',
  })

  /**
   * Declare a kind where its producer lives. The declaration names a payload Schema; a receiver validates the encoded
   * payload against it at the publish boundary, so a merely valid JSON payload never becomes a typed event.
   */
  static readonly define = <P>(definition: NotificationKindDefinition<P>): NotificationKind<P> => ({
    id: definition.id,
    title: definition.title,
    version: definition.version,
    payload: definition.payload,
    severity: definition.severity,
    producer: definition.producer,
    definition,
  })

  /**
   * Register a kind's declaration for its owner before a receiver accepts it. Registering the same id and version twice
   * is idempotent; two different declarations of it, or two owners claiming it, are an incompatible duplicate.
   */
  static readonly register = (options: { readonly kind: NotificationKind<unknown>; readonly owner: string }): Effect.Effect<void, NotificationKindConflict> => {
    const key = `${options.owner}\u0000${options.kind.id}@${options.kind.version}`
    const current = registry.get(key)
    if (current !== undefined && current !== options.kind.definition)
      return Effect.fail(
        NotificationKindConflict.make({
          kind: options.kind.id,
          version: options.kind.version,
          message: `${options.kind.id}@${options.kind.version} is already registered for ${options.owner} from another declaration; one owner declares a kind once`,
          hint: `Import the existing ${options.kind.id} declaration instead of defining it again, or bump its version if the payload changed.`,
        }),
      )
    registry.set(key, options.kind.definition)
    return Effect.void
  }

  /** Whether `kind` is the declaration its owner registered for that id and version. */
  static readonly isRegistered = (options: { readonly kind: NotificationKind<unknown>; readonly owner: string }): boolean =>
    registry.get(`${options.owner}\u0000${options.kind.id}@${options.kind.version}`) === options.kind.definition

  /**
   * Publish one event on behalf of `kind.producer`. When no `notify.publish` is registered, the answer is `NoAdapter`
   * and no render, storage, network or log happens: a writer costs one operation lookup when the receiver is switched
   * off. `Accepted` means the selected receiver committed; never a claim of delivery or that someone read it.
   */
  static readonly publish = <P>(input: NotifyInput<P>): Effect.Effect<PublishReceipt, never, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const known = yield* Effect.option(kernel.operation(notifyPublish.id))
      if (Option.isNone(known)) return NoAdapterReceipt
      const encoded = Schema.encodeUnknownOption(input.kind.payload)(input.payload)
      if (Option.isNone(encoded))
        return PublishReceipt.make({ _tag: 'Failed', message: `${input.kind.id}@${input.kind.version}: payload does not match its declared kind` })
      return yield* kernel
        .invoke(notifyPublish, {
          schemaVersion: 1,
          eventId: input.eventId,
          producer: input.kind.producer,
          kind: input.kind.id,
          kindVersion: input.kind.version,
          occurredAt: input.occurredAt,
          severity: input.kind.severity,
          audience: input.audience,
          subject: input.subject,
          title: input.title,
          body: input.body ?? '',
          payload: encoded.value,
          actions: [...(input.actions ?? [])],
          groupKey: input.groupKey ?? input.dedupeKey ?? input.eventId,
          ...optionalFields(input),
        })
        .pipe(
          // Rule 4: a failed receiver is reported as `Failed`, never as an accepted notification.
          Effect.catchTag('ResolutionError', error => Effect.succeed(invokeFailed(`${error.kind}: ${error.message}`))),
          Effect.catchTag('InvalidInput', error => Effect.succeed(invokeFailed(`InvalidInput: ${error.message}`))),
          Effect.catchTag('PlanDrift', error => Effect.succeed(invokeFailed(`PlanDrift: ${error.message}`))),
          // An isolated producer's publish refused by its host (M73) reads why and what to declare, not a stack.
          Effect.catchTag('OperationDenied', error => Effect.succeed(invokeFailed(`OperationDenied: ${error.reason}. ${error.hint}`))),
          reportsCause,
          Effect.catchCause(cause => Effect.succeed(invokeFailed(causeMessage(cause)))),
        )
    })

  /**
   * Close the events of `kind` its producer published under `dedupeKey`, once the source decided them elsewhere. Like
   * `publish`, a missing `notify.resolve` answers `NoAdapter` and a failed receiver `Failed`, never `Accepted`.
   */
  static readonly resolve = (input: {
    readonly kind: NotificationKind<unknown>
    readonly dedupeKey: string
    readonly resolution: NotificationResolution
    readonly resolvedAt: number
    /** The revision decided: closes the rows published at it or before; required when they were published with one. */
    readonly sourceRevision?: number
  }): Effect.Effect<PublishReceipt, never, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const known = yield* Effect.option(kernel.operation(notifyResolve.id))
      if (Option.isNone(known)) return NoAdapterReceipt
      const event: ResolveEvent = {
        schemaVersion: 1,
        producer: input.kind.producer,
        kind: input.kind.id,
        dedupeKey: input.dedupeKey,
        resolution: input.resolution,
        resolvedAt: input.resolvedAt,
      }
      return yield* kernel.invoke(notifyResolve, input.sourceRevision === undefined ? event : { ...event, sourceRevision: input.sourceRevision }).pipe(
        Effect.catchTag('OperationDenied', error => Effect.succeed(invokeFailed(`OperationDenied: ${error.reason}. ${error.hint}`))),
        reportsCause,
        Effect.catchCause(cause => Effect.succeed(invokeFailed(causeMessage(cause)))),
      )
    })
}

export class NotificationKindConflict extends Schema.TaggedError<NotificationKindConflict>()('NotificationKindConflict', {
  kind: Schema.String,
  version: Schema.Int,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Which declaration each `(owner, kind, version)` was registered from: a second, incompatible one is rejected. */
const registry = new Map<string, NotificationKindDefinition<unknown>>()

/** One kind a producer declares, with the one owner a receiver accepts it from. */
export interface ProducedNotificationKind {
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: CoreParticipantKind; readonly installation: string | null }
}

/** A text another plugin wrote whose `@name` mentions reach the inbox (a comment on a message). */
interface WrittenMention {
  readonly id: string
  readonly thread: string
  readonly author: ProducedNotificationKind['owner']
  readonly onBehalfOf: ProducedNotificationKind['owner'] | null
  readonly text: string
  readonly title: string
  /** Where in the thread the text hangs, so its rows open there: a message, or a tool call by its call id. */
  readonly anchor?: { readonly kind: 'message' | 'toolCall'; readonly id: string } | undefined
  /**
   * On a reply: the people already in its discussion, each with the title of the row telling them of it. The inbox
   * tells each who may still read the thread, unless the text mentions them or they wrote it.
   */
  readonly discussion?: ReadonlyArray<{ readonly participant: ProducedNotificationKind['owner']; readonly title: string }> | undefined
}

/** One writer's observer of its own write, handing each text to the inbox's `record`. */
export type MentionObserver = (record: (mention: WrittenMention) => Effect.Effect<void, never, Kernel>) => EachContribution

/**
 * What the host composing the producers knows about notifications: the kinds this build's producers declare, the
 * channels this installation installed (`in-app` always, `desktop` with notification-os, `push` with Web Push) and the
 * writers whose mentions reach the inbox. The inbox registers the kinds and observes the writers, the router lists the
 * kinds and decides only installed channels; neither imports a producer.
 */
export class NotificationInstallation extends Context.Service<
  NotificationInstallation,
  {
    readonly kinds: Effect.Effect<ReadonlyArray<ProducedNotificationKind>>
    readonly channels: Effect.Effect<ReadonlyArray<string>>
    readonly mentionObservers: Effect.Effect<ReadonlyArray<MentionObserver>>
  }
>()('notrecode/runtime/NotificationInstallation') {}

/** The two calls a producer and the inbox make on a notification: who it reaches, and which channels deliver it. */
export class NotificationRoutes {
  static readonly resolveAudience = resolveNotificationAudience
  static readonly route = routeNotification
}

/**
 * One background failure that reached its notification threshold. The payload names which health entry, how long its
 * streak is and whether the check measures a condition, so a later report updates the row instead of stacking another.
 * Never the recorded error: the readable text is the notification's own title and body.
 */
export const healthFindingKind = NotificationKinds.define({
  id: 'health.finding',
  title: 'A health check fails',
  version: 1,
  producer: 'observability',
  severity: 'failed',
  payload: Schema.Struct({
    key: Schema.String.check(Schema.isMaxLength(400)),
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    windowed: Schema.Boolean,
  }),
})

/** The health kind the center accepts from its producer, registered by whoever composes it with the center. */
export const healthNotificationKinds: ReadonlyArray<ProducedNotificationKind> = [
  { kind: healthFindingKind, owner: { id: 'observability', kind: 'service', installation: null } },
]
