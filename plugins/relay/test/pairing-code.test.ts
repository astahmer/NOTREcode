import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { KeyIdentities } from '@notrecode/federation/identity'

import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Path, Schedule, Scope, Stream } from 'effect'
import { Base64Url } from 'effect/encoding'
import { Socket } from 'effect/socket'
import { SqlClient } from 'effect/sql'
import { PairingDoors, type PairingDoor, relayPlugin } from '@notrecode/relay'
import { relayCryptoLayer } from '@notrecode/relay/channel'
import { pairByCode, RelaySocket } from '@notrecode/relay/client'
import { devicesList, relayServe, relayStatus } from '@notrecode/relay/contracts'
import { serveRelay } from '@notrecode/relay/node'
import { makeDeviceStore } from '@notrecode/relay/store'

/**
 * The `code` pairing method as a protocol: a door (a reusable offer that carries no secret), a joiner that opens a
 * `request`-mode channel and reads the match code off its own handshake, and an owner who compares that code and decides
 * before any device exists. These tests drive the real host, the real joiner and a loopback relay; the owner's decision
 * is `store.approveRequest` / `store.refuseRequest` here, and `pairing.decide` in `pairing-methods.test.ts`.
 */

/** Before any door this test mints: expiring one needs a moment in the past, never a read of the wall clock. */
const longExpired = 0

/** `@default` reads threads; the runtime passes its real `exposureOf`. */
const expandExposure = (options: { readonly expose: ReadonlyArray<string> }) =>
  options.expose.flatMap(entry => (entry === '@default' ? ['threads.list', 'threads.get', 'devices.self'] : [entry]))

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

/** The decision poll is a real interval; 20 ms keeps these tests inside the default budget. */
const installation = Effect.gen(function* () {
  const relay = yield* serveRelay({})
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    relayPlugin({
      url: relay.wsUrl,
      appUrl: 'https://app.notrecode.test/',
      expandExposure,
      requestDecisionCheck: Duration.millis(20),
    }),
  ])
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
    Effect.forkScoped,
  )
  yield* Deferred.await(connected)
  const store = makeDeviceStore(yield* SqlClient.SqlClient)
  const status = yield* kernel.invoke(relayStatus, {})

  /** A minted door, as the `code` method's offer prints it: where the installation is, and which door to ask at. */
  const doorOf = (options: { readonly ttlMs?: number; readonly deviceTtlMs?: number | null } = {}) =>
    Effect.gen(function* () {
      const created = yield* store.createDoor({
        expose: ['@default'],
        ttlMs: options.ttlMs ?? Duration.toMillis(Duration.minutes(10)),
        deviceTtlMs: options.deviceTtlMs ?? Duration.toMillis(Duration.hours(1)),
        approve: false,
      })

      const door: PairingDoor = {
        relay: relay.wsUrl,
        rendezvous: status.rendezvous,
        installation: status.installation,
        door: created.id,
        expiresAt: created.expiresAt,
      }
      return { created, door }
    })
  /** A joiner waiting for the owner: its code arrives as soon as its handshake fixed it, before any decision. */
  const join = (door: PairingDoor, name: string) =>
    Effect.gen(function* () {
      const code = yield* Deferred.make<string>()
      const fiber = yield* Effect.forkChild(pairByCode({ door, name, onCode: sas => Deferred.succeed(code, sas) }))

      return { fiber, code: yield* Deferred.await(code).pipe(Effect.timeout(Duration.seconds(2))) }
    })
  /** The whole join, to its end: the handshake, the wait for the owner and the answer (or the refusal that ends it). */
  const attempt = (door: PairingDoor, name: string) => Effect.flip(pairByCode({ door, name })).pipe(Effect.timeout(Duration.seconds(5)))
  /** Waits until the host parked the joiner at its door (the row is written a moment after the joiner reads its code). */
  const parked = (options: { readonly door?: string } = {}) =>
    store
      .pendingRequests(options)
      .pipe(Effect.repeat({ until: rows => rows.length > 0, schedule: Schedule.spaced(Duration.millis(5)) }), Effect.timeout(Duration.seconds(2)))
  return { relay, kernel, store, status, doorOf, join, attempt, parked }
})

const clientOf = (credentials: { readonly token: string } & Parameters<typeof RelaySocket.url>[0]) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

describe('the code pairing method', () => {
  it.live(
    'an unapproved code admits nothing: the joiner shows a code, no device exists, and the approval pairs it',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, store, doorOf, join, parked } = yield* installation
          const { door } = yield* doorOf()
          const code = PairingDoors.format(door)
          assert.include(code, 'notre-door-1:')
          assert.deepStrictEqual(Option.getOrThrow(PairingDoors.parse(code)), door)

          const joined = yield* join(door, 'laptop')
          assert.match(joined.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/u, 'the joiner reads out a Crockford code')
          // The owner has the request, with the code the joiner shows and the name it presented.
          const pending = yield* parked()
          assert.strictEqual(pending.length, 1)
          assert.deepStrictEqual([pending[0]?.name, pending[0]?.code, pending[0]?.door, pending[0]?.status], ['laptop', joined.code, door.door, 'pending'])
          // Until the owner decides, the installation holds no device at all: nothing to admit, nothing to revoke.
          assert.deepStrictEqual((yield* kernel.invoke(devicesList, {})).devices, [])

          const request = pending[0]
          if (request === undefined) throw new Error('the request vanished')
          const approved = yield* store.approveRequest(request.id)
          if (approved === undefined) throw new Error('the request was not approved')
          const credentials = yield* Fiber.join(joined.fiber)
          assert.strictEqual(credentials.sas, joined.code)
          assert.strictEqual(credentials.deviceId, approved.device.id)
          assert.strictEqual(credentials.path.kind, 'relay')

          const devices = (yield* kernel.invoke(devicesList, {})).devices
          assert.deepStrictEqual(
            devices.map(device => [device.name, device.id, device.confirmedAt === null]),
            [['laptop', credentials.deviceId, false]],
          )
          assert.deepStrictEqual(yield* store.pendingRequests({}), [])
          // And the paired device reaches the installation.
          assert.deepStrictEqual((yield* (yield* clientOf(credentials)).invoke(threadsList, {})).threads, [])
        }),
      ),
    15_000,
  )

  it.live(
    'a refused request pairs nothing, and the code the joiner showed is refused with the reason',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, store, doorOf, join, parked } = yield* installation
          const { door } = yield* doorOf()
          const joined = yield* join(door, 'stranger')
          const [request] = yield* parked()
          if (request === undefined) throw new Error('no request')
          yield* store.refuseRequest(request.id)
          const refused = yield* Effect.flip(Fiber.join(joined.fiber))
          assert.strictEqual(refused._tag, 'ChannelError')
          assert.strictEqual(refused.reason, 'refused')
          assert.deepStrictEqual((yield* kernel.invoke(devicesList, {})).devices, [])
          const row = yield* store.request(request.id)
          assert.deepStrictEqual([row?.status, row?.deviceId], ['refused', null])
        }),
      ),
    15_000,
  )

  it.live(
    'a door that was refused five times is burned: the sixth request is refused before a device or a request exists',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, store, doorOf, attempt } = yield* installation
          const { door } = yield* doorOf()
          for (let refused = 0; refused < 5; refused += 1) {
            const request = yield* store.createRequest({ door: door.door, did: `did:key:zBurned${refused}`, name: 'spray', sas: '0000-0000' })
            if (request === undefined) throw new Error(`request ${refused} was refused too early`)
            yield* store.refuseRequest(request.id)
          }
          const burned = yield* attempt(door, 'sixth')
          assert.match(burned.message, /expired|refused too many/u)
          assert.isUndefined(yield* store.createRequest({ door: door.door, did: 'did:key:zSixth', name: 'sixth', sas: '0000-0000' }))
          assert.deepStrictEqual((yield* kernel.invoke(devicesList, {})).devices, [])
          assert.deepStrictEqual(yield* store.pendingRequests({}), [])
        }),
      ),
    15_000,
  )

  it.live(
    'an expired door is refused, and so is a joiner that pins another installation’s key',
    () =>
      provided(
        Effect.gen(function* () {
          const { store, doorOf, attempt } = yield* installation
          const { created, door } = yield* doorOf()
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE relay_pairings SET expires_at = ${longExpired} WHERE id = ${created.id}`
          const expired = yield* attempt(door, 'late')
          assert.match(expired.message, /expired|refused too many/u)
          assert.deepStrictEqual(yield* store.pendingRequests({}), [], 'an expired door parks no request')

          const identities = yield* KeyIdentities
          const other = yield* identities.generate
          const elsewhere = yield* doorOf()
          const pinned = yield* attempt({ ...elsewhere.door, installation: other.did }, 'phished')
          assert.match(pinned.message, /not the paired|signature/u)
        }),
      ),
    15_000,
  )

  it('a door value round-trips only through its own prefix', () => {
    const door: PairingDoor = {
      relay: 'wss://relay.example.com',
      rendezvous: 'rendezvous-for-door-tests-0001',
      installation: 'did:key:z6MkinstallationForDoorTests',
      door: 'p_door',
      expiresAt: 1_000,
    }
    const text = PairingDoors.format(door)
    assert.deepStrictEqual(Option.getOrThrow(PairingDoors.parse(text)), door)
    // A pasted door may carry the newline the terminal added, and nothing else.
    assert.deepStrictEqual(Option.getOrThrow(PairingDoors.parse(`${text}\n`)), door)
    assert.isTrue(Option.isNone(PairingDoors.parse('K7QM-2XFD')))
    assert.isTrue(Option.isNone(PairingDoors.parse(`${text}x`)))
    assert.isTrue(Option.isNone(PairingDoors.parse(`notre-door-1:${Base64Url.encode(new TextEncoder().encode('{}'))}`)))
  })
})
