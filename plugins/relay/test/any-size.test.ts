import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { relayCryptoLayer } from '../src/channel.ts'
import { pairDevice, RelaySocket } from '../src/client.ts'
import { devicesPair, relayServe } from '../src/contracts.ts'
import { PairingLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'

/** Answers the text it was given, so one call carries the same size up and down. */
const echo = defineOperation({
  id: 'test.echo',
  kind: 'query',
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
})

/** Answers `size` characters to a small question, as opening a long draft does. */
const long = defineOperation({
  id: 'test.long',
  kind: 'query',
  input: Schema.Struct({ size: Schema.Int }),
  output: Schema.Struct({ text: Schema.String }),
})

const sources = definePlugin({
  id: 'relay-any-size-sources',
  version: '1.0.0',
  operations: [echo, long],
  setup: Effect.succeed([
    contribute(echo).impl({ name: 'impl', run: input => Effect.succeed(input) }),
    contribute(long).impl({ name: 'impl', run: input => Effect.succeed({ text: 'é'.repeat(input.size) }) }),
  ]),
})

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const environment = Layer.mergeAll(database, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

/** A device paired through a loopback relay with its default limits, connected with the ordinary transport client. */
const phone = Effect.gen(function* () {
  const relay = yield* serveRelay({})
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    sources,
    relayPlugin({ url: relay.wsUrl, appUrl: 'https://app.notrecode.test/', expandExposure: options => options.expose }),
  ])
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
    Effect.forkScoped,
  )
  yield* Deferred.await(connected)
  const pairing = yield* kernel.invoke(devicesPair, { expose: [echo.id, long.id] })
  const link = PairingLinks.parse(pairing.link)
  if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
  const credentials = yield* pairDevice({ link: link.value, name: 'phone' })

  return yield* connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))
})

describe('a message larger than one relay frame', () => {
  it.live('an answer of several megabytes reaches the phone whole, and the next call uses the same connection', () =>
    Effect.gen(function* () {
      const client = yield* phone
      const answer = yield* client.invoke(long, { size: 1_500_000 })
      assert.strictEqual(answer.text.length, 1_500_000)
      assert.isTrue(answer.text === 'é'.repeat(1_500_000), 'no character is lost where two parts meet')
      assert.strictEqual((yield* client.invoke(echo, { text: 'still here' })).text, 'still here')
    }).pipe(Effect.scoped, Effect.provide(environment)),
  )

  it.live('a phone sends several megabytes in one call, and gets them back unchanged', () =>
    Effect.gen(function* () {
      const client = yield* phone
      const text = Array.from({ length: 300_000 }, (_, index) => `${index}`).join(' ')
      assert.isAbove(text.length, 1024 * 1024, 'larger than the largest frame the relay takes')
      assert.isTrue((yield* client.invoke(echo, { text })).text === text)
    }).pipe(Effect.scoped, Effect.provide(environment)),
  )
})
