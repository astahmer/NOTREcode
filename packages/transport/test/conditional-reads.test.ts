import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { Deferred, Duration, Effect, Layer, Queue, Ref, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { connect } from '../src/client.ts'
import { type AnswerStore, type ConditionalReads, makeConditionalReads, type StoredAnswer } from '../src/conditional-reads.ts'
import { type Authenticated, type Exposure, JoinWindow, layerStaticTokens, type ProtocolRange, serve } from '../src/index.ts'
import { decodeServerFrame, encodeClientFrame } from '../src/protocol.ts'

/**
 * Conditional reads: a client that holds a read's answer sends its etag, and a server whose answer is unchanged replies
 * `NotModified` with no body. A second tab or a reload of the page then pays a few bytes for each catalog instead of the
 * whole catalog. A client without them sees the frames it always did.
 */

const catalog = defineOperation({ id: 'catalog.list', kind: 'query', input: Schema.Struct({}), output: Schema.Array(Schema.String) })

/** Two elements one after the other, and then nothing: the second waits for whatever leaves next. */
const changes = defineOperation({ id: 'catalog.changes', kind: 'stream', input: Schema.Struct({}), output: Schema.Finite })

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const bob: Authenticated = { participant: { id: 'bob', kind: 'human' }, scope: { project: 'p1' } }
const tokens = new Map([
  ['alice-token', alice],
  ['bob-token', bob],
])
const exposed: Exposure = ['catalog.list', 'catalog.changes', 'extra.list']
const legacyRange: ProtocolRange = { min: 1, max: 2 }

/** A plugin that adds the one operation `id`. */
const extra = (id: string) =>
  definePlugin({
    id: 'extra',
    version: '1.0.0',
    operations: [defineOperation({ id, kind: 'query', input: Schema.Struct({}), output: Schema.String })],
    setup: Effect.succeed([]),
  })

/** About 40 kB: what one catalog weighs on the wire. */
const entries = (version: number) => Array.from({ length: 1000 }, (_, index) => `entry ${index} of version ${version} padded out`)

const memoryStore = () => {
  const entries = new Map<string, StoredAnswer>()
  const store: AnswerStore = {
    get: key => Effect.sync(() => entries.get(key)),
    put: (key, answer) => Effect.sync(() => void entries.set(key, answer)),
    clear: Effect.sync(() => entries.clear()),
  }
  /** The read answers held, without the contract fingerprints every connection stores beside them. */
  const reads = () => [...entries].filter(([key]) => key !== 'contracts')
  return { store, entries, reads }
}

/** What every socket this layer opens receives, so a test reads what one call cost on the wire. */
const countingSockets = (received: { bytes: number; readonly frames: Array<string> }) =>
  Layer.effect(Socket.WebSocketConstructor)(
    Effect.map(Effect.service(Socket.WebSocketConstructor), make => (url: string) => {
      const socket = make(url)
      socket.addEventListener('message', event => {
        if (typeof event.data !== 'string') return
        received.bytes += event.data.length
        received.frames.push(event.data)
      })
      return socket
    }),
  ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))

const start = () =>
  Effect.gen(function* () {
    const version = yield* Ref.make(1)
    const runs = yield* Ref.make(0)
    const plugin = definePlugin({
      id: 'catalog',
      version: '1.0.0',
      operations: [catalog, changes],
      setup: Effect.succeed([
        contribute(catalog).impl({
          name: 'impl',
          run: () => Ref.update(runs, count => count + 1).pipe(Effect.andThen(Ref.get(version)), Effect.map(entries)),
        }),
        contribute(changes).impl({ name: 'impl', run: () => Stream.concat(Stream.make(1, 2), Stream.never) }),
      ]),
    })
    const kernel = yield* makeKernel([plugin])
    const server = yield* serve({ expose: exposed, port: 0 }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(tokens)))
    const received = { bytes: 0, frames: new Array<string>() }
    const open = (connectOptions: { readonly token?: string; readonly reads?: ConditionalReads }) =>
      connect(server.wsUrl, { token: connectOptions.token ?? 'alice-token' }).pipe(
        Effect.provide(
          connectOptions.reads === undefined ? countingSockets(received) : connectOptions.reads.layer.pipe(Layer.provide(countingSockets(received))),
        ),
      )
    /** The bytes one read cost on the wire, and its answer. */
    const measure = <A, E>(read: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const before = received.bytes
        const value = yield* read

        return { value, bytes: received.bytes - before }
      })

    /** The `Welcome` of the newest connection, as JSON text. */
    const lastWelcome = () => received.frames.findLast(frame => frame.startsWith('{"_tag":"Welcome"')) ?? ''

    /** The kernel's next generation: the same plugin, with `others` beside it. */
    const reload = (others: ReadonlyArray<Plugin>) => kernel.reload([plugin, ...others])

    return { server, version, runs, open, received, reload, measure, lastWelcome }
  })

describe('conditional reads', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('a read the page already holds is answered NotModified, under 1 kB, and still runs on the server', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const client = yield* t.open({ reads: makeConditionalReads({ revalidate: ['catalog.*'] }) })
        const first = yield* t.measure(client.invoke(catalog, {}))
        const second = yield* t.measure(client.invoke(catalog, {}))
        assert.isAbove(first.bytes, 30_000, 'the first read carries the catalog')
        assert.isBelow(second.bytes, 1024, 'the second read carries no body')
        assert.deepStrictEqual(second.value, first.value)
        assert.strictEqual(yield* Ref.get(t.runs), 2, 'the server computed both reads')
      }).pipe(Effect.scoped),
    )

    it.effect('an answer that travels behind another frame in one message is still read', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const shared = memoryStore()
        /** One connection whose only read finds the stream's second element waiting to leave, and the message that carried both. */
        const readBehindAnElement = Effect.gen(function* () {
          const client = yield* t.open({ reads: makeConditionalReads({ revalidate: ['catalog.list'], store: shared.store }) })
          const seen = yield* Queue.unbounded<number>()
          yield* client.stream(changes, {}).pipe(
            Stream.runForEach(element => Queue.offer(seen, element)),
            Effect.forkScoped,
          )
          assert.strictEqual(yield* Queue.take(seen), 1)
          const value = yield* client.invoke(catalog, {})
          assert.strictEqual(yield* Queue.take(seen), 2)

          return { value, message: t.received.frames.findLast(message => message.includes('\n')) ?? '' }
        })

        const first = yield* t.open({ reads: makeConditionalReads({ revalidate: ['catalog.list'], store: shared.store }) })
        yield* first.invoke(catalog, {})
        yield* Effect.yieldNow
        const unchanged = yield* readBehindAnElement
        assert.match(unchanged.message, /^\{"_tag":"Element".*\n\{"_tag":"NotModified"/u)
        assert.deepStrictEqual(unchanged.value, entries(1))

        yield* Ref.set(t.version, 2)
        const whole = yield* readBehindAnElement
        assert.match(whole.message, /^\{"_tag":"Element".*\n\{"_tag":"Result"/u)
        yield* Effect.yieldNow
        assert.deepStrictEqual(
          shared.reads().map(([, answer]) => answer.value),
          [entries(2)],
          'the whole answer is kept for the next read',
        )
        // Long enough that the second element never leaves on its own while the test runs.
      }).pipe(Effect.provideService(JoinWindow, Duration.minutes(1)), Effect.scoped),
    )

    it.effect('a frame for a socket that is closing is dropped, at once or after its lookup in the store', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const sentIn = new Array<number>()
        const recordingSockets = Layer.effect(Socket.WebSocketConstructor)(
          Effect.map(Effect.service(Socket.WebSocketConstructor), make => (url: string) => {
            const socket = make(url)
            const send = socket.send.bind(socket)
            socket.send = data => {
              sentIn.push(socket.readyState)
              send(data)
            }
            return socket
          }),
        ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
        const lookedUp = yield* Deferred.make<void>()
        const store: AnswerStore = { ...memoryStore().store, get: () => Effect.as(Deferred.await(lookedUp), undefined) }
        const make = yield* Effect.service(Socket.WebSocketConstructor).pipe(
          Effect.provide(makeConditionalReads({ revalidate: [], store }).layer.pipe(Layer.provide(recordingSockets))),
        )
        const socket = make(t.server.wsUrl)
        const heard = (type: 'open' | 'close') => Effect.callback<void>(resume => socket.addEventListener(type, () => resume(Effect.void), { once: true }))
        yield* heard('open')
        const ping = encodeClientFrame({ _tag: 'Cancel', id: 'none' })
        socket.send(ping)
        assert.deepStrictEqual(sentIn, [1], 'an open socket gets the frame')

        socket.close(1000)
        assert.strictEqual(socket.readyState, 2)
        socket.send(ping)
        // `Hello` waits for the store: the socket is closed by the time its frame is ready.
        socket.send(encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol: legacyRange }))
        yield* heard('close')
        yield* Deferred.succeed(lookedUp, undefined)
        yield* Effect.promise(() => new Promise(resolve => setImmediate(resolve)))
        assert.deepStrictEqual(sentIn, [1], 'a closing or closed one gets nothing')
      }).pipe(Effect.scoped),
    )

    it.effect('a second client sharing the store is answered NotModified on its first read', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const shared = memoryStore()
        const firstTab = yield* t.open({ reads: makeConditionalReads({ revalidate: ['catalog.list'], store: shared.store }) })
        const expected = yield* firstTab.invoke(catalog, {})
        // The store is written beside the answer, not before it.
        yield* Effect.yieldNow
        assert.strictEqual(shared.reads().length, 1)
        assert.isTrue(
          shared.reads().every(([key]) => key.startsWith('alice\n')),
          'keyed on the participant',
        )
        const secondTab = yield* t.open({ reads: makeConditionalReads({ revalidate: ['catalog.list'], store: shared.store }) })
        const read = yield* t.measure(secondTab.invoke(catalog, {}))
        assert.isBelow(read.bytes, 1024)
        assert.deepStrictEqual(read.value, expected)
      }).pipe(Effect.scoped),
    )

    it.effect('an answer that changed (a plugin install bumps the generation) comes back whole and replaces the stored one', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const shared = memoryStore()
        const client = yield* t.open({ reads: makeConditionalReads({ revalidate: ['catalog.list'], store: shared.store }) })
        yield* client.invoke(catalog, {})
        yield* Ref.set(t.version, 2)
        const changed = yield* t.measure(client.invoke(catalog, {}))
        assert.isAbove(changed.bytes, 30_000)
        assert.deepStrictEqual(changed.value, entries(2))
        yield* Effect.yieldNow
        assert.deepStrictEqual(
          shared.reads().map(([, answer]) => answer.value),
          [entries(2)],
        )
      }).pipe(Effect.scoped),
    )

    it.effect('another participant never reads what one participant stored', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const shared = memoryStore()
        const alices = yield* t.open({ reads: makeConditionalReads({ revalidate: ['catalog.list'], store: shared.store }) })
        yield* alices.invoke(catalog, {})
        yield* Effect.yieldNow
        const bobs = yield* t.open({ token: 'bob-token', reads: makeConditionalReads({ revalidate: ['catalog.list'], store: shared.store }) })
        const read = yield* t.measure(bobs.invoke(catalog, {}))
        assert.isAbove(read.bytes, 30_000, "bob's first read carries the whole answer")
      }).pipe(Effect.scoped),
    )

    it.effect('a refused token clears the store', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const shared = memoryStore()
        shared.entries.set('alice\ncatalog.list\n{}', { etag: 'e', value: ['kept'] })
        const refused = yield* Effect.flip(t.open({ token: 'revoked', reads: makeConditionalReads({ revalidate: ['catalog.list'], store: shared.store }) }))
        assert.strictEqual(refused._tag, 'Unauthenticated')
        assert.strictEqual(shared.entries.size, 0)
      }).pipe(Effect.scoped),
    )

    it.effect('a client without conditional reads reads whole answers and a Welcome with no etag', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const client = yield* t.open({})
        assert.notInclude(t.lastWelcome(), '"contractsEtag"')
        const first = yield* t.measure(client.invoke(catalog, {}))
        const second = yield* t.measure(client.invoke(catalog, {}))
        assert.isAbove(second.bytes, 30_000)
        assert.deepStrictEqual(second.value, first.value)
      }).pipe(Effect.scoped),
    )

    it.effect('a client holding the contract fingerprints gets a Welcome without them, and still checks its calls', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const shared = memoryStore()
        yield* t.open({ reads: makeConditionalReads({ revalidate: [], store: shared.store }) })
        assert.include(t.lastWelcome(), '"contracts":{')
        yield* Effect.yieldNow
        assert.isDefined(shared.entries.get('contracts'))
        const secondTab = yield* t.open({ reads: makeConditionalReads({ revalidate: [], store: shared.store }) })
        assert.notInclude(t.lastWelcome(), '"contracts"')
        assert.include(t.lastWelcome(), '"contractsEtag"')
        assert.deepStrictEqual(yield* secondTab.invoke(catalog, {}), entries(1))
      }).pipe(Effect.scoped),
    )

    it.effect('a new generation names the contract fingerprints only when one of them changed', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const client = yield* t.open({})
        const told = (generation: { readonly id: number }) =>
          client.generations.pipe(
            Stream.filter(seen => seen.id >= generation.id),
            Stream.runHead,
            Effect.map(() => t.received.frames.findLast(frame => frame.startsWith('{"_tag":"Generation"')) ?? ''),
          )
        const hidden = yield* t.reload([extra('hidden.list')])
        const same = yield* told(hidden)
        assert.include(same, '"Generation"')
        assert.notInclude(same, '"contracts"', 'an operation this caller cannot reach changes nothing it checks against')

        const shown = yield* t.reload([extra('extra.list')])
        assert.include(yield* told(shown), '"extra.list":')
        assert.deepStrictEqual(yield* client.invoke(catalog, {}), entries(1), 'the client still checks its calls')
      }).pipe(Effect.scoped),
    )

    it.effect('a held copy of the fingerprints is what the client checks calls against', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const shared = memoryStore()
        yield* t.open({ reads: makeConditionalReads({ revalidate: [], store: shared.store }) })
        yield* Effect.yieldNow
        const held = shared.entries.get('contracts')
        if (held === undefined) return assert.fail('the first client stored the fingerprints')
        // Same etag, other fingerprints: the server leaves them out, so the client checks against this copy.
        shared.entries.set('contracts', { etag: held.etag, value: { 'catalog.list': 'not-the-fingerprint' } })
        const client = yield* t.open({ reads: makeConditionalReads({ revalidate: [], store: shared.store }) })
        const refused = yield* Effect.flip(client.invoke(catalog, {}))
        assert.strictEqual(refused._tag, 'ProtocolError')
      }).pipe(Effect.scoped),
    )

    it.effect('a client that speaks 2 gets the Result frame it always did, byte for byte', () =>
      Effect.gen(function* () {
        const t = yield* start()
        const socket = yield* Socket.makeWebSocket(t.server.wsUrl)
        const pull = yield* Socket.readerString(socket)
        const writer = yield* socket.writer
        yield* writer.write(encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol: legacyRange }))
        const [welcomeRaw] = yield* pull
        const welcome = yield* decodeServerFrame(welcomeRaw)
        assert.strictEqual(welcome._tag === 'Welcome' ? welcome.protocol : undefined, 2)
        assert.notInclude(welcomeRaw, '"contractsEtag"')
        yield* writer.write(encodeClientFrame({ _tag: 'Invoke', id: 'r1', operation: 'catalog.list', input: {} }))
        const [resultRaw] = yield* pull
        assert.strictEqual(resultRaw, JSON.stringify({ _tag: 'Result', id: 'r1', output: entries(1) }))
      }).pipe(Effect.scoped),
    )
  })
})
