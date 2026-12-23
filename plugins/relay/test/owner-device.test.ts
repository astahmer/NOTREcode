import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Schema, Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { relayCryptoLayer } from '../src/channel.ts'
import { type DeviceCredentials, pairDevice, RelaySocket } from '../src/client.ts'
import { devicesList, devicesPair, devicesTrust, RelayFailure, relayServe } from '../src/contracts.ts'
import { PairingLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'

/**
 * An owner device (r81): the owner names one of their own paired devices as theirs (`devices.trust { owner: true }`), and
 * it then acts with the owner's standing — the transport maps the flag to `owner: true`, so `ownerOnly` operations like
 * `secrets.reveal` answer it, exactly as they answer the credential `notre serve` minted. A paired device without the flag
 * is still refused them, the owner can take the standing back at any time, and a device can never grant it to itself.
 */

/** The owner-only operation the brief names, stood in for here: the transport's `ownerOnly` gate is what this file proves. */
const revealSecret = defineOperation({
  id: 'secrets.reveal',
  kind: 'mutation',
  ownerOnly: true,
  input: Schema.Struct({}),
  output: Schema.Struct({ value: Schema.String }),
})

const secretPlugin = definePlugin({
  id: 'owner-device-secret-fixture',
  version: '0.0.0',
  operations: [revealSecret],
  setup: Effect.succeed([contribute(revealSecret).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ value: 'hunter2' }) })]),
})

/** `@default` reads threads; the device under test is paired with that, never with `secrets.reveal`. */
const expandExposure = (options: { readonly expose: ReadonlyArray<string> }) =>
  options.expose.flatMap(entry => (entry === '@default' ? ['threads.list', 'threads.get', 'devices.self'] : [entry]))

const owner = human('owner', { correlationId: 'owner-device-test' })

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const environment = Layer.mergeAll(database, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

const provided = <A, E, R extends Layer.Success<typeof environment> | Scope.Scope>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(environment))

/** A Node relay on loopback, an installation kernel holding its outbound connection, and a paired device. */
const installation = Effect.gen(function* () {
  const relay = yield* serveRelay({})
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    secretPlugin,
    relayPlugin({ url: relay.wsUrl, appUrl: 'https://app.notrecode.test/', expandExposure, revocationCheckSeconds: 1 }),
  ])
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
    Effect.forkScoped,
  )
  yield* Deferred.await(connected)

  const pair = (input: { readonly confirm?: boolean } = {}) =>
    Effect.gen(function* () {
      const pairing = yield* kernel.invoke(devicesPair, { expose: ['@default'], ...input })
      const link = PairingLinks.parse(pairing.link)
      if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
      return yield* pairDevice({ link: link.value, name: 'phone' })
    })
  return { relay, kernel, pair }
})

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

/** The refusal an owner-only operation earns: the transport's own exposure, in the words of an unexposed operation. */
const denied = (error: unknown): OperationDenied => {
  assert.isTrue(error instanceof OperationDenied, `expected an OperationDenied, got ${String(error)}`)
  if (!(error instanceof OperationDenied)) throw new Error('unreachable')
  return error
}

const refusedByTransport = (error: unknown) => assert.strictEqual(denied(error).by, 'transport')

describe('an owner device', () => {
  it.live(
    'a paired device without the flag is refused secrets.reveal, answered once the owner names it, and refused again after that is withdrawn',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pair } = yield* installation
          const credentials = yield* pair()
          const listed = (yield* kernel.invoke(devicesList, {})).devices[0]
          assert.isDefined(listed)
          assert.isFalse(listed.owner, 'a device pairs as an ordinary paired device')

          // Without the flag the device is refused, whatever the server exposes: the contract's ownerOnly gate is the transport's.
          const before = yield* clientOf(credentials)
          refusedByTransport(yield* Effect.flip(before.invoke(revealSecret, {})))

          // The owner names it theirs, from the owner's own credential: devices.list says who and when.
          const named = yield* kernel.invoke(devicesTrust, { id: listed.id, owner: true, confirm: true }).pipe(withInvocation(owner))
          assert.isTrue(named.owner)
          assert.strictEqual(named.ownerGrantedBy, 'owner')
          assert.isNotNull(named.ownerGrantedAt)
          assert.isTrue((yield* kernel.invoke(devicesList, {})).devices[0]?.owner)

          // The live session re-reads the row: its standing changed, so it reconnects to carry the owner's authority.
          const stale = denied(yield* Effect.flip(before.invoke(revealSecret, {})))
          assert.strictEqual(stale.by, 'credential')
          assert.include(stale.reason, 'owner standing changed')

          // The next handshake carries owner: true, so the owner-only operation answers it.
          const asOwner = yield* clientOf(credentials)
          assert.strictEqual((yield* asOwner.invoke(revealSecret, {})).value, 'hunter2')

          // Withdrawing the standing is one call, and the next handshake is an ordinary paired device again.
          const withdrawn = yield* kernel.invoke(devicesTrust, { id: listed.id, owner: false, confirm: true }).pipe(withInvocation(owner))
          assert.isFalse(withdrawn.owner)
          assert.isNull(withdrawn.ownerGrantedAt)
          const revokedStanding = denied(yield* Effect.flip(asOwner.invoke(revealSecret, {})))
          assert.strictEqual(revokedStanding.by, 'credential')
          const after = yield* clientOf(credentials)
          refusedByTransport(yield* Effect.flip(after.invoke(revealSecret, {})))
        }),
      ),
    15_000,
  )

  it.live(
    'a device cannot name itself the owner’s own, and an owner device cannot name itself either',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pair } = yield* installation
          const credentials = yield* pair()
          const listed = (yield* kernel.invoke(devicesList, {})).devices[0]
          assert.isDefined(listed)

          // A non-owner device is refused by the transport before any implementation runs.
          const device = yield* clientOf(credentials)
          refusedByTransport(yield* Effect.flip(device.invoke(devicesTrust, { id: listed.id, owner: true, confirm: true })))

          // Even in-process (where no transport gate runs), the implementation refuses a device naming itself.
          const self = yield* Effect.flip(
            kernel
              .invoke(devicesTrust, { id: listed.id, owner: true, confirm: true })
              .pipe(withInvocation({ ...owner, participant: { id: listed.did, kind: 'human' as const } })),
          )
          assert.instanceOf(self, RelayFailure)
          assert.include(self.message, 'cannot name itself')

          // The owner names it theirs, and even with that standing the device cannot name itself.
          yield* kernel.invoke(devicesTrust, { id: listed.id, owner: true, confirm: true }).pipe(withInvocation(owner))
          const asOwner = yield* clientOf(credentials)
          const again = yield* Effect.flip(asOwner.invoke(devicesTrust, { id: listed.id, owner: true, confirm: true }))
          assert.instanceOf(again, RelayFailure)
          assert.include(again.message, 'cannot name itself')
        }),
      ),
    15_000,
  )

  it.live(
    'naming a device the owner’s own needs its match code confirmed first',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pair } = yield* installation
          yield* pair({ confirm: true })
          const waiting = (yield* kernel.invoke(devicesList, {})).devices[0]
          assert.isDefined(waiting)
          assert.isNull(waiting.confirmedAt)
          const refusedTrust = yield* Effect.flip(kernel.invoke(devicesTrust, { id: waiting.id, owner: true, confirm: true }).pipe(withInvocation(owner)))
          assert.instanceOf(refusedTrust, RelayFailure)
          assert.include(refusedTrust.message, 'waiting for its match code')
        }),
      ),
    15_000,
  )
})
