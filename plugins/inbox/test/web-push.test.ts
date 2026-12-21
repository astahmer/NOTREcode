import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { withInvocation } from '@notrecode/kernel/invocation'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Layer, Schema, type Scope } from 'effect'
import { KeyAgreement, KeyFormat, SecureRandom, Signature } from 'effect/crypto'
import { inboxPlugin, makeInboxPlugin, pushList, pushPublicKey, pushSubscribe, pushTest, pushUnsubscribe, webPushPlugin } from '../src/index.ts'
import type { NotificationCategory } from '../src/contracts.ts'
import { notificationsSend } from '../src/contracts.ts'
import { WebPush, webPushCryptoLayer } from '../src/web-push/crypto.ts'
import { endpointAllowed } from '../src/web-push/endpoints.ts'
import { pushSettingsSection } from '../src/ui-metadata.ts'
import { WebPushPayload } from '../src/web-push/plugin.ts'
import { human } from '@notrecode/kernel-test/invocation'
import { alice, aliceRef, bob, database } from './harness.ts'
import { makePushStub, subscriptionInput } from './push-stub.ts'

const testLayer = Layer.mergeAll(database, webPushCryptoLayer, NodeServices.layer)
const live = <A, E>(body: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof testLayer>>) => Effect.scoped(body).pipe(Effect.provide(testLayer))

/** The payload the service worker receives; decoding it here is what proves the stub decrypted real JSON. */
const ReceivedPayload = Schema.Struct({
  title: Schema.String,
  label: Schema.NullOr(Schema.String),
  tag: Schema.String,
  url: Schema.String,
  thread: Schema.NullOr(Schema.String),
  category: Schema.String,
  silent: Schema.Boolean,
})

/**
 * One kernel with the web-push plugin against a real local push service. Keys are generated per test with WebCrypto, so
 * nothing secret lives in the test; the VAPID JWK only ever travels through the secret resolver.
 */
const setup = (options: { readonly secret?: boolean; readonly categories?: ReadonlyArray<NotificationCategory> } = {}) =>
  Effect.gen(function* () {
    const signatures = yield* Signature.Signature
    const agreement = yield* KeyAgreement.KeyAgreement
    const random = yield* SecureRandom.SecureRandom
    const vapidPair = yield* signatures.generateKeyPair(Signature.ecdsaP256)
    const vapidJwk = yield* KeyFormat.encode(KeyFormat.jwk, vapidPair.privateKey)
    const publicKey = yield* WebPush.vapidPublicKey(vapidJwk)
    // A subscription's device keys: the UA private key stays here so the stub can decrypt what the plugin encrypts.
    const device = yield* agreement.generateKeyPair(KeyAgreement.ecdhP256)
    const uaPublic = yield* KeyAgreement.toBytes(device.publicKey)
    const auth = yield* random.randomBytes(16)
    const stub = yield* makePushStub({ vapidPublicKey: publicKey })
    const resolveSecret = (ref: string) =>
      options.secret === false
        ? Effect.fail(new Error(`${ref} is not set in this process`))
        : ref === 'secret:VAPID'
          ? Effect.succeed(JSON.stringify(vapidJwk))
          : Effect.fail(new Error(`${ref} is not a secret this test knows`))
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      runsPlugin(),
      options.categories === undefined ? inboxPlugin : makeInboxPlugin({ categories: options.categories }),
      webPushPlugin({
        vapidKey: 'secret:VAPID',
        subject: 'mailto:notifications@notrecode.test',
        allowedEndpoints: [stub.origin],
        resolveSecret,
      }),
    ])

    return { kernel, stub, device, uaPublic, auth, publicKey }
  })

type Fixture = Effect.Success<ReturnType<typeof setup>>

const subscribe = (fixture: Fixture, input: { readonly path: string; readonly label?: string }, as: typeof alice = alice) => {
  fixture.stub.trust({ path: input.path, privateKey: fixture.device.privateKey, uaPublic: fixture.uaPublic, auth: fixture.auth })
  const subscription = subscriptionInput({
    stubOrigin: fixture.stub.origin,
    path: input.path,
    uaPublic: fixture.uaPublic,
    auth: fixture.auth,
  })
  const request = input.label === undefined ? subscription : { ...subscription, label: input.label }
  return fixture.kernel.invoke(pushSubscribe, request).pipe(withInvocation(as))
}

const list = (kernel: Fixture['kernel'], as: typeof alice = alice) => kernel.invoke(pushList, {}).pipe(withInvocation(as))

const testPush = (kernel: Fixture['kernel'], as: typeof alice = alice) => kernel.invoke(pushTest, {}).pipe(withInvocation(as))

const lastReceived = (stub: Fixture['stub']) => stub.received[stub.received.length - 1]

/**
 * Waits until the delivery tap finished writing its row, so the test never tears the database down under a detached
 * tap (the assertion it enables is also stronger: the push was recorded, not only accepted by the stub).
 */
const awaitDelivery = (kernel: Fixture['kernel'], as: typeof alice = alice) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1_000; attempt++) {
      const listed = yield* list(kernel, as)
      if ((listed.subscriptions[0]?.lastDeliveredAt ?? null) !== null) return listed
      yield* Effect.yieldNow
    }
    return yield* list(kernel, as)
  })

describe('push endpoint allowlist (SSRF guard)', () => {
  it('accepts https to a browser push service, refuses http to it, and refuses an arbitrary host', () => {
    assert.isTrue(endpointAllowed({ endpoint: 'https://fcm.googleapis.com/wp/abc' }))
    assert.isTrue(endpointAllowed({ endpoint: 'https://push.services.mozilla.com/xyz' }))
    assert.isFalse(endpointAllowed({ endpoint: 'http://fcm.googleapis.com/wp/abc' }))
    assert.isFalse(endpointAllowed({ endpoint: 'https://169.254.169.254/latest/meta-data' }))
    assert.isFalse(endpointAllowed({ endpoint: 'https://fcm.googleapis.com.evil.example/x' }))
    assert.isFalse(endpointAllowed({ endpoint: 'not a url' }))
  })

  it('accepts an origin the installation lists, on any scheme', () => {
    assert.isTrue(endpointAllowed({ endpoint: 'http://127.0.0.1:1234/push/1', allowed: ['http://127.0.0.1:1234'] }))
    assert.isTrue(endpointAllowed({ endpoint: 'http://127.0.0.1:1234/push/1', allowed: ['http://127.0.0.1:1234/'] }))
    assert.isFalse(endpointAllowed({ endpoint: 'http://127.0.0.1:1234/push/1' }))
    assert.isFalse(endpointAllowed({ endpoint: 'http://127.0.0.1:1234/push/1', allowed: ['http://127.0.0.1:9999'] }))
  })
})

describe('push payload', () => {
  it.effect('clips a long notification so one aes128gcm record carries the whole JSON', () =>
    Effect.gen(function* () {
      const encoded = WebPushPayload.encode({
        title: 'A'.repeat(200),
        label: 'x'.repeat(5_000),
        tag: 'row-1',
        url: '/threads/1',
        thread: 'thread-1',
        category: 'notification',
        silent: false,
      })
      assert.isAtMost(encoded.length, 3_993)
      const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ReceivedPayload))(new TextDecoder().decode(encoded))
      assert.strictEqual(decoded.title, 'A'.repeat(200), 'the title survives, the label gives way')
      assert.isAbove(decoded.label?.length ?? 0, 3_000)
      assert.strictEqual(decoded.tag, 'row-1')
    }),
  )
})

describe('web push subscriptions and delivery against a local push service', () => {
  it.live('push.publicKey is the configured VAPID point, and a missing secret is a configuration error with a hint', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup()
        assert.strictEqual((yield* fixture.kernel.invoke(pushPublicKey, {})).publicKey, fixture.publicKey, 'the key the browser gets as applicationServerKey')

        const unconfigured = yield* setup({ secret: false })
        const error = yield* Effect.flip(unconfigured.kernel.invoke(pushPublicKey, {}))
        assert.strictEqual(error._tag, 'PushNotConfigured')
        assert.include(error.hint, 'NOTRECODE_SECRET_VAPID')
      }),
    ),
  )

  it.live('a subscription is stored per participant, listed without its endpoint or keys, and moves with a re-subscribe', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup()
        const stored = yield* subscribe(fixture, { path: '/push/alice-phone', label: 'alice phone' })
        assert.strictEqual(stored.origin, fixture.stub.origin)
        assert.strictEqual(stored.label, 'alice phone')
        assert.isFalse('endpoint' in stored, 'the view never carries the capability URL')
        assert.isFalse('keys' in stored, 'the view never carries the subscription keys')
        assert.isNull(stored.lastDeliveredAt)
        assert.strictEqual(stored.failures, 0)

        assert.deepStrictEqual(
          (yield* list(fixture.kernel, alice)).subscriptions.map(subscription => subscription.id),
          [stored.id],
        )
        assert.deepStrictEqual((yield* list(fixture.kernel, bob)).subscriptions, [])

        // The same endpoint from another participant takes the row over: a browser has one subscription per service.
        const moved = yield* subscribe(fixture, { path: '/push/alice-phone', label: 'bob laptop' }, bob)
        assert.strictEqual(moved.id, stored.id)
        assert.deepStrictEqual((yield* list(fixture.kernel, alice)).subscriptions, [])
        assert.deepStrictEqual(
          (yield* list(fixture.kernel, bob)).subscriptions.map(subscription => subscription.label),
          ['bob laptop'],
        )

        // Unsubscribing is scoped to the caller: alice cannot remove bob's subscription.
        assert.deepStrictEqual(yield* fixture.kernel.invoke(pushUnsubscribe, { id: moved.id }).pipe(withInvocation(alice)), { removed: false })
        assert.deepStrictEqual(yield* fixture.kernel.invoke(pushUnsubscribe, { id: moved.id }).pipe(withInvocation(bob)), { removed: true })
        assert.deepStrictEqual((yield* list(fixture.kernel, bob)).subscriptions, [])
      }),
    ),
  )

  it.live('a guest keeps a handful of devices: an anyone link’s stranger cannot pile up rows, while a person keeps every device', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup()
        const guest = human('guest:inv_open:7')
        const paths = Array.from({ length: 8 }, (_, index) => `/push/guest-${index}`)
        const ids: Array<string> = []
        for (const path of paths) ids.push((yield* subscribe(fixture, { path, label: path }, guest)).id)
        const kept = (yield* list(fixture.kernel, guest)).subscriptions.map(subscription => subscription.id)
        assert.lengthOf(kept, 5, 'an invitation guest holds at most five subscriptions')
        assert.include(kept, ids[ids.length - 1], 'the one just subscribed always stays')

        for (const path of paths) yield* subscribe(fixture, { path: `${path}-alice`, label: path }, alice)
        assert.lengthOf((yield* list(fixture.kernel, alice)).subscriptions, 8, 'a person’s own devices are never trimmed')
      }),
    ),
  )

  it.live('a subscription whose endpoint is not a push service is refused and nothing is stored', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup()
        const error = yield* Effect.flip(
          fixture.kernel
            .invoke(pushSubscribe, {
              endpoint: 'https://evil.example/x',
              keys: subscriptionInput({ stubOrigin: '', path: '/push/x', uaPublic: fixture.uaPublic, auth: fixture.auth }).keys,
            })
            .pipe(withInvocation(alice)),
        )
        assert.strictEqual(error._tag, 'PushEndpointNotAllowed')
        if (error._tag !== 'PushEndpointNotAllowed') throw new Error('unreachable')
        assert.strictEqual(error.origin, 'https://evil.example')
        assert.include(error.hint, 'inbox.webPush.allowedEndpoints')
        assert.deepStrictEqual((yield* list(fixture.kernel, alice)).subscriptions, [])
      }),
    ),
  )

  it.live('push.test delivers an encrypted, VAPID-signed payload the push service decrypts', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup()
        yield* subscribe(fixture, { path: '/push/alice-1', label: 'alice phone' })

        const result = yield* testPush(fixture.kernel, alice)
        assert.deepStrictEqual(result, { delivered: 1, gone: 0, failed: 0 })

        const received = lastReceived(fixture.stub)
        assert.isDefined(received)
        assert.strictEqual(received?.status, 201, received?.problem)
        assert.strictEqual(received?.audience, fixture.stub.origin, 'the JWT aud is the push service origin')
        assert.strictEqual(received?.subject, 'mailto:notifications@notrecode.test')
        assert.strictEqual(received?.contentEncoding, 'aes128gcm')
        assert.strictEqual(received?.contentType, 'application/octet-stream')
        assert.strictEqual(received?.ttl, '86400')
        assert.strictEqual(received?.urgency, 'high')

        const payload = yield* Schema.decodeUnknownEffect(ReceivedPayload)(received?.payload)
        assert.deepStrictEqual(payload, {
          title: 'notrecode test',
          label: null,
          tag: 'push-test',
          url: '/',
          thread: null,
          category: 'test',
          silent: false,
        })

        const listed = yield* list(fixture.kernel, alice)
        assert.isNotNull(listed.subscriptions[0]?.lastDeliveredAt ?? null)
        assert.strictEqual(listed.subscriptions[0]?.failures, 0)
      }),
    ),
  )

  it.live('a notification the route sends to push reaches the subscribed device with its category and silent flag', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup()
        yield* subscribe(fixture, { path: '/push/alice-1', label: 'alice phone' })

        const sent = yield* fixture.kernel
          .invoke(notificationsSend, { participant: aliceRef, title: 'Build done', body: 'All green' })
          .pipe(withInvocation(alice))
        assert.strictEqual(sent.status, 'unread')

        // The push tap is detached from the send, so the stub's next arrival is what the test waits on.
        const pushed = yield* Schema.decodeUnknownEffect(ReceivedPayload)((yield* fixture.stub.next).payload)
        assert.deepStrictEqual(pushed, {
          title: 'Build done',
          label: null,
          tag: sent.id,
          url: '/',
          thread: null,
          category: 'notification',
          silent: false,
        })
        const listed = yield* awaitDelivery(fixture.kernel)
        assert.isNotNull(listed.subscriptions[0]?.lastDeliveredAt ?? null)
      }),
    ),
  )

  it.live('a category that leaves push out sends nothing, while the row is still recorded', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ categories: [{ id: 'notification', title: 'Muted', kinds: ['notification'], channels: ['inApp'], sound: null }] })
        yield* subscribe(fixture, { path: '/push/alice-1', label: 'alice phone' })

        const sent = yield* fixture.kernel.invoke(notificationsSend, { participant: aliceRef, title: 'Quiet', body: 'no push' }).pipe(withInvocation(alice))
        assert.strictEqual(sent.status, 'unread')

        // The row is recorded, but the route names only `inApp`: the tap still runs and sends nothing. A later
        // push.test is the only request on the stub, which is the fact a sleep would only guess at.
        assert.deepStrictEqual(yield* testPush(fixture.kernel, alice), { delivered: 1, gone: 0, failed: 0 })
        assert.strictEqual(fixture.stub.received.length, 1, 'only the push.test request arrived')
        assert.strictEqual(fixture.stub.received[0]?.payload?.title, 'notrecode test')
      }),
    ),
  )

  it.live('a subscription the push service reports gone (410) is deleted by push.test and dropped from push.list', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup()
        yield* subscribe(fixture, { path: '/gone/1' })

        assert.deepStrictEqual(yield* testPush(fixture.kernel, alice), { delivered: 0, gone: 1, failed: 0 })
        assert.strictEqual(lastReceived(fixture.stub)?.status, 410)
        assert.deepStrictEqual((yield* list(fixture.kernel, alice)).subscriptions, [])
      }),
    ),
  )
})

describe('Settings › Notifications', () => {
  it('is an island, not a frame: it needs the page’s own Notification and service worker', () => {
    assert.deepStrictEqual(pushSettingsSection, {
      _tag: 'SettingsSection',
      plugin: 'web-push',
      id: 'web-push.settings',
      title: 'Notifications',
      group: 'plugins',
      icon: 'bell',
      keywords: 'push browser alerts',
      source: { _tag: 'Island', module: '@notrecode/inbox/ui/push' },
    })
  })
})
