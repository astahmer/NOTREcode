import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'

import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Queue, Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { relayCryptoLayer } from '../src/channel.ts'
import { type DeviceCredentials, pairDevice, RelaySocket } from '../src/client.ts'
import { devicesConfirm, devicesList, devicesPair, type RelayEvent, relayServe } from '../src/contracts.ts'
import { PairingLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'
import { waitingRefusal } from '../src/refusals.ts'

/** Crockford base32: no I, L, O or U, so a person reading a code aloud cannot swap it with 1, 0 or another letter. */
const crockford = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/

/** `@default` reads threads. The runtime passes its real `exposureOf`. */
const expandExposure = (options: { readonly expose: ReadonlyArray<string> }) =>
  options.expose.flatMap(entry => (entry === '@default' ? ['threads.list', 'threads.get', 'devices.self'] : [entry]))

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

/** A Node relay on loopback, an installation behind it, and every event `notre serve` would print. */
const installation = Effect.gen(function* () {
  const relay = yield* serveRelay({})
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    relayPlugin({ url: relay.wsUrl, appUrl: 'https://app.notrecode.test/', expandExposure, revocationCheckSeconds: 1 }),
  ])
  const events = yield* Queue.unbounded<RelayEvent>()
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => Effect.andThen(event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void, Queue.offer(events, event))),
    Effect.forkScoped,
  )
  yield* Deferred.await(connected)

  const pair = (input: { readonly confirm?: boolean } = {}) =>
    Effect.gen(function* () {
      const pairing = yield* kernel.invoke(devicesPair, input)

      const link = PairingLinks.parse(pairing.link)
      if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
      return link.value
    })
  return { relay, kernel, events, pair }
})

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

const environment = Layer.mergeAll(database, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

const provided = <A, E, R extends Layer.Success<typeof environment> | Scope.Scope>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(environment))

const pairedEvent = (events: Queue.Queue<RelayEvent>) =>
  Queue.take(events).pipe(
    Effect.repeat({ until: event => event._tag === 'Paired' }),
    Effect.map(event => {
      if (event._tag !== 'Paired') throw new Error('no Paired event')
      return event
    }),
  )

describe('a device paired for confirmation', () => {
  it.live(
    'shows the same code on both sides, reaches nothing until the owner types it, and the code is refused when it differs',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, events, pair } = yield* installation
          const credentials = yield* pairDevice({ link: yield* pair({ confirm: true }), name: 'pixel' })
          assert.match(credentials.sas, crockford)

          const event = yield* pairedEvent(events)
          assert.strictEqual(event.sas, credentials.sas, 'the phone and the installation read one code')
          assert.strictEqual(event.deviceId, credentials.deviceId)
          assert.strictEqual(event.name, 'pixel')
          assert.strictEqual((yield* kernel.invoke(devicesList, {})).devices[0]?.confirmedAt, null)

          const refused = yield* Effect.flip(clientOf(credentials))
          assert.strictEqual(refused._tag, 'Unauthenticated')
          const reason = refused._tag === 'Unauthenticated' ? refused.reason : ''
          assert.include(reason, 'waiting for its owner')
          assert.include(reason, 'notre devices confirm')
          // The relay page tells "waiting to be let in" from "access ended" by this wording alone (`web/pairing.ts`).
          assert.strictEqual(reason, waitingRefusal)

          // A code that differs means someone sat between the two: it lets nothing in.
          const mismatch = yield* Effect.flip(kernel.invoke(devicesConfirm, { id: credentials.deviceId, code: 'ZZZZ-ZZZZ' }))
          assert.include(mismatch.message, 'does not match')
          assert.strictEqual((yield* Effect.flip(clientOf(credentials)))._tag, 'Unauthenticated')

          const confirmed = yield* kernel.invoke(devicesConfirm, { id: credentials.deviceId, code: credentials.sas })
          assert.isNotNull(confirmed.confirmedAt)
          const threads = yield* (yield* clientOf(credentials)).invoke(threadsList, {})
          assert.deepStrictEqual(threads.threads, [])
        }),
      ),
    10_000,
  )

  it.live(
    'accepts the code without its dash and in any case, because a person types what the screen shows',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pair } = yield* installation
          const credentials = yield* pairDevice({ link: yield* pair({ confirm: true }), name: 'pixel' })
          const typed = credentials.sas.toLowerCase().replace('-', ' ')
          const confirmed = yield* kernel.invoke(devicesConfirm, { id: credentials.deviceId, code: typed })
          assert.isNotNull(confirmed.confirmedAt)
          yield* clientOf(credentials)
        }),
      ),
    10_000,
  )

  it.live(
    'a pairing that did not ask for confirmation admits the device at once',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pair } = yield* installation
          const credentials = yield* pairDevice({ link: yield* pair(), name: 'phone' })
          assert.match(credentials.sas, crockford)
          assert.isNotNull((yield* kernel.invoke(devicesList, {})).devices[0]?.confirmedAt)
          yield* clientOf(credentials)
        }),
      ),
    10_000,
  )
})
