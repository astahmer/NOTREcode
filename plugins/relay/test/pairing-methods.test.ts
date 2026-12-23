import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import {
  PairingCodes,
  pairingAccept,
  pairingDecide,
  pairingMethods,
  pairingOffer,
  pairingRequests,
  pairingWatch,
  type PairingWatchEvent,
} from '@notrecode/pairing/contracts'
import { pairingPlugin } from '@notrecode/pairing'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { connect } from '@notrecode/transport/client'
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Path, Queue, Ref, Schedule, Schema, Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { SqlClient } from 'effect/sql'
import { PairingDoors, PairingLinks, relayPlugin } from '@notrecode/relay'
import { relayCryptoLayer } from '@notrecode/relay/channel'
import { type DeviceCredentials, pairDevice, RelaySocket } from '@notrecode/relay/client'
import { devicesConfirm, devicesList, relayServe } from '@notrecode/relay/contracts'
import { serveRelay } from '@notrecode/relay/node'

/**
 * The relay's pairing methods, through the pairing contract: `link` is today's one-time link behind `pairing.offer` /
 * `pairing.accept`, `code` is the door that parks a request for the owner. The owner side reads `pairing.requests`,
 * decides with `pairing.decide` and follows the offer with `pairing.watch`; the joining side is the caller of
 * `pairing.accept`, over a real loopback relay.
 */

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

const installation = Effect.gen(function* () {
  const relay = yield* serveRelay({})
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    pairingPlugin(),
    relayPlugin({
      url: relay.wsUrl,
      appUrl: 'https://app.notrecode.test/',
      expandExposure,
      requestDecisionCheck: Duration.millis(20),
      pairingCheck: Duration.millis(20),
    }),
  ])
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
    Effect.forkScoped,
  )
  yield* Deferred.await(connected)

  return { relay, kernel }
})

const linkOffer = (kernel: KernelShape, grant: { readonly expose: ReadonlyArray<string>; readonly confirm?: boolean } = { expose: ['@default'] }) =>
  kernel.invoke(pairingOffer, { method: 'link', grant, ttlSeconds: 600 })

const codeOffer = (kernel: KernelShape, ttlSeconds = 600) =>
  kernel.invoke(pairingOffer, { method: 'code', grant: { expose: ['@default'], deviceTtlSeconds: 3_600 }, ttlSeconds })

/** The requests waiting at a door, polled: the row lands a moment after the joiner reads its code. */
const awaitRequest = (kernel: KernelShape, offer: string) =>
  kernel
    .invoke(pairingRequests, { method: 'code', offer })
    .pipe(Effect.repeat({ until: requests => requests.length > 0, schedule: Schedule.spaced(Duration.millis(5)) }), Effect.timeout(Duration.seconds(2)))

/** The joiner's side of `pairing.accept`: it shows the code at the handshake, before the installation registers anything. */
const showingCodes = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const shown = yield* Ref.make<{ readonly sas: string; readonly devices: ReadonlyArray<string> } | undefined>(undefined)

    const codes = {
      show: (sas: string) =>
        Effect.andThen(kernel.invoke(devicesList, {}).pipe(Effect.orDie), listed =>
          Ref.set(shown, { sas, devices: listed.devices.map(device => device.name) }),
        ),
    }
    return { codes, shown }
  })

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

/** Collects a watch stream's events, so a test can wait for one without knowing how many polls it takes. */
const watching = (kernel: KernelShape, offer: string, method: 'link' | 'code') =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<PairingWatchEvent>()
    yield* kernel.stream(pairingWatch, { offer, method }).pipe(
      Stream.runForEach(event => Queue.offer(events, event)),
      Effect.forkScoped,
    )

    return events
  })

const waitFor = (events: Queue.Queue<PairingWatchEvent>, tag: PairingWatchEvent['_tag']) =>
  Queue.take(events).pipe(Effect.repeat({ until: event => event._tag === tag }), Effect.timeout(Duration.seconds(2)))

describe('pairing methods', () => {
  it.live(
    'lists both methods, and offers a link whose QR is only a rendering of it',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const methods = yield* kernel.invoke(pairingMethods, {})
          assert.deepStrictEqual(
            methods.map(method => [method.id, method.presents, method.needsOwnerDecision]),
            [
              ['link', ['link', 'qr'], false],
              ['code', ['code'], true],
            ],
          )
          const offer = yield* linkOffer(kernel)
          assert.strictEqual(offer.method, 'link')
          assert.deepStrictEqual(
            offer.present.map(present => present.kind),
            ['link', 'qr'],
          )
          const link = PairingLinks.parse(offer.present[0]?.value ?? '')
          assert.isTrue(Option.isSome(link), 'the first presentation is the pairing link itself')
          assert.deepStrictEqual(
            offer.reach.map(reach => reach._tag),
            ['Relay'],
          )
          // The QR renders the same link: scanning it is opening the value printed above it, never a second offer.
          assert.match(offer.present[1]?.value ?? '', /^[█▀▄ ]+$/mu)
          assert.deepStrictEqual(yield* kernel.invoke(pairingRequests, {}), [], 'a link parks no request')
        }),
      ),
    15_000,
  )

  it.live(
    'pairs a link through pairing.accept, follows it with pairing.watch and lists the device it became',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const offer = yield* linkOffer(kernel)
          const events = yield* watching(kernel, offer.id, 'link')
          const codes = yield* showingCodes(kernel)
          const accepted = yield* kernel
            .invoke(pairingAccept, { method: 'link', value: offer.present[0]?.value ?? '', name: 'phone' })
            .pipe(Effect.provideService(PairingCodes, codes.codes))
          // The code is shown while the handshake runs, before the installation registered any device.
          const early = yield* Ref.get(codes.shown)
          assert.deepStrictEqual(early, { sas: accepted.sas, devices: [] }, 'the link joiner shows its code before anything is registered')
          assert.strictEqual(accepted.path.kind, 'relay')
          assert.isNull(accepted.credentials, 'the joiner keeps its token; the contract hands back no credential')
          assert.match(accepted.sas, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/u)
          const paired = yield* waitFor(events, 'Paired')
          assert.strictEqual(paired._tag === 'Paired' ? paired.deviceId : '', accepted.deviceId)
          assert.deepStrictEqual(
            (yield* kernel.invoke(devicesList, {})).devices.map(device => [device.name, device.confirmedAt === null]),
            [['phone', false]],
          )
          // A link is one use: the same value pairs nothing else.
          const again = yield* Effect.flip(kernel.invoke(pairingAccept, { method: 'link', value: offer.present[0]?.value ?? '', name: 'second' }))
          assert.strictEqual(again._tag, 'PairingFailure')
          // And it has no request to decide.
          const decided = yield* Effect.flip(kernel.invoke(pairingDecide, { request: 'req_none', method: 'link', allow: true, confirm: true }))
          assert.match(decided.message, /asks no one to decide/u)
        }),
      ),
    15_000,
  )

  it.live(
    'a link offer with grant.confirm holds the device until the owner confirms the code both screens show',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const offer = yield* linkOffer(kernel, { expose: ['@default'], confirm: true })
          const accepted = yield* kernel.invoke(pairingAccept, { method: 'link', value: offer.present[0]?.value ?? '', name: 'phone' })
          const [waiting] = (yield* kernel.invoke(devicesList, {})).devices
          assert.deepStrictEqual([waiting?.name, waiting?.confirmedAt === null, waiting?.sas], ['phone', true, accepted.sas])
        }),
      ),
    15_000,
  )

  it.live(
    'a code offer parks the joiner until the owner approves, then the same request creates the device',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const offer = yield* codeOffer(kernel)
          const code = offer.present[0]?.value ?? ''
          assert.include(code, 'notre-door-1:')
          assert.isTrue(Option.isSome(PairingDoors.parse(code)))
          const events = yield* watching(kernel, offer.id, 'code')

          const codes = yield* showingCodes(kernel)
          const joining = yield* Effect.forkChild(
            kernel.invoke(pairingAccept, { method: 'code', value: code, name: 'laptop' }).pipe(Effect.provideService(PairingCodes, codes.codes)),
          )
          const [request] = yield* awaitRequest(kernel, offer.id)
          if (request === undefined) throw new Error('no request')
          assert.match(request.code ?? '', /^[0-9A-Z]{4}-[0-9A-Z]{4}$/u)
          // The joiner showed that code before the owner decided: nothing is registered while it waits.
          assert.deepStrictEqual(
            yield* Ref.get(codes.shown),
            { sas: request.code ?? '', devices: [] },
            'the code joiner shows its code before the owner decides',
          )
          assert.deepStrictEqual([request.name, request.method, request.offer], ['laptop', 'code', offer.id])
          // Nothing exists to admit before the decision: the request is all there is.
          assert.deepStrictEqual((yield* kernel.invoke(devicesList, {})).devices, [])
          const requested = yield* waitFor(events, 'Requested')
          assert.strictEqual(requested._tag === 'Requested' ? requested.request.id : '', request.id)

          const decided = yield* kernel.invoke(pairingDecide, { request: request.id, method: 'code', allow: true, confirm: true })
          assert.strictEqual(decided.decision, 'allowed')
          const accepted = yield* Fiber.join(joining)
          assert.strictEqual(accepted.deviceId, decided.deviceId)
          assert.strictEqual(accepted.sas, request.code)
          const paired = yield* waitFor(events, 'Paired')
          assert.strictEqual(paired._tag === 'Paired' ? paired.deviceId : '', accepted.deviceId)
          assert.strictEqual(paired._tag === 'Paired' ? paired.sas : '', request.code)

          // The approval created a confirmed device, and the door parks nothing any more. (The joiner's own token stays
          // with the joiner, so `pairing-accept`'s answer cannot build a client: `pairing-code.test.ts` drives the joiner
          // with `pairByCode`, which keeps its credentials and calls through them.)
          assert.deepStrictEqual(
            (yield* kernel.invoke(devicesList, {})).devices.map(device => [device.name, device.id, device.confirmedAt === null]),
            [['laptop', accepted.deviceId, false]],
          )
          assert.deepStrictEqual(yield* kernel.invoke(pairingRequests, { offer: offer.id }), [])
        }),
      ),
    20_000,
  )

  it.live(
    'a joiner that disconnects before the owner approves leaves no device token at rest',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const sql = yield* SqlClient.SqlClient
          const offer = yield* codeOffer(kernel)
          const code = offer.present[0]?.value ?? ''
          const joining = yield* Effect.forkChild(kernel.invoke(pairingAccept, { method: 'code', value: code, name: 'gone' }))
          const [request] = yield* awaitRequest(kernel, offer.id)
          if (request === undefined) throw new Error('no request')
          // The joiner hangs up while its request waits: no channel is left to hand a token to.
          yield* Fiber.interrupt(joining)
          const decided = yield* kernel.invoke(pairingDecide, { request: request.id, method: 'code', allow: true, confirm: true })
          assert.strictEqual(decided.decision, 'allowed')
          const stored = yield* sql`SELECT token FROM relay_requests`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ token: Schema.NullOr(Schema.String) })))),
          )
          assert.deepStrictEqual(
            stored.map(row => row.token),
            [null],
            'the request row never holds the bearer token',
          )
        }),
      ),
    20_000,
  )

  it.live(
    'a refused code pairs nothing, and the door burns after five refusals',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const offer = yield* codeOffer(kernel)
          const code = offer.present[0]?.value ?? ''
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const joining = yield* Effect.forkChild(kernel.invoke(pairingAccept, { method: 'code', value: code, name: `spray-${attempt}` }))
            const [request] = yield* awaitRequest(kernel, offer.id)
            if (request === undefined) throw new Error('no request')
            const decided = yield* kernel.invoke(pairingDecide, { request: request.id, method: 'code', allow: false, confirm: true })
            assert.deepStrictEqual([decided.decision, decided.deviceId], ['refused', null])
            const refused = yield* Effect.flip(Fiber.join(joining))
            assert.strictEqual(refused._tag, 'PairingFailure')
          }
          assert.deepStrictEqual((yield* kernel.invoke(devicesList, {})).devices, [])
          const sixth = yield* Effect.flip(kernel.invoke(pairingAccept, { method: 'code', value: code, name: 'sixth' }))
          assert.match(sixth.message, /refused too many|expired/u)
          assert.deepStrictEqual(yield* kernel.invoke(pairingRequests, { offer: offer.id }), [])
        }),
      ),
    30_000,
  )

  it.live(
    'a paired device cannot use the pairing family to let someone else in',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const offer = yield* linkOffer(kernel)
          const link = PairingLinks.parse(offer.present[0]?.value ?? '')
          if (Option.isNone(link)) throw new Error('no link')
          const credentials = yield* pairDevice({ link: link.value, name: 'phone' }).pipe(
            Effect.provide(Layer.mergeAll(relayCryptoLayer, Socket.layerWebSocketConstructorGlobal)),
          )
          const device = yield* clientOf(credentials)
          // @default lists the client operations; pairing.* is not one of them, so a phone cannot mint an offer, read the
          // requests, decide one or join as someone else: letting another person in stays the installation's own decision.
          const offered = yield* Effect.flip(device.invoke(pairingOffer, { method: 'link', grant: { expose: ['@admin'] } }))
          assert.strictEqual(offered._tag, 'OperationDenied')
          const read = yield* Effect.flip(device.invoke(pairingRequests, {}))
          assert.strictEqual(read._tag, 'OperationDenied')
          const decided = yield* Effect.flip(device.invoke(pairingDecide, { request: 'req_any', method: 'code', allow: true, confirm: true }))
          assert.strictEqual(decided._tag, 'OperationDenied')
          const joined = yield* Effect.flip(device.invoke(pairingAccept, { method: 'code', value: 'notre-door-1:x', name: 'x' }))
          assert.strictEqual(joined._tag, 'OperationDenied')
          assert.deepStrictEqual((yield* kernel.invoke(devicesList, {})).devices.length, 1, 'the attempt changed nothing')
        }),
      ),
    20_000,
  )

  it.live(
    'letting a device in is an owner decision: a device granted pairing.decide and devices.confirm without the approval capability is refused both',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const offer = yield* linkOffer(kernel, { expose: ['@default', 'pairing.decide', 'devices.confirm'] })
          const link = PairingLinks.parse(offer.present[0]?.value ?? '')
          if (Option.isNone(link)) throw new Error('no link')
          const credentials = yield* pairDevice({ link: link.value, name: 'phone' }).pipe(
            Effect.provide(Layer.mergeAll(relayCryptoLayer, Socket.layerWebSocketConstructorGlobal)),
          )
          const device = yield* clientOf(credentials)
          const decided = yield* Effect.flip(device.invoke(pairingDecide, { request: 'req_any', method: 'code', allow: true, confirm: true }))
          assert.strictEqual(decided._tag, 'OperationDenied')
          assert.include(decided._tag === 'OperationDenied' ? decided.reason : '', 'notre pair --approve')
          const confirmed = yield* Effect.flip(device.invoke(devicesConfirm, { id: 'dev_any', code: 'ABCD-EFGH' }))
          assert.strictEqual(confirmed._tag, 'OperationDenied')
          assert.include(confirmed._tag === 'OperationDenied' ? confirmed.reason : '', 'notre pair --approve')
        }),
      ),
    20_000,
  )
})
