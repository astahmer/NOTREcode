import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { KeyIdentities } from '@notrecode/federation/identity'

import { pairingPlugin } from '@notrecode/pairing'
import { pairingAccept, pairingDecide, pairingOffer, pairingRequests } from '@notrecode/pairing/contracts'
import { PairingDoors, relayPlugin } from '@notrecode/relay'
import { makeRelayCarriers, RelayCarriers } from '@notrecode/relay/carrier'
import { acceptClient, Bytes, ChannelMessages, ClientAuth, HostAuth, relayCryptoLayer, sasOf } from '@notrecode/relay/channel'
import { openChannel, type HeadStarts } from '@notrecode/relay/client'
import { makeRelayPortals, RelayPortals } from '@notrecode/relay/config'
import { relayServe, relayStatus } from '@notrecode/relay/contracts'
import { serveRelay } from '@notrecode/relay/node'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Path, Schedule, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { makeLanCarrier } from '../src/carrier.ts'
import { carrierLanPlugin } from '../src/plugin.ts'

/**
 * Two installations on one machine's loopback, each its own kernel holding its own relay connection: the serving one
 * listens on a LAN port (loopback counts as a LAN address in a test), the joiner takes that address from the offer, races
 * it against the relay and wins on the LAN. The relay's encrypted channel and owner approval still apply.
 */

/** Only start the relay if LAN has already failed; don't turn test scheduling into a race. */
const lanFirst: HeadStarts = { lan: Duration.zero, iroh: Duration.zero, relay: Duration.seconds(30) }

const expandExposure = (options: { readonly expose: ReadonlyArray<string> }) =>
  options.expose.flatMap(entry => (entry === '@default' ? ['threads.list', 'devices.self'] : [entry]))

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'lan.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const environment = Layer.mergeAll(NodeServices.layer, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

/** One installation: a kernel with the relay, pairing and the LAN carrier, serving until the scope closes. */
const installation = (options: { readonly relayUrl: string; readonly headStarts: HeadStarts }) =>
  Effect.gen(function* () {
    const carriers = yield* makeRelayCarriers
    const registry = yield* makeRelayPortals
    const storage = yield* Layer.build(Layer.fresh(database))
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      relayPlugin({
        url: options.relayUrl,
        appUrl: 'https://app.notrecode.test/',
        expandExposure,
        headStarts: options.headStarts,
        requestDecisionCheck: Duration.millis(20),
      }),
      pairingPlugin(),
      carrierLanPlugin({ bindAddr: '127.0.0.1:0' }),
    ]).pipe(Effect.provide(storage), Effect.provideService(RelayCarriers, carriers), Effect.provideService(RelayPortals, registry))
    const connected = yield* Deferred.make<void>()
    yield* kernel.stream(relayServe, {}).pipe(
      Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
      Effect.forkScoped,
    )
    yield* Deferred.await(connected)

    return kernel
  })

type Kernel = Effect.Success<ReturnType<typeof installation>>

/** A `code` offer on the serving installation and the code a joiner pastes. */
const offerOn = (kernel: Kernel) =>
  Effect.gen(function* () {
    const offer = yield* kernel.invoke(pairingOffer, { method: 'code', grant: { expose: [] }, ttlSeconds: 600 })

    return { offer, code: offer.present.find(present => present.kind === 'code')?.value ?? '' }
  })

/** The owner's side of a `code` join: wait for the request, then let it in, as `notre get-help` does after comparing codes. */
const approveNext = (kernel: Kernel, offer: string) =>
  Effect.gen(function* () {
    const requests = yield* kernel
      .invoke(pairingRequests, { method: 'code', offer })
      .pipe(Effect.repeat({ until: rows => rows.length > 0, schedule: Schedule.spaced(Duration.millis(10)) }))
    const request = requests[0]
    if (request === undefined) return yield* Effect.die(new Error('no pairing request arrived'))
    return yield* kernel.invoke(pairingDecide, { method: 'code', request: request.id, allow: true, confirm: true })
  })

describe('the LAN carrier between two loopback installations', () => {
  it.live(
    'offers the LAN reach in a code offer, first, so a joiner on the same network races it',
    () =>
      Effect.gen(function* () {
        const relay = yield* serveRelay({})
        const owner = yield* installation({ relayUrl: relay.wsUrl, headStarts: lanFirst })
        const { offer } = yield* offerOn(owner)
        assert.deepStrictEqual(
          offer.reach.map(each => each._tag),
          ['Lan', 'Relay'],
          'the offer lists the LAN first and the relay last',
        )
        const direct = (yield* owner.invoke(relayStatus, {})).direct
        assert.deepStrictEqual(
          direct.map(reach => reach.kind),
          ['lan'],
          'the installation listens on the LAN beside the relay',
        )
        const lanUrl = offer.reach.flatMap(each => (each._tag === 'Lan' ? [each.url] : []))
        assert.deepStrictEqual(lanUrl, direct[0]?.addresses.slice(0, 1), 'the offer carries the address the installation bound')
      }).pipe(Effect.scoped, Effect.provide(environment)),
    { timeout: 20_000 },
  )

  it.live(
    'pairs two installations over the LAN and reports that path on both sides',
    () =>
      Effect.gen(function* () {
        const relay = yield* serveRelay({})
        const serving = yield* installation({ relayUrl: relay.wsUrl, headStarts: lanFirst })
        const joining = yield* installation({ relayUrl: relay.wsUrl, headStarts: lanFirst })
        const status = yield* serving.invoke(relayStatus, {})
        assert.deepStrictEqual(
          status.direct.map(reach => reach.kind),
          ['lan'],
          'the serving installation listens on the LAN beside the relay',
        )
        const { offer, code } = yield* offerOn(serving)
        assert.deepStrictEqual(
          offer.reach.map(each => each._tag),
          ['Lan', 'Relay'],
          'the offer lists the LAN first and the relay last',
        )

        // `pairing.accept` runs in the joiner's kernel, which reads the LAN carrier its own plugin registered.
        const accepting = yield* Effect.forkChild(joining.invoke(pairingAccept, { method: 'code', value: code, name: 'viewer' }))
        const decided = yield* approveNext(serving, offer.id)
        const accepted = yield* Fiber.join(accepting)
        assert.strictEqual(accepted.path.kind, 'lan', 'the joiner pairs over the LAN the offer listed')
        const seen = yield* serving.invoke(relayStatus, {}).pipe(
          Effect.map(status => status.devicePaths.find(each => each.deviceId === decided.deviceId)),
          Effect.repeat({ until: path => path !== undefined, schedule: Schedule.spaced(Duration.millis(10)) }),
        )
        assert.strictEqual(seen?.path.kind, accepted.path.kind)
        assert.strictEqual(seen?.path.via, accepted.path.via, 'the installation reports the same address for that device')
      }).pipe(Effect.scoped, Effect.provide(environment)),
    { timeout: 20_000 },
  )

  it.live('falls back to relay when the advertised LAN address is unreachable', () =>
    Effect.gen(function* () {
      const relay = yield* serveRelay({})
      const serving = yield* installation({ relayUrl: relay.wsUrl, headStarts: lanFirst })
      const joining = yield* installation({ relayUrl: relay.wsUrl, headStarts: lanFirst })
      const { offer, code } = yield* offerOn(serving)
      const parsed = PairingDoors.parse(code)
      if (Option.isNone(parsed)) return yield* Effect.die(new Error('expected a pairing code'))
      const unreachable = PairingDoors.format({ ...parsed.value, direct: [{ kind: 'lan', addresses: ['127.0.0.1:0'] }] })
      const accepting = yield* Effect.forkChild(joining.invoke(pairingAccept, { method: 'code', value: unreachable, name: 'viewer' }))
      yield* approveNext(serving, offer.id)
      assert.strictEqual((yield* Fiber.join(accepting)).path.kind, 'relay')
    }).pipe(Effect.scoped, Effect.provide(environment)),
  )

  it.live(
    'carries the relay channel over loopback: one match code, the device proof, and records both ways',
    () =>
      Effect.gen(function* () {
        const carriers = makeLanCarrier({ bindAddr: '127.0.0.1:0' })
        const identities = yield* KeyIdentities
        const installation = yield* identities.generate
        const device = yield* identities.generate
        const rendezvous = 'lan-test-0001'
        const listening = yield* carriers.listen({ identity: installation, rendezvous })
        const acceptedPeer = yield* Effect.forkChild(listening.accept)
        const client = yield* carriers.dial({ installation: installation.did, rendezvous, reach: listening.reach })
        const host = yield* Fiber.join(acceptedPeer)
        assert.strictEqual(client.path.kind, 'lan')
        assert.strictEqual(host.path.kind, 'lan')

        // The host side reads the hello first, so the client's hello never waits on a host that is not there yet.
        const served = yield* Effect.forkChild(
          Effect.gen(function* () {
            const opened = yield* acceptClient({
              hello: yield* host.receive,
              rendezvous,
              identity: installation,
              pairingSecret: () => Effect.succeed(new Uint8Array(32).fill(7)),
              recordBytes: host.maxRecordBytes,
            })
            yield* host.send(opened.reply)

            return { sas: yield* sasOf(opened.session.transcriptHash), session: opened.session }
          }),
        )
        const channel = yield* openChannel({
          carrier: client,
          rendezvous,
          installation: installation.did,
          mode: 'pair',
          pairing: { id: 'p_lan', secret: new Uint8Array(32).fill(7) },
        })
        yield* channel.send(
          ChannelMessages.encode(ClientAuth, {
            _tag: 'Pair',
            device: device.did,
            name: 'viewer',
            sig: yield* device.sign(ChannelMessages.devicePayload(channel.session.transcriptHash)),
          }),
        )
        const hostSide = yield* Fiber.join(served)
        const auth = yield* Effect.flatMap(host.receive, hostSide.session.open).pipe(Effect.flatMap(ChannelMessages.decode(ClientAuth)))
        assert.strictEqual(auth._tag, 'Pair')
        assert.isTrue(
          yield* identities.verify({ did: auth.device, payload: ChannelMessages.devicePayload(hostSide.session.transcriptHash), signature: auth.sig }),
          'the device proves its key over the LAN exactly as over the relay',
        )
        assert.strictEqual(hostSide.sas, yield* sasOf(channel.session.transcriptHash), 'both sides derive one match code')
        yield* hostSide.session.send(
          ChannelMessages.encode(HostAuth, { _tag: 'Paired', deviceId: 'dev_lan', token: 'mrt_lan', installation: installation.did, sas: hostSide.sas }),
          record => host.send(record),
        )
        const answer = yield* Effect.flatMap(channel.next, ChannelMessages.decode(HostAuth))
        assert.strictEqual(answer._tag, 'Paired')

        // One LAN frame takes 65,535 bytes: a longer message crosses in parts, both ways.
        const long = 'é'.repeat(100_000)
        const up = yield* Effect.forkChild(hostSide.session.receive(host.receive))
        yield* channel.send(Bytes.fromText(long))
        assert.isTrue(Bytes.toText(yield* Fiber.join(up)) === long, 'the device to the installation')
        const down = yield* Effect.forkChild(channel.next)
        yield* hostSide.session.send(Bytes.fromText(long), record => host.send(record))
        assert.isTrue(Bytes.toText(yield* Fiber.join(down)) === long, 'the installation to the device')
      }).pipe(Effect.scoped, Effect.provide(environment)),
    { timeout: 20_000 },
  )
})
