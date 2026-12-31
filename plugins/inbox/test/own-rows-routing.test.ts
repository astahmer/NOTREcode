import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { runsPlugin } from '@notrecode/runs'
import { type MentionObserver, notifyRoute, type RouteOutcome, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Layer, Queue, Schema, type Scope } from 'effect'
import { KeyAgreement, KeyFormat, SecureRandom, Signature } from 'effect/crypto'
import { type AttentionKind, notificationsDeliver } from '../src/contracts.ts'
import { routedDeliveryPolicy } from '../src/delivery-policy.ts'
import { makeInboxPlugin, notificationsSend, pushList, pushSubscribe, pushTest, webPushPlugin } from '../src/index.ts'
import { WebPush, webPushCryptoLayer } from '../src/web-push/crypto.ts'
import { alice, aliceRef, bob, bobRef, createThread, database, fixtureKinds, listInbox, send, startRun, takeUntil } from './harness.ts'
import { makePushStub, subscriptionInput } from './push-stub.ts'

/**
 * The rows the inbox makes itself (a mention, a reply in a discussion, a run that asks for approval) interrupt a person
 * through the same decision a published event does (PR #82 review): the router's quiet hours hold the desktop and the
 * phone while the row still lands, and each device's own rule decides that device's push.
 */

const testLayer = Layer.mergeAll(database, webPushCryptoLayer, NodeServices.layer)
const live = <A, E>(body: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof testLayer>>) => Effect.scoped(body).pipe(Effect.provide(testLayer))

/** A reply as a fixture writes it: Bob answers in a discussion Alice is in. */
const fixtureReply = defineOperation({
  id: 'fixture.reply',
  kind: 'mutation',
  description: 'A fixture reply in a discussion. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String, thread: Schema.String, text: Schema.String }),
  output: Schema.Struct({ id: Schema.String, thread: Schema.String, text: Schema.String }),
})

const writer = definePlugin({
  id: 'fixture-replies',
  version: '1.0.0',
  operations: [fixtureReply],
  setup: Effect.succeed([contribute(fixtureReply).impl({ name: 'fixture', run: input => Effect.succeed(input) })]),
})

const replies: MentionObserver = record =>
  whenLoaded(
    contribute(fixtureReply).observe({
      name: 'fixture-replies',
      tap: event =>
        event._tag === 'Succeeded'
          ? record({
              ...event.output,
              author: bobRef,
              onBehalfOf: null,
              title: 'bob mentioned you in a comment',
              anchor: { kind: 'toolCall', id: 'call-1' },
              discussion: [{ participant: aliceRef, title: 'bob replied to your comment' }],
            })
          : Effect.void,
    }),
  )

/** What the fake router reads and records: whether the account is quiet, the device a test makes quiet, every question asked. */
interface RouterState {
  accountQuiet: boolean
  quietDevice: string | undefined
  readonly asked: Array<RouteRequest>
}

/**
 * A router that answers like notification-routing does: in the account's quiet hours the desktop and push are held and
 * the in-app row delivers; asked for one device, the device named in `quietDevice` is held, as a phone's own rule would.
 * The recipient is the participant asked about, under the installation the question was asked from.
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
          Effect.map(Effect.service(CurrentInvocation), (invocation): RouteOutcome => {
            state.asked.push(request)
            if (request.audience._tag !== 'Participant') return { _tag: 'Routed', recipients: [] }
            const held = request.device === undefined ? state.accountQuiet : request.device === state.quietDevice
            const channels = request.channels ?? ['in-app', 'desktop', 'push']
            return {
              _tag: 'Routed',
              recipients: [
                {
                  participant: { id: request.audience.participant, kind: 'human', installation: invocation.participant.installation ?? null },
                  channels: channels.map(channel =>
                    held && channel !== 'in-app'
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
  const router: RouterState = { accountQuiet: false, quietDevice: undefined, asked: [] }
  const delivered = yield* Queue.unbounded<typeof notificationsDeliver.input.Type>()
  // Inline, so each delivery is seen with the route the inbox handed it.
  const capture = definePlugin({
    id: 'capture-delivery',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(notificationsDeliver).around({ name: 'capture', wrap: next => input => Effect.andThen(Queue.offer(delivered, input), next(input)) }),
    ]),
  })
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    runsPlugin(),
    fixtureKinds(),
    writer,
    makeInboxPlugin({ mentionObservers: [replies], deliveryPolicy: routedDeliveryPolicy }),
    fakeRouter(router),
    webPushPlugin({
      vapidKey: 'secret:VAPID',
      subject: 'mailto:notifications@notrecode.test',
      allowedEndpoints: [stub.origin],
      resolveSecret: () => Effect.succeed(JSON.stringify(vapidJwk)),
    }),
    capture,
  ])
  const subscribe = (path: string, label: string) => {
    stub.trust({ path, privateKey: device.privateKey, uaPublic, auth })
    return kernel.invoke(pushSubscribe, { ...subscriptionInput({ stubOrigin: stub.origin, path, uaPublic, auth }), label }).pipe(withInvocation(alice))
  }
  /** The delivery the inbox makes for Alice's row of this kind. */
  const deliveredFor = (kind: AttentionKind) =>
    takeUntil(Queue.take(delivered), input => input.item.participant.id === 'alice' && input.item.kind === kind).pipe(Effect.timeout('5 seconds'))

  return { kernel, stub, router, subscribe, deliveredFor }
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

/** What the pushes the row itself caused reached: a test push goes after the row's tap finished, so it arrived first. */
const pushedPaths = (fixture: Fixture, devices: number) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* fixture.kernel.invoke(pushTest, {}).pipe(withInvocation(alice)), { delivered: devices, gone: 0, failed: 0 })

    return fixture.stub.received.filter(entry => entry.payload?.category !== 'test').map(entry => entry.path)
  })

/** One way each kind of the inbox's own rows reaches Alice. */
const kinds: ReadonlyArray<{
  readonly kind: AttentionKind
  readonly routed: string
  readonly raise: (kernel: KernelShape, thread: string) => Effect.Effect<unknown, unknown>
}> = [
  {
    kind: 'mentioned',
    routed: 'inbox.mentioned',
    raise: (kernel, thread) => Effect.andThen(send(kernel, thread, 'starting context', bob), send(kernel, thread, '@alice please look', bob)),
  },
  {
    kind: 'replied',
    routed: 'inbox.replied',
    raise: (kernel, thread) => kernel.invoke(fixtureReply, { id: 'c-2', thread, text: 'a lock blocks the loop' }).pipe(withInvocation(bob)),
  },
  {
    kind: 'needsApproval',
    routed: 'inbox.needsApproval',
    raise: (kernel, thread) => startRun(kernel, { kind: 'fixture.approval', input: { label: 'ship' }, threadId: thread }),
  },
]

describe('the inbox’s own rows go through quiet hours and per-device rules (PR #82 review)', () => {
  for (const entry of kinds) {
    it.live(`${entry.kind}: the account’s quiet hours hold the desktop and the phone, and the row still lands`, () =>
      live(
        Effect.gen(function* () {
          const fixture = yield* setup
          const phone = yield* fixture.subscribe('/push/phone', 'iPhone · Safari')
          fixture.router.accountQuiet = true
          const thread = yield* createThread(fixture.kernel)
          yield* entry.raise(fixture.kernel, thread.id)

          const delivery = yield* fixture.deliveredFor(entry.kind)
          assert.deepStrictEqual(delivery.route.channels, ['inApp'], 'only the row the person reads later; no popup, no push')
          const asked = fixture.router.asked.find(request => request.device === undefined && request.kind === entry.routed)
          assert.deepInclude(asked, { audience: { _tag: 'Participant', participant: 'alice' } }, 'the router is asked about this person and this kind')
          assert.deepStrictEqual(
            (yield* listInbox(fixture.kernel, {}, alice)).items.filter(item => item.kind === entry.kind).map(item => item.status),
            ['unread'],
          )
          assert.deepStrictEqual(yield* pushedPaths(fixture, 1), [], 'the phone heard nothing during quiet hours')
          yield* awaitDelivered(fixture, phone.id)
        }),
      ),
    )

    it.live(`${entry.kind}: a device whose own rule holds push is skipped while the other device gets it`, () =>
      live(
        Effect.gen(function* () {
          const fixture = yield* setup
          const phone = yield* fixture.subscribe('/push/phone', 'iPhone · Safari')
          const laptop = yield* fixture.subscribe('/push/laptop', 'Linux · Chrome')
          fixture.router.quietDevice = phone.id
          const thread = yield* createThread(fixture.kernel)
          yield* entry.raise(fixture.kernel, thread.id)

          const delivery = yield* fixture.deliveredFor(entry.kind)
          assert.include(delivery.route.channels, 'push')
          assert.strictEqual(delivery.event?.kind, entry.routed, 'the push asks each device about the same kind')
          yield* awaitDelivered(fixture, laptop.id)
          assert.deepStrictEqual(yield* pushedPaths(fixture, 2), ['/push/laptop'])
          const perDevice = fixture.router.asked.filter(request => request.device !== undefined && request.kind === entry.routed)
          assert.sameMembers(
            perDevice.map(request => request.device),
            [phone.id, laptop.id],
          )
        }),
      ),
    )
  }

  it.live('an approval is held by quiet hours like any other row: no decision lets it break through', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup
        fixture.router.accountQuiet = true
        const thread = yield* createThread(fixture.kernel)
        yield* startRun(fixture.kernel, { kind: 'fixture.approval', input: { label: 'ship' }, threadId: thread.id })

        yield* fixture.deliveredFor('needsApproval')
        const asked = fixture.router.asked.find(request => request.kind === 'inbox.needsApproval' && request.audience._tag === 'Participant')
        assert.isDefined(asked, 'the router decides an approval too')
        // The router's default breakthrough is `blocking`: an approval asked as blocking would interrupt quiet hours.
        assert.notStrictEqual(asked?.severity, 'blocking')
      }),
    ),
  )

  it.live('a row for alice from another installation never reaches the devices the local alice subscribed', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup
        const phone = yield* fixture.subscribe('/push/phone', 'iPhone · Safari')
        // Push subscriptions are filed by participant id, the local alice's: alice@B has none here, so her row pushes nothing.
        yield* fixture.kernel
          .invoke(notificationsSend, { participant: { ...aliceRef, installation: 'did:key:zInstallationB' }, title: 'for alice@B', body: 'hers' })
          .pipe(withInvocation(bob))
        const federated = yield* fixture.deliveredFor('notification')
        assert.strictEqual(federated.item.participant.installation, 'did:key:zInstallationB')
        yield* fixture.kernel.invoke(notificationsSend, { participant: aliceRef, title: 'for the local alice', body: 'hers' }).pipe(withInvocation(bob))
        yield* fixture.deliveredFor('notification')
        yield* awaitDelivered(fixture, phone.id)

        assert.deepStrictEqual(yield* pushedPaths(fixture, 1), ['/push/phone'], 'one push: the local alice’s own row')
        assert.deepStrictEqual(
          fixture.stub.received.filter(entry => entry.payload?.category !== 'test').map(entry => entry.payload?.title),
          ['for the local alice'],
        )
      }),
    ),
  )
})
