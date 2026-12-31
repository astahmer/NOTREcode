import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { InvalidSubscription } from './crypto.ts'

/**
 * A subscription as the browser and Settings see it. The endpoint is a capability URL: whoever holds it can push to that
 * device, and the keys are the device's private conversation, so neither ever leaves the server. `origin` is enough to
 * tell two devices apart in a list.
 */
export const PushSubscriptionView = Schema.Struct({
  id: Schema.String,
  origin: Schema.String,
  label: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
  lastDeliveredAt: Schema.NullOr(Schema.Int),
  /** Consecutive deliveries the push service refused; a 404/410 deletes the row instead. */
  failures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * True on the row whose endpoint the asking browser holds (`push.list { endpoint }`): how Settings tells "this phone"
   * from the person's other devices without the server ever handing an endpoint back.
   */
  thisDevice: Schema.optionalKey(Schema.Boolean),
})
export type PushSubscriptionView = typeof PushSubscriptionView.Type

/** The VAPID key is missing or unusable: nothing can be sent until the secret is there. */
export class PushNotConfigured extends Schema.TaggedError<PushNotConfigured>()('PushNotConfigured', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The endpoint is not a browser push service and not in `inbox.webPush.allowedEndpoints`: refused before any request. */
export class PushEndpointNotAllowed extends Schema.TaggedError<PushEndpointNotAllowed>()('PushEndpointNotAllowed', {
  origin: Schema.String,
  hint: Schema.String,
}) {}

export class PushStorageFailure extends Schema.TaggedError<PushStorageFailure>()('PushStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const SubscriptionKeys = Schema.Struct({
  /** The device's public key: base64url, uncompressed P-256 point. */
  p256dh: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  /** The 16-byte auth secret, base64url. */
  auth: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64)),
})

const Label = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80)))

/**
 * The four calls a page makes to turn push on and off for itself. `guest` too (M53, D132): a phone paired from an
 * invitation calls as that invitation's guest under the `@guest` ceiling, and subscribes its own device the way a served
 * page does. Every one of them reads or writes only the caller's own rows, so a guest reaches nobody else's devices.
 */
export const pushPublicKey = defineOperation({
  id: 'push.publicKey',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    'The VAPID application server key this installation signs pushes with, as base64url (the browser passes its bytes as `applicationServerKey` when it subscribes).',
  input: Schema.Struct({}),
  output: Schema.Struct({ publicKey: Schema.String }),
  error: PushNotConfigured,
})

export const pushSubscribe = defineOperation({
  id: 'push.subscribe',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Store the calling participant’s browser push subscription (from `PushManager.subscribe`); re-subscribing to the same endpoint updates it. Only browser push services and configured origins are accepted. Runs only when the person asked to turn push on for this device.',
  input: Schema.Struct({ endpoint: Schema.String.check(Schema.isMaxLength(2_000)), keys: SubscriptionKeys, label: Label }),
  output: PushSubscriptionView,
  error: Schema.Union([PushEndpointNotAllowed, InvalidSubscription, PushStorageFailure]),
})

export const pushList = defineOperation({
  id: 'push.list',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    'The calling participant’s push subscriptions: device origin, label, when it last received a push and how many deliveries it refused. Never the endpoint or keys. Pass the endpoint this browser holds to have its row marked `thisDevice`.',
  input: Schema.Struct({ endpoint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))) }),
  output: Schema.Struct({ subscriptions: Schema.Array(PushSubscriptionView) }),
  error: PushStorageFailure,
})

export const pushUnsubscribe = defineOperation({
  id: 'push.unsubscribe',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description: 'Remove one of the calling participant’s push subscriptions (the browser’s `unsubscribe` already happened). Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: PushStorageFailure,
})

const PushTestResult = Schema.Struct({
  delivered: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Subscriptions the push service reported gone (404/410); they are deleted. */
  gone: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  failed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
type PushTestResult = typeof PushTestResult.Type

export const pushTest = defineOperation({
  id: 'push.test',
  kind: 'mutation',
  description:
    'Send a "notrecode test" push to every subscription of the calling participant and report how many arrived, were gone (404/410, deleted) or failed. Runs only when the person asked to test push notifications.',
  input: Schema.Struct({}),
  output: PushTestResult,
  error: Schema.Union([PushNotConfigured, PushStorageFailure]),
})

/**
 * Internal (M53, D132): an invitation guest's phone is gone (revoked, its invitation revoked, or run out), so the push
 * subscriptions it filed under that guest go too, rather than staying in the owner's database for a device nobody may
 * reach. Only a guest's rows: a person's devices are theirs to remove. In-process only, never a tool.
 */
export const pushForget = defineOperation({
  id: 'push.forget',
  kind: 'mutation',
  description: 'In-process: delete every push subscription of one invitation guest whose phone is gone. Never a person’s.',
  input: Schema.Struct({ participant: Schema.String.check(Schema.isMaxLength(200)) }),
  output: Schema.Struct({ removed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  error: PushStorageFailure,
})

export const pushOperations = [pushPublicKey, pushSubscribe, pushList, pushUnsubscribe, pushTest, pushForget] as const
