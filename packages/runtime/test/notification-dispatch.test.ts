import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { assert, describe, it } from '@effect/vitest'
import { inboxList, pushList, pushSubscribe } from '@notrecode/inbox'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { type Kernel, type KernelShape, Kernel as KernelService } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { healthList } from '@notrecode/observability'
import { healthNotificationKinds } from '@notrecode/observability/notification'
import { notificationsMute } from '@notrecode/notification-routing/contracts'
import { NotificationKinds, notifyRoute, type RouteOutcome, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, Layer, Option, Queue, Schema } from 'effect'
import { KeyAgreement, KeyFormat, SecureRandom, Signature } from 'effect/crypto'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { builtin, local, type ProfileOptions } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

const NoConfig = Schema.Struct({})

const session = <A, E>(options: {
  readonly home: string
  readonly variables: Record<string, string>
  readonly profile: ProfileOptions
  readonly use: Effect.Effect<A, E, Kernel>
}) => options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home, ...options.variables })))))

/** Covers only what these tests need; the inbox tests prove the full RFC 8291/8292 exchange against the same seam. */
const cryptoLayer = Layer.mergeAll(KeyAgreement.layerWebCrypto, Signature.layerWebCrypto).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

/** One request the push service received: the test asserts on which device was addressed, never on the sealed bytes. */
interface ReceivedPush {
  readonly path: string
  readonly method: string
}

/**
 * A real Web Push service on port 0 (`NodeHttpServer.layerTest`), the loopback transport seam: the plugin's own HTTP
 * client and encryption run for real, and the test reads which subscription path the POST was addressed to.
 */
const makePushStub = Effect.gen(function* () {
  const received: Array<ReceivedPush> = []
  const arrivals = yield* Queue.unbounded<ReceivedPush>()
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  yield* HttpServer.serveEffect(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const entry: ReceivedPush = { path: new URL(request.url, 'http://stub').pathname, method: request.method }
      received.push(entry)
      yield* Queue.offer(arrivals, entry)

      return HttpServerResponse.empty({ status: 201 })
    }),
  ).pipe(Effect.provideContext(context))
  const origin = yield* HttpServer.addressFormattedWith(address => Effect.succeed(address)).pipe(Effect.provideContext(context))

  return { origin, received, next: Queue.take(arrivals) }
})

/** The VAPID key pair the installation's `secret:VAPID` holds, as the JWK `WebPush.vapidPublicKey` decodes. */
const vapidJwk = Effect.gen(function* () {
  const signatures = yield* Signature.Signature
  const pair = yield* signatures.generateKeyPair(Signature.ecdsaP256)
  return yield* KeyFormat.encode(KeyFormat.jwk, pair.privateKey)
})

/** A browser's push subscription keys: an uncompressed P-256 point and a 16-byte auth secret. */
const subscriptionKeys = Effect.gen(function* () {
  const agreement = yield* KeyAgreement.KeyAgreement
  const random = yield* SecureRandom.SecureRandom
  const device = yield* agreement.generateKeyPair(KeyAgreement.ecdhP256)

  return { p256dh: yield* KeyAgreement.toBytes(device.publicKey), auth: yield* random.randomBytes(16) }
})

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

const install = (input: { readonly stubOrigin: string; readonly routingChannels?: ReadonlyArray<string>; readonly desktop?: boolean }) => ({
  // Alice and Bob share this installation: membership resolves a thread's readers (a solo home answers only its owner).
  sharing: true,
  plugins: {
    builtin: {
      inbox: {
        config: {
          webPush: { vapidKey: 'secret:VAPID', subject: 'mailto:notifications@notrecode.test', allowedEndpoints: [input.stubOrigin] },
        },
      },
      // The desktop channel is installed by notification-os, the one desktop delivery system.
      ...(input.desktop === true ? { 'notification-os': { enabled: true } } : {}),
      ...(input.routingChannels === undefined ? {} : { 'notification-routing': { config: { channels: input.routingChannels } } }),
    },
  },
})

/** The producer the center accepts `health.finding` from: publishing as it is what a trusted in-process writer does. */
const observabilityProducer: Invocation = { participant: { id: 'observability', kind: 'service' }, scope: {}, correlationId: 'dispatch-test' }

const healthKind = healthNotificationKinds[0]?.kind

/** One `health.finding` event about one thread: the audience the router and the center both resolve. */
const publishFinding = (input: { readonly thread: string; readonly eventId: string; readonly count: number }) =>
  Effect.gen(function* () {
    if (healthKind === undefined) throw new Error('the observability built-in no longer declares a notification kind')
    const receipt = yield* NotificationKinds.publish({
      kind: healthKind,
      payload: { key: 'inbox.delivery|probe', count: input.count, windowed: false },
      audience: { _tag: 'Thread', thread: input.thread },
      eventId: input.eventId,
      subject: { kind: 'thread', id: input.thread },
      title: 'A background check keeps failing',
      body: 'The notification dispatch test published this.',
      occurredAt: yield* Clock.currentTimeMillis,
    }).pipe(withInvocation(observabilityProducer))

    return receipt
  })

const request = (thread: string): RouteRequest => ({
  audience: { _tag: 'Thread', thread },
  kind: 'health.finding',
  severity: 'failed',
  subject: { kind: 'thread', id: thread },
})

const threadOf = (kernel: KernelShape) =>
  kernel.invoke(threadsCreate, { title: 'Fix login' }).pipe(
    withInvocation(human('alice')),
    Effect.map(thread => thread.id),
  )

/**
 * A router the installation installed instead of `notification-routing`: it answers one fixed outcome, so the suppression
 * a broken or refusing router causes is provable without a storage failure.
 */
const refusingRouter = (outcome: RouteOutcome) =>
  builtin({
    id: 'fixture-router',
    description: 'fixture: a notification router that refuses every event',
    enabledByDefault: false,
    config: NoConfig,
    plugins: () => [
      definePlugin({
        id: 'fixture-router',
        version: '1.0.0',
        operations: [notifyRoute],
        setup: Effect.succeed([contribute(notifyRoute).impl({ name: 'refusing', run: () => Effect.succeed(outcome) })]),
      }),
    ],
  })

describe('committed inbox notices are delivered through the routing policy', () => {
  it.live(
    'two recipients, one muted: both rows commit and only the unmuted device is pushed',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const stub = yield* makePushStub
          const jwk = yield* vapidJwk
          const keys = yield* subscriptionKeys
          yield* dirs.writeJson(dirs.installationFile, install({ stubOrigin: stub.origin }))
          yield* session({
            home: dirs.home,
            variables: { NOTRECODE_SECRET_VAPID: JSON.stringify(jwk) },
            profile: { project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['threads', 'runs', 'inbox', 'notification-routing', 'members', 'health'] },
            use: Effect.gen(function* () {
              const kernel = yield* KernelService
              const thread = yield* threadOf(kernel)
              const owner = human('local')
              const alice = human('alice')
              for (const [as, path] of [
                [alice, '/push/alice'],
                [owner, '/push/local'],
              ] as const)
                yield* kernel
                  .invoke(pushSubscribe, { endpoint: `${stub.origin}${path}`, keys: { p256dh: base64url(keys.p256dh), auth: base64url(keys.auth) } })
                  .pipe(withInvocation(as))
              // The installation owner mutes the kind: the row still arrives, the interruption stops.
              yield* kernel.invoke(notificationsMute, { kind: 'health.finding' }).pipe(withInvocation(owner))

              assert.strictEqual((yield* publishFinding({ thread, eventId: 'probe-1', count: 1 }))._tag, 'Accepted')
              assert.strictEqual((yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))).items.length, 1, 'alice reads her row')
              assert.strictEqual((yield* kernel.invoke(inboxList, {}).pipe(withInvocation(owner))).items.length, 1, 'the muted owner still reads his row')

              // The policy that decides it, asked the way the dispatcher asks it: the owner's push is suppressed, not lost.
              const routed = yield* kernel.invoke(notifyRoute, request(thread)).pipe(withInvocation(owner))
              assert.strictEqual(routed._tag, 'Routed')
              if (routed._tag !== 'Routed') return
              const decisionOf = (id: string) => routed.recipients.find(recipient => recipient.participant.id === id)?.channels
              assert.deepStrictEqual(decisionOf('alice')?.find(channel => channel.channel === 'push')?.decision, 'deliver')
              assert.deepStrictEqual(decisionOf('local')?.find(channel => channel.channel === 'push')?.decision, 'suppress')

              const first = yield* Effect.timeoutOption(stub.next, '10 seconds')
              assert.isTrue(Option.isSome(first), 'the unmuted device received one push')
              if (Option.isNone(first)) return
              assert.strictEqual(first.value.path, '/push/alice', 'the POST addressed the device that did not mute the kind')
              assert.strictEqual(stub.received.length, 1, 'the muted recipient’s device was never addressed')
              assert.isNull((yield* kernel.invoke(pushList, {}).pipe(withInvocation(owner))).subscriptions[0]?.lastDeliveredAt ?? null)
            }),
          })
        }),
      ).pipe(Effect.provide(Layer.mergeAll(platform, cryptoLayer))),
    // Boots the local runtime, a loopback push service and the RFC 8291 encryption: ~1.1 s idle, more on a loaded machine.
    25_000,
  )

  it.live(
    'an installation that narrowed its channels keeps them, even with Web Push installed',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const stub = yield* makePushStub
          const jwk = yield* vapidJwk
          yield* dirs.writeJson(dirs.installationFile, install({ stubOrigin: stub.origin, routingChannels: ['in-app'] }))
          yield* session({
            home: dirs.home,
            variables: { NOTRECODE_SECRET_VAPID: JSON.stringify(jwk) },
            profile: { project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['threads', 'runs', 'inbox', 'notification-routing', 'members'] },
            use: Effect.gen(function* () {
              const kernel = yield* KernelService
              const thread = yield* threadOf(kernel)
              const routed = yield* kernel.invoke(notifyRoute, request(thread)).pipe(withInvocation(human('alice')))
              assert.strictEqual(routed._tag, 'Routed')
              if (routed._tag !== 'Routed') return
              assert.deepStrictEqual(
                routed.recipients.map(recipient => recipient.channels.map(channel => channel.channel)),
                [['in-app'], ['in-app']],
                'the explicit channel list wins over the installed capabilities',
              )
              assert.strictEqual((yield* publishFinding({ thread, eventId: 'probe-2', count: 1 }))._tag, 'Accepted')
              assert.strictEqual((yield* kernel.invoke(inboxList, {}).pipe(withInvocation(human('alice')))).items.length, 1)
              assert.strictEqual(stub.received.length, 0, 'nothing is pushed to a channel the installation never listed')
            }),
          })
        }),
      ).pipe(Effect.provide(Layer.mergeAll(platform, cryptoLayer))),
    20_000,
  )

  it.live(
    'an installation that lists no channels by hand still reaches the desktop and push it installed',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const stub = yield* makePushStub
          const jwk = yield* vapidJwk
          yield* dirs.writeJson(dirs.installationFile, install({ stubOrigin: stub.origin, desktop: true }))
          yield* session({
            home: dirs.home,
            variables: { NOTRECODE_SECRET_VAPID: JSON.stringify(jwk) },
            profile: {
              project: dirs.project,
              pluginLoad: 'off',
              onlyBuiltins: ['threads', 'runs', 'inbox', 'notification-routing', 'members', 'notification-os'],
            },
            use: Effect.gen(function* () {
              const kernel = yield* KernelService
              const thread = yield* threadOf(kernel)
              const routed = yield* kernel.invoke(notifyRoute, request(thread)).pipe(withInvocation(human('alice')))
              assert.strictEqual(routed._tag, 'Routed')
              if (routed._tag !== 'Routed') return
              assert.deepStrictEqual(
                routed.recipients[0]?.channels.map(channel => channel.channel),
                ['desktop', 'push', 'in-app'],
                'the router decides the channels the inbox installed, without a hand-written list',
              )
            }),
          })
        }),
      ).pipe(Effect.provide(Layer.mergeAll(platform, cryptoLayer))),
    20_000,
  )

  it.live(
    'without a router the category still routes, exactly as it did before routing existed',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const stub = yield* makePushStub
          const jwk = yield* vapidJwk
          const keys = yield* subscriptionKeys
          yield* dirs.writeJson(dirs.installationFile, install({ stubOrigin: stub.origin }))
          yield* session({
            home: dirs.home,
            variables: { NOTRECODE_SECRET_VAPID: JSON.stringify(jwk) },
            profile: { project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['threads', 'runs', 'inbox', 'members'] },
            use: Effect.gen(function* () {
              const kernel = yield* KernelService
              const thread = yield* threadOf(kernel)
              yield* kernel
                .invoke(pushSubscribe, { endpoint: `${stub.origin}/push/alice`, keys: { p256dh: base64url(keys.p256dh), auth: base64url(keys.auth) } })
                .pipe(withInvocation(human('alice')))
              assert.strictEqual((yield* publishFinding({ thread, eventId: 'probe-3', count: 1 }))._tag, 'Accepted')
              const first = yield* Effect.timeoutOption(stub.next, '10 seconds')
              assert.isTrue(Option.isSome(first), 'a category that names push still reaches the device with no router loaded')
              if (Option.isNone(first)) return
              assert.strictEqual(first.value.path, '/push/alice')
            }),
          })
        }),
      ).pipe(Effect.provide(Layer.mergeAll(platform, cryptoLayer))),
    25_000,
  )

  it.live(
    'a router that refuses or cannot answer suppresses off-app delivery and reports it once in health',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const stub = yield* makePushStub
          const jwk = yield* vapidJwk
          const keys = yield* subscriptionKeys
          yield* dirs.writeJson(dirs.installationFile, {
            sharing: true,
            plugins: { builtin: { ...install({ stubOrigin: stub.origin }).plugins.builtin, 'fixture-router': { enabled: true } } },
          })
          const refusing = refusingRouter({ _tag: 'Failed', message: 'the preference store is unreadable' })
          yield* session({
            home: dirs.home,
            variables: { NOTRECODE_SECRET_VAPID: JSON.stringify(jwk) },
            profile: {
              project: dirs.project,
              pluginLoad: 'off',
              builtins: distribution => [...distribution, refusing],
              onlyBuiltins: ['threads', 'runs', 'inbox', 'members', 'health', 'fixture-router'],
            },
            use: Effect.gen(function* () {
              const kernel = yield* KernelService
              const thread = yield* threadOf(kernel)
              yield* kernel
                .invoke(pushSubscribe, { endpoint: `${stub.origin}/push/alice`, keys: { p256dh: base64url(keys.p256dh), auth: base64url(keys.auth) } })
                .pipe(withInvocation(human('alice')))
              assert.strictEqual((yield* publishFinding({ thread, eventId: 'probe-4', count: 1 }))._tag, 'Accepted')
              // The row is the record: a router that cannot answer never removes it, and never invents a delivery.
              assert.strictEqual((yield* kernel.invoke(inboxList, {}).pipe(withInvocation(human('alice')))).items.length, 1)
              // Waiting on the report is waiting on the suppression: it is written before the event is answered.
              const findings = yield* kernel.invoke(healthList, {})
              assert.include(
                findings.entries.map(entry => `${entry.source}|${entry.problem}`),
                'inbox.routing|notification routing could not read preferences for an event',
              )
              assert.strictEqual(stub.received.length, 0, 'a refused policy silences every off-app channel')
            }),
          })
        }),
      ).pipe(Effect.provide(Layer.mergeAll(platform, cryptoLayer))),
    25_000,
  )
})
