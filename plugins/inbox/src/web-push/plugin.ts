import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'
import { NotificationRoutes } from '@notrecode/runtime-contracts/notifications'
import { definePlugin } from '@notrecode/kernel/plugin'
import { migrate } from '@notrecode/storage'
import { Clock, Context, Effect, Exit, Layer, Option, Schema } from 'effect'
import { KeyFormat } from 'effect/crypto'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { type AttentionItem, type AttentionKind, type DeliveredEvent, type NotificationRoute, notificationsDeliver } from '../contracts.ts'
import { WebPush, webPushCryptoLayer } from './crypto.ts'
import {
  PushEndpointNotAllowed,
  PushNotConfigured,
  pushForget,
  pushList,
  pushOperations,
  pushPublicKey,
  pushSubscribe,
  pushTest,
  pushUnsubscribe,
  type PushStorageFailure,
  type PushSubscriptionView,
} from './contracts.ts'
import { endpointAllowed, endpointOrigin } from './endpoints.ts'
import { makePushStore, migrations, type PushSubscription } from './store.ts'

export interface WebPushOptions {
  /** `secret:ALIAS` holding the private VAPID JWK JSON `{ kty: 'EC', crv: 'P-256', d, x, y }`. */
  readonly vapidKey: string
  /** `mailto:` or `https:` URL the push service can contact about this sender (VAPID requires one). */
  readonly subject: string
  /** Origins allowed on top of the browser push services: a local test server or a self-hosted push service. */
  readonly allowedEndpoints?: ReadonlyArray<string> | undefined
  /** How long a push service keeps an undelivered message, in seconds. Default 86400 (one day). */
  readonly ttlSeconds?: number | undefined
  /** Resolves `secret:ALIAS` server-side; the runtime passes its Secrets service with the `Redacted` peeled off. */
  readonly resolveSecret?: ((ref: string) => Effect.Effect<string, unknown>) | undefined
  /** The HTTP client; default fetch. A test injects its stub here. */
  readonly http?: Layer.Layer<HttpClient.HttpClient> | undefined
  /**
   * The installation owner's participant id (the configured `participant`, which the inbox files the owner's rows
   * under). A phone the owner named their own (`devices.trust --owner`) is pushed that participant's rows too (D132).
   * Absent: the relay's owner phones are pushed only what is addressed to their own key, as before.
   */
  readonly owner?: string | undefined
}

/**
 * What web-push reads of `devices.list` to find the owner's own phones (D132): a phone keeps its subscriptions under the
 * key it calls as, and only its standing today says whether it carries the owner's rows.
 */
const OwnerDevices = Schema.Struct({
  devices: Schema.Array(
    Schema.Struct({
      did: Schema.String,
      owner: Schema.Boolean,
      confirmedAt: Schema.NullOr(Schema.Number),
      revokedAt: Schema.NullOr(Schema.Number),
      expiresAt: Schema.NullOr(Schema.Number),
      guest: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
})
const decodeOwnerDevices = Schema.decodeUnknownEffect(OwnerDevices)

/**
 * The payload a push carries: enough for the service worker to show the notification and open the right thread, and
 * nothing a push service should read. It follows the desktop notifier's rule: the title and the subject's label (the
 * match code a person compares), never the body, the producer's payload, the subject id (a browser request id) or a
 * token. The row itself is one tap away in the inbox.
 */
export const PushPayload = Schema.Struct({
  title: Schema.String,
  /** The center event's subject label, shown as the notification's second line; null on rows no event produced. */
  label: Schema.NullOr(Schema.String),
  /** Collapses repeated pushes for the same inbox row into one notification. */
  tag: Schema.String,
  url: Schema.String,
  thread: Schema.NullOr(Schema.String),
  /** The notification category that routed this push, for the client's icon or sound policy. */
  category: Schema.String,
  /** Browsers cannot choose a sound: `silent: true` is the whole "sound: null" case of a category. */
  silent: Schema.Boolean,
})
export type PushPayload = typeof PushPayload.Type

/** What one send did. `gone` means the push service says the subscription no longer exists (404/410). */
export type PushOutcome = 'delivered' | 'gone' | 'failed'

/** Kinds a push interrupts the user for; everything else is `normal` urgency, which a device may coalesce. */
const interruptiveKinds: ReadonlySet<AttentionKind> = new Set(['needsApproval', 'failed', 'mentioned', 'replied'])

const utf8 = new TextEncoder()

/**
 * The two payload shapes a push carries: what the inbox sends, and how it becomes one aes128gcm record. Grouped so the
 * module exports one domain helper rather than a bag of functions.
 */
export class WebPushPayload {
  /** The payload for one inbox row: its title, the event's label, the route's category, and where to open it. */
  static readonly ofItem = (input: {
    readonly item: AttentionItem
    readonly route: NotificationRoute
    readonly event?: DeliveredEvent | undefined
  }): PushPayload => ({
    title: input.item.title,
    label: input.event?.subject.label ?? null,
    // The row id is random (the center draws it), so collapsing by it names nothing outside the inbox.
    tag: input.item.id,
    url: input.item.url ?? '/',
    thread: input.item.thread,
    category: input.route.category,
    // Browsers cannot choose a push sound, so a silent category is the whole difference a device sees.
    silent: input.route.sound === null,
  })

  /**
   * The JSON payload, clipped to one aes128gcm record: the label first, then the title, then the url. A push service
   * rejects a body above 4096 bytes, so clipping here keeps a long notification sendable instead of losing it.
   */
  static readonly encode = (payload: PushPayload): Uint8Array => {
    const clipped = { title: payload.title, label: payload.label ?? '', url: payload.url }
    const build = () => utf8.encode(JSON.stringify({ ...payload, ...clipped, label: payload.label === null ? null : clipped.label }))
    let encoded = build()
    for (const field of ['label', 'title', 'url'] as const) {
      while (encoded.length > WebPush.maxPayloadBytes && clipped[field].length > 0) {
        clipped[field] = clipped[field].slice(0, Math.max(0, clipped[field].length - (encoded.length - WebPush.maxPayloadBytes)))
        encoded = build()
      }
    }
    return encoded
  }
}

const VapidJwk = Schema.Struct({
  kty: Schema.Literal('EC'),
  crv: Schema.Literal('P-256'),
  d: Schema.String,
  x: Schema.String,
  y: Schema.String,
})
const decodeVapidJwk = Schema.decodeUnknownEffect(Schema.fromJsonString(VapidJwk))

interface Vapid {
  readonly jwk: KeyFormat.JsonWebKey
  readonly publicKey: string
}

const secretHint = (ref: string): string => {
  const alias = ref.startsWith('secret:') ? ref.slice('secret:'.length) : ref
  return `Export NOTRECODE_SECRET_${alias.toUpperCase()} in the server's environment, or map ${ref} with \`notre config edit\` under secrets, then retry.`
}

const jwkHint =
  'Store the private key as the JSON JWK WebCrypto exports: crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]) then exportKey("jwk", privateKey).'

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A subscription the push service no longer knows: the row is deleted and the user re-enables push. */
const goneHint =
  'The push service answers 404/410 for a subscription the browser revoked; the row is deleted, and the person re-enables push in Settings → Notifications.'

/** Any other refusal keeps the row and counts it, so `push.list` shows a device that stopped receiving. */
/**
 * How many subscriptions an invitation's guest keeps (M53, D132). A guest of a link for anyone is a stranger the owner
 * never met, so each subscribe would otherwise add a row to the owner's database without end; a person on a phone, a
 * tablet and a laptop fits, and the oldest beyond it is dropped. A person's own devices are never trimmed.
 */
const guestSubscriptionLimit = 5

const refusedHint = 'Run push.test to see the failure count, then re-enable push on that device in Settings → Notifications if it is stale.'

const viewOf = (subscription: PushSubscription, endpoint?: string): PushSubscriptionView => {
  const view = {
    id: subscription.id,
    origin: endpointOrigin(subscription.endpoint) ?? 'unknown',
    label: subscription.label,
    createdAt: subscription.createdAt,
    lastDeliveredAt: subscription.lastDeliveredAt,
    failures: subscription.failures,
  }
  return endpoint !== undefined && endpoint === subscription.endpoint ? { ...view, thisDevice: true } : view
}

const testPayload: PushPayload = {
  title: 'notrecode test',
  label: null,
  tag: 'push-test',
  url: '/',
  thread: null,
  category: 'test',
  silent: false,
}

/**
 * Web Push (VISION §6.5): browser and installed-PWA subscriptions for the calling participant, and server-side delivery
 * with the aes128gcm encryption of RFC 8291 and the VAPID authorization of RFC 8292. It runs on Node, workerd and a
 * browser because it only uses `effect/crypto` and `effect/http`.
 *
 * The endpoint allowlist is an SSRF guard: a subscription URL is an outbound POST target, so it is checked when a
 * subscription arrives and again before every send.
 */
export const webPushPlugin = (options: WebPushOptions) =>
  definePlugin({
    id: 'web-push',
    version: '0.1.0',
    operations: pushOperations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'web-push', migrations })
      const store = makePushStore({ sql })
      const cryptoContext = yield* Layer.build(webPushCryptoLayer)
      const provided = yield* Effect.serviceOption(HttpClient.HttpClient)
      const http =
        options.http !== undefined
          ? Context.get(yield* Layer.build(options.http), HttpClient.HttpClient)
          : Option.isSome(provided)
            ? provided.value
            : Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient)
      const ttlSeconds = options.ttlSeconds ?? 86_400
      const subject = options.subject
      const resolve = options.resolveSecret

      /** The VAPID key, resolved per send so a rotated secret takes effect without a restart. */
      const vapid: Effect.Effect<Vapid, PushNotConfigured> = Effect.gen(function* () {
        if (resolve === undefined)
          return yield* new PushNotConfigured({
            message: 'web push has no secret resolver, so the VAPID key cannot be read',
            hint: `web-push runs inside \`notre serve\`, which resolves ${options.vapidKey}. ${secretHint(options.vapidKey)}`,
          })
        if (!/^(mailto:|https:\/\/)/.test(subject))
          return yield* new PushNotConfigured({
            message: `the VAPID subject "${subject}" is neither a mailto: nor an https: URL`,
            hint: "Set inbox.webPush.subject to the sender's contact: mailto:you@example.com, or an https: page about this installation.",
          })
        const raw = yield* resolve(options.vapidKey).pipe(
          Effect.mapError(
            error => new PushNotConfigured({ message: `${options.vapidKey} does not resolve: ${messageOf(error)}`, hint: secretHint(options.vapidKey) }),
          ),
        )
        const jwk = yield* decodeVapidJwk(raw).pipe(
          Effect.mapError(error => new PushNotConfigured({ message: `${options.vapidKey} is not a P-256 private JWK: ${messageOf(error)}`, hint: jwkHint })),
        )
        const publicKey = yield* WebPush.vapidPublicKey(jwk).pipe(Effect.mapError(error => new PushNotConfigured({ message: error.message, hint: error.hint })))

        return { jwk, publicKey }
      })

      /** One POST to one subscription: the encryption, the VAPID header and the outcome of the push service's answer. */
      const deliverOne = (input: {
        readonly subscription: PushSubscription
        readonly payload: PushPayload
        readonly vapid: Vapid
        readonly urgency: 'high' | 'normal'
      }): Effect.Effect<PushOutcome, PushStorageFailure> =>
        Effect.gen(function* () {
          const { subscription } = input
          const origin = endpointOrigin(subscription.endpoint)
          if (origin === undefined || !endpointAllowed({ endpoint: subscription.endpoint, allowed: options.allowedEndpoints })) {
            yield* Effect.logWarning('web push: a stored subscription’s endpoint is not allowed; nothing was sent', {
              origin: origin ?? 'unknown',
              subscriptionId: subscription.id,
              hint: 'Add its origin to inbox.webPush.allowedEndpoints, or remove it with push.unsubscribe.',
            })
            return 'failed'
          }

          const sealed = yield* Effect.exit(
            WebPush.encrypt({ plaintext: WebPushPayload.encode(input.payload), p256dh: subscription.p256dh, auth: subscription.auth }).pipe(
              Effect.provideContext(cryptoContext),
            ),
          )
          if (Exit.isFailure(sealed)) {
            yield* store.failed(subscription.id)
            yield* Effect.logWarning('web push: a subscription’s keys do not encrypt; re-enable push on that device', {
              origin,
              subscriptionId: subscription.id,
              hint: refusedHint,
            })
            return 'failed'
          }

          const now = yield* Clock.currentTimeMillis
          const authorization = yield* Effect.exit(
            WebPush.vapidAuthorization({
              jwk: input.vapid.jwk,
              audience: origin,
              subject,
              // VAPID allows at most 24 hours; half a day leaves room for clock skew on either side.
              expiresAt: Math.floor(now / 1_000) + 12 * 3_600,
            }).pipe(Effect.provideContext(cryptoContext)),
          )
          if (Exit.isFailure(authorization)) {
            yield* store.failed(subscription.id)
            yield* Effect.logWarning('web push: the VAPID authorization could not be signed; nothing was sent', {
              origin,
              subscriptionId: subscription.id,
              hint: jwkHint,
            })
            return 'failed'
          }

          const request = HttpClientRequest.post(subscription.endpoint).pipe(
            HttpClientRequest.setHeaders({
              authorization: authorization.value,
              'content-encoding': 'aes128gcm',
              'content-type': 'application/octet-stream',
              ttl: String(ttlSeconds),
              urgency: input.urgency,
            }),
            HttpClientRequest.bodyUint8Array(sealed.value),
          )

          return yield* Effect.gen(function* () {
            const response = yield* http.execute(request).pipe(Effect.timeout('10 seconds'), Effect.exit)
            if (Exit.isFailure(response)) {
              yield* store.failed(subscription.id)
              yield* Effect.annotateCurrentSpan({ status: 'unanswered' })
              yield* Effect.logWarning('web push: the push service did not answer; the row keeps a failure count', {
                origin,
                subscriptionId: subscription.id,
                hint: refusedHint,
              })
              return 'failed'
            }
            const status = response.value.status
            yield* Effect.annotateCurrentSpan({ status: String(status) })
            if (status >= 200 && status < 300) {
              yield* store.delivered(subscription.id)
              return 'delivered'
            }
            if (status === 404 || status === 410) {
              yield* store.removeById(subscription.id)
              yield* Effect.logDebug('web push: the push service dropped the subscription; the row is deleted', {
                origin,
                subscriptionId: subscription.id,
                hint: goneHint,
              })
              return 'gone'
            }
            yield* store.failed(subscription.id)
            yield* Effect.logWarning('web push: the push service refused the message', { origin, subscriptionId: subscription.id, status, hint: refusedHint })

            return 'failed'
          }).pipe(Effect.withSpan('push send', { attributes: { origin } }))
        })

      /**
       * Whether one device may get this event: the router answers for that device (its own rules and quiet hours, VISION
       * §6.29), asked in-process like the center's own review. The account answer already let `push` through, so a device
       * row can only narrow it. A router that is absent or cannot answer keeps the device, as the account allowed. It is
       * asked from the person's own installation (null for this one), never the caller's of the delivery: the router reads
       * a Participant under the asker's installation, so `alice` from another installation is never decided with the rules
       * of the `alice` who lives here (PR #82 review).
       */
      const deviceAllows = (input: {
        readonly participant: string
        readonly installation: string | null
        readonly event: DeliveredEvent
        readonly device: string
      }) =>
        NotificationRoutes.route({
          audience: { _tag: 'Participant', participant: input.participant },
          kind: input.event.kind,
          severity: input.event.severity,
          subject: { kind: input.event.subject.kind, id: input.event.subject.id },
          channels: ['push'],
          device: input.device,
        }).pipe(
          withInvocation({
            participant: input.installation === null ? { id: 'push', kind: 'service' } : { id: 'push', kind: 'service', installation: input.installation },
            scope: {},
            correlationId: `push:${input.device}`,
          }),
          Effect.provideService(CallerGrant, undefined),
          Effect.map(outcome =>
            outcome._tag !== 'Routed'
              ? true
              : outcome.recipients.some(recipient => recipient.channels.some(decision => decision.channel === 'push' && decision.decision === 'deliver')),
          ),
        )

      /**
       * Every subscription of one participant the router lets through, outbound, at most four at a time. `alsoUnder` names
       * other participants whose subscriptions carry this one's rows (the owner's own phones, D132); the router still
       * decides each of them as a device of `participant`, so the owner's rules and quiet hours hold on the phone too.
       */
      const pushToParticipant = (input: {
        readonly participant: string
        /** The participant's installation, null for this one: with the id, whose device rules decide each push. */
        readonly installation?: string | null | undefined
        readonly payload: PushPayload
        readonly urgency: 'high' | 'normal'
        readonly event?: DeliveredEvent | undefined
        readonly alsoUnder?: ReadonlyArray<string> | undefined
      }) =>
        Effect.gen(function* () {
          const configured = yield* vapid
          const own = yield* store.list(input.participant)
          const borrowed = yield* Effect.forEach(input.alsoUnder ?? [], store.list)
          const stored = [...own, ...borrowed.flat()]
          const event = input.event
          // Each subscription is one device: its id is the device a per-device rule or quiet window names.
          const subscriptions =
            event === undefined
              ? stored
              : yield* Effect.filter(
                  stored,
                  subscription => deviceAllows({ participant: input.participant, installation: input.installation ?? null, event, device: subscription.id }),
                  {
                    concurrency: 4,
                  },
                )
          if (subscriptions.length === 0) return
          yield* Effect.forEach(
            subscriptions,
            subscription => deliverOne({ subscription, payload: input.payload, vapid: configured, urgency: input.urgency }),
            { concurrency: 4, discard: true },
          )
        })

      /**
       * Whether an invitation's guest may still read the thread a row belongs to, asked as that guest (M53, D132). A guest
       * whose invitation was revoked keeps its subscription row, and a run it started may still ask it something; the thread
       * it lost stays at the server. Anything but a readable thread is a no, so a guest is never pushed on a doubt. A person
       * is not asked: their rows are pushed as before.
       */
      const guestReads = (participant: string, thread: string | null) =>
        !isGuestSubject(participant) || thread === null
          ? Effect.succeed(true)
          : Effect.flatMap(Effect.service(Kernel), kernel =>
              kernel.invokeEncoded('threads.get', { thread }).pipe(
                withInvocation({ participant: { id: participant, kind: 'human' }, scope: {}, correlationId: `push:${thread}` }),
                Effect.provideService(CallerGrant, undefined),
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
            )

      /**
       * The keys of the owner's own relay phones, for a row addressed to the owner (D132). The relay authenticates such a
       * phone as its own `did:key` with the owner's standing, so its subscription is filed under that key, and the owner's
       * rows are filed under the owner. The standing is read at each push rather than copied at subscribe time: a phone
       * whose standing was withdrawn, or that was revoked or expired, is not in the list, so a lost phone hears nothing
       * more of the owner's. Nothing for any other participant, and nothing when the relay is not loaded.
       */
      const ownerPhones = (participant: string): Effect.Effect<ReadonlyArray<string>, never, Kernel> =>
        options.owner === undefined || participant !== options.owner
          ? Effect.succeed([])
          : Effect.gen(function* () {
              const kernel = yield* Kernel
              const listed = yield* kernel
                .invokeEncoded('devices.list', {})
                .pipe(
                  withInvocation({ participant: { id: participant, kind: 'human' }, scope: {}, correlationId: 'push:owner-phones' }),
                  Effect.provideService(CallerGrant, undefined),
                  Effect.flatMap(decodeOwnerDevices),
                )
              const now = yield* Clock.currentTimeMillis

              return listed.devices
                .filter(
                  device =>
                    device.owner &&
                    (device.guest ?? null) === null &&
                    device.confirmedAt !== null &&
                    device.revokedAt === null &&
                    (device.expiresAt === null || device.expiresAt > now),
                )
                .map(device => device.did)
                .filter(did => did !== participant)
            }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

      return [
        contribute(notificationsDeliver).observe({
          name: 'push',
          tap: event => {
            if (event._tag !== 'Succeeded') return Effect.void
            const { item, notify, route } = event.input
            // The route decides where a notification goes, exactly like the desktop tap: a row that names `push`
            // is pushed even when its category left it out of the in-app badge.
            if (!notify || item.participant.kind !== 'human' || !route.channels.includes('push')) return Effect.void
            // Subscriptions are filed by participant id, made by people who live here: `alice` from another installation
            // has none of her own, and the ones under `alice` are the local namesake's devices (PR #82 review). Her row
            // pushes nothing rather than her title reaching someone else's phone; it stays in her inbox.
            if (item.participant.installation !== null) return Effect.void
            return guestReads(item.participant.id, item.thread).pipe(
              Effect.flatMap(reads =>
                reads
                  ? Effect.flatMap(ownerPhones(item.participant.id), alsoUnder =>
                      pushToParticipant({
                        participant: item.participant.id,
                        installation: item.participant.installation,
                        payload: WebPushPayload.ofItem({ item, route, event: event.input.event }),
                        urgency: interruptiveKinds.has(item.kind) ? 'high' : 'normal',
                        event: event.input.event,
                        alsoUnder,
                      }),
                    )
                  : Effect.void,
              ),
              Effect.asVoid,
              // A push is best effort: the row is already in the inbox, so a dead device never fails the send.
              Effect.catch(error =>
                Effect.logWarning('web push: an inbox row was not pushed; it is still in the inbox', {
                  error: messageOf(error),
                  hint: 'Run push.test to see which devices still receive, and re-enable push on one that stopped receiving in Settings → Notifications.',
                }),
              ),
            )
          },
        }),
        contribute(pushPublicKey).impl({
          name: 'vapid',
          strength: 'default',
          run: () => Effect.map(vapid, configured => ({ publicKey: configured.publicKey })),
        }),
        contribute(pushSubscribe).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const origin = endpointOrigin(input.endpoint)
              if (!endpointAllowed({ endpoint: input.endpoint, allowed: options.allowedEndpoints }))
                return yield* new PushEndpointNotAllowed({
                  origin: origin ?? 'unknown',
                  hint: `Add ${origin ?? 'the push service origin'} to inbox.webPush.allowedEndpoints, then subscribe again from Settings → Notifications.`,
                })
              yield* WebPush.validateSubscription(input.keys)
              const stored = yield* store.upsert({
                participant: invocation.participant.id,
                endpoint: input.endpoint,
                p256dh: input.keys.p256dh,
                auth: input.keys.auth,
                label: input.label ?? null,
              })
              if (isGuestSubject(invocation.participant.id)) {
                const others = (yield* store.list(invocation.participant.id)).filter(subscription => subscription.id !== stored.id)
                yield* Effect.forEach(others.slice(guestSubscriptionLimit - 1), subscription => store.removeById(subscription.id), { discard: true })
              }

              return viewOf(stored, input.endpoint)
            }),
        }),
        contribute(pushForget).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              if (!isGuestSubject(input.participant)) return { removed: 0 }
              const rows = yield* store.list(input.participant)
              yield* Effect.forEach(rows, subscription => store.removeById(subscription.id), { discard: true })

              return { removed: rows.length }
            }),
        }),
        contribute(pushList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const subscriptions = yield* store.list(invocation.participant.id)

              return { subscriptions: subscriptions.map(subscription => viewOf(subscription, input.endpoint)) }
            }),
        }),
        contribute(pushUnsubscribe).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation

              return { removed: yield* store.remove({ id: input.id, participant: invocation.participant.id }) }
            }),
        }),
        contribute(pushTest).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const configured = yield* vapid
              const subscriptions = yield* store.list(invocation.participant.id)
              const outcomes = yield* Effect.forEach(
                subscriptions,
                subscription => deliverOne({ subscription, payload: testPayload, vapid: configured, urgency: 'high' }),
                { concurrency: 4 },
              )

              return {
                delivered: outcomes.filter(outcome => outcome === 'delivered').length,
                gone: outcomes.filter(outcome => outcome === 'gone').length,
                failed: outcomes.filter(outcome => outcome === 'failed').length,
              }
            }).pipe(Effect.withSpan('push test')),
        }),
      ]
    }),
  })
