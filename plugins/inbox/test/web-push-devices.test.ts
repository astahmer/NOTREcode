import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { NotificationKinds, notifyPublish, notifyRoute, type RouteOutcome, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Layer, Schema, type Scope } from 'effect'
import { KeyAgreement, KeyFormat, SecureRandom, Signature } from 'effect/crypto'
import { notificationsSend } from '../src/contracts.ts'
import { routedDeliveryPolicy } from '../src/delivery-policy.ts'
import { makeInboxPlugin, pushList, pushSubscribe, pushTest, webPushPlugin } from '../src/index.ts'
import { WebPush, webPushCryptoLayer } from '../src/web-push/crypto.ts'
import { alice, aliceRef, database } from './harness.ts'
import { makePushStub, subscriptionInput } from './push-stub.ts'

const testLayer = Layer.mergeAll(database, webPushCryptoLayer, NodeServices.layer)
const live = <A, E>(body: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof testLayer>>) => Effect.scoped(body).pipe(Effect.provide(testLayer))

const kind = NotificationKinds.define({
  id: 'fixture.access',
  title: 'A browser asks to sign in',
  version: 1,
  producer: 'fixture',
  severity: 'blocking',
  payload: Schema.String,
})

/** A center event shaped like web-auth's access request: the subject id is the request id, the label its match code. */
const accessEvent = {
  schemaVersion: 1,
  eventId: 'web.access-request:req-7f3a',
  producer: kind.producer,
  kind: kind.id,
  kindVersion: kind.version,
  severity: kind.severity,
  occurredAt: 1,
  audience: { _tag: 'Participant', participant: 'alice' },
  subject: { kind: 'web.access-request', id: 'req-7f3a', label: 'K7Q2' },
  title: 'A browser asks to sign in',
  body: 'Chrome on Linux at 10.0.0.7 wants a session',
  payload: 'token-9c1d',
  actions: [],
  groupKey: 'access',
} satisfies typeof notifyPublish.input.Type

/** What the fake router reads and records: the device a test makes quiet, and every question it was asked. */
interface RouterState {
  quiet: string | undefined
  readonly asked: Array<RouteRequest>
}

/**
 * A router that answers like notification-routing does, with one twist the test controls: the device named in `quiet`
 * gets push suppressed, the way a phone's own quiet hours would. Every question is recorded, so a test sees what was asked.
 */
const fakeRouter = (state: RouterState) =>
  definePlugin({
    id: 'fake-router',
    version: '0.0.0',
    operations: [notifyRoute],
    setup: Effect.succeed([
      contribute(notifyRoute).impl({
        name: 'fake',
        strength: 'default',
        run: request =>
          Effect.sync((): RouteOutcome => {
            state.asked.push(request)
            const channels = request.channels ?? ['in-app', 'push']
            return {
              _tag: 'Routed',
              recipients: [
                {
                  participant: { id: 'alice', kind: 'human', installation: null },
                  channels: channels.map(channel =>
                    request.device !== undefined && request.device === state.quiet
                      ? { channel, decision: 'suppress', reason: 'quiet-hours' }
                      : { channel, decision: 'deliver', reason: 'default' },
                  ),
                },
              ],
            }
          }),
      }),
    ]),
  })

const setup = Effect.gen(function* () {
  const signatures = yield* Signature.Signature
  const agreement = yield* KeyAgreement.KeyAgreement
  const random = yield* SecureRandom.SecureRandom
  const vapidPair = yield* signatures.generateKeyPair(Signature.ecdsaP256)
  const vapidJwk = yield* KeyFormat.encode(KeyFormat.jwk, vapidPair.privateKey)
  const publicKey = yield* WebPush.vapidPublicKey(vapidJwk)
  const device = yield* agreement.generateKeyPair(KeyAgreement.ecdhP256)
  const uaPublic = yield* KeyAgreement.toBytes(device.publicKey)
  const auth = yield* random.randomBytes(16)
  const stub = yield* makePushStub({ vapidPublicKey: publicKey })
  const router: RouterState = { quiet: undefined, asked: [] }
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    runsPlugin(),
    makeInboxPlugin({ notificationKinds: [{ kind, owner: aliceRef }], deliveryPolicy: routedDeliveryPolicy }),
    fakeRouter(router),
    webPushPlugin({
      vapidKey: 'secret:VAPID',
      subject: 'mailto:notifications@notrecode.test',
      allowedEndpoints: [stub.origin],
      resolveSecret: () => Effect.succeed(JSON.stringify(vapidJwk)),
    }),
  ])
  const subscribe = (path: string, label: string) => {
    stub.trust({ path, privateKey: device.privateKey, uaPublic, auth })
    return kernel.invoke(pushSubscribe, { ...subscriptionInput({ stubOrigin: stub.origin, path, uaPublic, auth }), label }).pipe(withInvocation(alice))
  }

  return { kernel, stub, router, subscribe }
})

type Fixture = Effect.Success<typeof setup>

/** Waits until one device recorded a delivery, so the test never tears storage down under the detached tap. */
const awaitDelivered = (fixture: Fixture, id: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 2_000; attempt++) {
      const listed = yield* fixture.kernel.invoke(pushList, {}).pipe(withInvocation(alice))
      if ((listed.subscriptions.find(subscription => subscription.id === id)?.lastDeliveredAt ?? null) !== null) return
      yield* Effect.yieldNow
    }
    assert.fail(`device ${id} never recorded a delivery`)
  })

describe('phone push carries no body, payload, request id or token', () => {
  it.live('an inbox row pushes its title and never its body', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup
        yield* fixture.subscribe('/push/phone', 'iPhone · Safari')
        yield* fixture.kernel.invoke(notificationsSend, { participant: aliceRef, title: 'Build done', body: 'All green on main' }).pipe(withInvocation(alice))

        const received = yield* fixture.stub.next
        assert.strictEqual(received.status, 201, received.problem)
        assert.strictEqual(received.payload?.title, 'Build done')
        assert.notInclude(received.raw ?? '', 'All green', 'the body never travels through the push service')
        assert.isFalse(Object.hasOwn(JSON.parse(received.raw ?? '{}'), 'body'))
      }),
    ),
  )

  it.live('a center event pushes its title and subject label only, like the desktop notifier', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup
        const phone = yield* fixture.subscribe('/push/phone', 'iPhone · Safari')
        assert.strictEqual((yield* fixture.kernel.invoke(notifyPublish, accessEvent).pipe(withInvocation(alice)))._tag, 'Accepted')

        const received = yield* fixture.stub.next
        assert.strictEqual(received.status, 201, received.problem)
        assert.strictEqual(received.payload?.title, 'A browser asks to sign in')
        assert.strictEqual(received.payload?.label, 'K7Q2', 'the match code a person compares, as on the desktop')
        const raw = received.raw ?? ''
        assert.notInclude(raw, 'req-7f3a', 'no request id')
        assert.notInclude(raw, 'token-9c1d', 'no payload or token')
        assert.notInclude(raw, '10.0.0.7', 'no body')
        yield* awaitDelivered(fixture, phone.id)
      }),
    ),
  )
})

describe('per-device push routing', () => {
  it.live('a device whose own rule suppresses push is skipped; the other device still gets it', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup
        const phone = yield* fixture.subscribe('/push/phone', 'iPhone · Safari')
        const laptop = yield* fixture.subscribe('/push/laptop', 'Linux · Chrome')
        fixture.router.quiet = phone.id

        assert.strictEqual((yield* fixture.kernel.invoke(notifyPublish, accessEvent).pipe(withInvocation(alice)))._tag, 'Accepted')
        yield* awaitDelivered(fixture, laptop.id)
        // A test push is sent after the event's tap finished, so anything the tap sent arrived before it.
        assert.deepStrictEqual(yield* fixture.kernel.invoke(pushTest, {}).pipe(withInvocation(alice)), { delivered: 2, gone: 0, failed: 0 })

        const fromEvent = fixture.stub.received.filter(entry => entry.payload?.category !== 'test')
        assert.deepStrictEqual(
          fromEvent.map(entry => entry.path),
          ['/push/laptop'],
        )
        const perDevice = fixture.router.asked.filter(request => request.device !== undefined)
        assert.sameMembers(
          perDevice.map(request => request.device),
          [phone.id, laptop.id],
        )
        assert.isTrue(perDevice.every(request => request.channels?.join() === 'push' && request.subject.id === 'req-7f3a'))
      }),
    ),
  )

  it.live('push.list marks the row whose endpoint the browser holds as this device, and never returns the endpoint', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup
        yield* fixture.subscribe('/push/phone', 'iPhone · Safari')
        const laptop = yield* fixture.subscribe('/push/laptop', 'Linux · Chrome')
        const endpoint = `${fixture.stub.origin}/push/laptop`

        const listed = yield* fixture.kernel.invoke(pushList, { endpoint }).pipe(withInvocation(alice))
        // Newest first by creation time: two subscriptions made in the same millisecond tie, so compare as a set.
        assert.deepStrictEqual(listed.subscriptions.map(subscription => [subscription.label, subscription.thisDevice ?? false]).toSorted(), [
          ['Linux · Chrome', true],
          ['iPhone · Safari', false],
        ])
        assert.notInclude(JSON.stringify(listed), '/push/', 'the capability URL stays on the server')
        assert.strictEqual(listed.subscriptions.find(subscription => subscription.thisDevice === true)?.id, laptop.id)
        const plain = yield* fixture.kernel.invoke(pushList, {}).pipe(withInvocation(alice))
        assert.isTrue(plain.subscriptions.every(subscription => subscription.thisDevice !== true))
      }),
    ),
  )
})
