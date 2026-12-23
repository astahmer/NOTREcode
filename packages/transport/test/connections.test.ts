import { assert, describe, it } from '@effect/vitest'
import { Cause, Deferred, Duration, Effect, Queue } from 'effect'
import type { NonEmptyReadonlyArray } from 'effect/Array'
import { Socket } from 'effect/socket'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { TestClock } from 'effect/testing'
import { type Participant } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { makeConnectionRegistry, type ConnectionRegistry, type SessionRecord } from '../src/connections.ts'
import { connect } from '../src/client.ts'
import { JoinWindow, layerStaticTokens, serve, serveSocket } from '../src/index.ts'
import { framesOf } from '../src/frames.ts'
import { type ClientFrame, decodeServerFrame, encodeClientFrame } from '../src/protocol.ts'
import { burst, hang, makeFixtures, ticks, whoami } from './fixtures.ts'

const alice: Participant = { id: 'alice', kind: 'human' }

const tokens = new Map([['alice-token', { participant: alice, scope: {} }]])

/** Two ends of an in-memory socket: what a relay channel or a page's in-memory pipe looks like to the frame protocol. */
const socketPair = Effect.gen(function* () {
  const toServer = yield* Queue.unbounded<string, Cause.Done>()
  const toClient = yield* Queue.unbounded<string, Cause.Done>()

  const closed = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) })
  const upgrade = () => Effect.fail(new Socket.SocketError({ reason: new Socket.SocketUpgradeError({}) }))
  const reader = (inbox: Queue.Queue<string, Cause.Done>) =>
    Effect.succeed({
      pull: Queue.takeAll(inbox).pipe(Effect.catchTag('Done', () => Effect.fail(closed))),
      upgrade,
    })
  const write =
    (outbox: Queue.Queue<string, Cause.Done>) =>
    (chunk: Uint8Array | string | Socket.CloseEvent): Effect.Effect<void, Socket.SocketError> => {
      if (Socket.isCloseEvent(chunk)) return Effect.sync(() => void Queue.endUnsafe(outbox))
      const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
      return Queue.offer(outbox, text).pipe(Effect.flatMap(offered => (offered ? Effect.void : Effect.fail(closed))))
    }
  const writer = (outbox: Queue.Queue<string, Cause.Done>) =>
    Effect.succeed({
      write: write(outbox),
      writeAll: (chunks: NonEmptyReadonlyArray<string | Uint8Array>) => Effect.forEach(chunks, chunk => write(outbox)(chunk), { discard: true }),
    })
  const server = Socket.make({ reader: reader(toServer), writer: writer(toClient) })
  return {
    server,
    send: (frame: ClientFrame) => Queue.offer(toServer, encodeClientFrame(frame)).pipe(Effect.orDie),
    /** One message as it travelled, with every frame it holds. */
    message: () => Queue.take(toClient).pipe(Effect.flatMap(message => Effect.forEach(framesOf(message), frame => decodeServerFrame(frame)))),
    read: () => Queue.take(toClient).pipe(Effect.flatMap(decodeServerFrame)),
    close: () => Effect.sync(() => void Queue.endUnsafe(toServer)),
  }
})

/** Serves the frame protocol on one end of an in-memory pair and drives the other end with raw frames. */
const servePair = (options: { readonly connections?: ConnectionRegistry; readonly remoteAddress?: string }) =>
  Effect.gen(function* () {
    const fixtures = yield* makeFixtures
    const kernel = yield* makeKernel([fixtures.plugin])
    const pair = yield* socketPair
    yield* serveSocket({
      socket: pair.server,
      connectionId: 'c1',
      expose: () => true,
      connections: options.connections,
      remoteAddress: options.remoteAddress,
    }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(tokens)), Effect.forkScoped)

    return { ...pair, fixtures }
  })

const openedRecords = (registry: ConnectionRegistry) => {
  const records: Array<SessionRecord> = []
  const unsubscribe = registry.subscribeOpened(record => void records.push(record))
  return { records, unsubscribe }
}

describe('connection registry', () => {
  it.effect('a Hello carrying client info is recorded with the token participant and the peer address', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const opened = openedRecords(registry)
      const connection = yield* servePair({ connections: registry, remoteAddress: '203.0.113.7' })
      const client = { kind: 'cli', name: 'notre', version: '1.2.3', host: 'mac-studio', user: 'ada' } as const
      yield* connection.send({ _tag: 'Hello', token: 'alice-token', client })
      assert.strictEqual((yield* connection.read())._tag, 'Welcome')
      // The result proves the server finished opening the session: it opens it right after Welcome, before dispatching.
      yield* connection.send({ _tag: 'Invoke', id: 'r1', operation: whoami.id, input: {} })
      assert.strictEqual((yield* connection.read())._tag, 'Result')

      const records = registry.snapshot()
      assert.strictEqual(records.length, 1)
      const record = records[0]
      assert.strictEqual(record?.id, 'c1')
      assert.strictEqual(record?.transport, 'websocket')
      assert.deepStrictEqual(record?.participant, { id: 'alice', kind: 'human', installation: null })
      assert.deepStrictEqual(record?.client, client)
      assert.strictEqual(record?.via, 'token')
      assert.strictEqual(record?.remoteAddress, '203.0.113.7')
      assert.isTrue(record?.remote)
      assert.strictEqual(record?.calls, 1)
      assert.deepStrictEqual(record?.inFlight, [])
      assert.strictEqual(opened.records.length, 1, 'the opened listener sees the session once')
      opened.unsubscribe()
    }),
  )

  it.effect('an old client says Hello without client info and still connects', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const connection = yield* servePair({ connections: registry, remoteAddress: '127.0.0.1' })
      yield* connection.send({ _tag: 'Hello', token: 'alice-token' })
      assert.strictEqual((yield* connection.read())._tag, 'Welcome')
      yield* connection.send({ _tag: 'Invoke', id: 'r1', operation: whoami.id, input: {} })
      assert.strictEqual((yield* connection.read())._tag, 'Result')
      const record = registry.snapshot()[0]
      assert.isNull(record?.client)
      assert.strictEqual(record?.remote, false, 'a loopback caller is not remote')
    }),
  )

  it.effect('an in-flight call is listed with its operation and top-level thread, and leaves when cancelled', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const connection = yield* servePair({ connections: registry })
      yield* connection.send({ _tag: 'Hello', token: 'alice-token' })
      assert.strictEqual((yield* connection.read())._tag, 'Welcome')
      // The kernel's input schema for `test.hang` is empty; the registry reads the frame's raw top-level `thread` only.
      yield* connection.send({ _tag: 'Invoke', id: 'r1', operation: hang.id, input: { thread: 't1' } })
      yield* Deferred.await(connection.fixtures.hangStarted)

      const running = registry.snapshot()[0]
      assert.strictEqual(running?.calls, 1)
      assert.deepStrictEqual(
        running?.inFlight.map(call => ({ ...call, since: 0 })),
        [{ requestId: 'r1', operation: 'test.hang', kind: 'invoke', thread: 't1', since: 0 }],
      )

      const ended = yield* Deferred.make<SessionRecord>()
      registry.subscribeClosed(record => Deferred.doneUnsafe(ended, Effect.succeed(record)))
      yield* connection.send({ _tag: 'Cancel', id: 'r1' })
      yield* Deferred.await(connection.fixtures.invokeCancelled)
      // Closing the socket is the deterministic signal: the read loop handled Cancel before it saw the close frame.
      yield* connection.close()
      const closed = yield* Deferred.await(ended)
      assert.deepStrictEqual(closed.inFlight, [], 'the cancelled call left in-flight state')
      assert.strictEqual(closed.calls, 1)
      assert.deepStrictEqual(registry.snapshot(), [], 'a closed connection is forgotten')
    }),
  )

  it.effect('a stream is in flight with kind `stream`', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const connection = yield* servePair({ connections: registry })
      yield* connection.send({ _tag: 'Hello', token: 'alice-token' })
      assert.strictEqual((yield* connection.read())._tag, 'Welcome')
      yield* connection.send({ _tag: 'Stream', id: 's1', operation: ticks.id, input: {} })
      assert.strictEqual((yield* connection.read())._tag, 'Element')
      const running = registry.snapshot()[0]
      assert.deepStrictEqual(
        running?.inFlight.map(call => ({ requestId: call.requestId, operation: call.operation, kind: call.kind })),
        [{ requestId: 's1', operation: 'test.ticks', kind: 'stream' }],
      )
    }),
  )

  it.effect('closing the socket forgets the session and calls the closed listener once', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const connection = yield* servePair({ connections: registry })
      const closed = yield* Deferred.make<SessionRecord>()
      const calls: Array<string> = []
      registry.subscribeClosed(record => {
        calls.push(record.id)
        Deferred.doneUnsafe(closed, Effect.succeed(record))
      })
      yield* connection.send({ _tag: 'Hello', token: 'alice-token' })
      assert.strictEqual((yield* connection.read())._tag, 'Welcome')
      yield* connection.send({ _tag: 'Invoke', id: 'r1', operation: whoami.id, input: {} })
      assert.strictEqual((yield* connection.read())._tag, 'Result')
      yield* connection.close()
      const record = yield* Deferred.await(closed)
      assert.isNumber(record.closedAt)
      assert.deepStrictEqual(registry.snapshot(), [])
      assert.deepStrictEqual(calls, ['c1'])
    }),
  )

  it.effect('disconnect closes the session’s socket from the server side and forgets it; an unknown session is not found', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const connection = yield* servePair({ connections: registry })
      const closed = yield* Deferred.make<SessionRecord>()
      registry.subscribeClosed(record => void Deferred.doneUnsafe(closed, Effect.succeed(record)))
      yield* connection.send({ _tag: 'Hello', token: 'alice-token' })
      assert.strictEqual((yield* connection.read())._tag, 'Welcome')
      assert.isFalse(registry.disconnect('c2'))
      assert.isTrue(registry.disconnect('c1'))
      assert.strictEqual((yield* Deferred.await(closed)).id, 'c1')
      assert.deepStrictEqual(registry.snapshot(), [])
      assert.isFalse(registry.disconnect('c1'))
    }),
  )

  it.effect('without the option the protocol runs as before', () =>
    Effect.gen(function* () {
      const connection = yield* servePair({})
      yield* connection.send({ _tag: 'Hello', token: 'alice-token' })
      assert.strictEqual((yield* connection.read())._tag, 'Welcome')
      yield* connection.send({ _tag: 'Invoke', id: 'r1', operation: whoami.id, input: {} })
      const result = yield* connection.read()
      assert.strictEqual(result._tag, 'Result')
      assert.deepInclude(result._tag === 'Result' ? result.output : {}, { participant: 'alice' })
    }),
  )

  it.effect('over the session cap a connection is served untracked, never refused', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry({ maxSessions: 1 })
      const first = registry.open({ transport: 'websocket', participant: alice })
      first.started({ requestId: 'r1', operation: 'test.whoami', kind: 'invoke', input: {} })
      const second = registry.open({ transport: 'websocket', participant: alice })
      second.started({ requestId: 'r2', operation: 'test.whoami', kind: 'invoke', input: {} })
      second.close()
      assert.deepStrictEqual(
        registry.snapshot().map(record => record.calls),
        [1],
        'the first session is tracked; the one over the cap is not',
      )
    }),
  )
})

describe('client identification', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('`connect` says what the client is in its Hello, and the session records it', () =>
      Effect.gen(function* () {
        const fixtures = yield* makeFixtures
        const kernel = yield* makeKernel([fixtures.plugin])
        const registry = yield* makeConnectionRegistry()
        const server = yield* serve({ expose: () => true, connections: registry }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.provide(layerStaticTokens(tokens)),
        )
        const client = yield* connect(server.wsUrl, { token: 'alice-token', client: { kind: 'web', name: 'NOTREcode web' } })
        yield* client.invoke(whoami, {})
        const record = registry.snapshot()[0]
        assert.deepStrictEqual(record?.client, { kind: 'web', name: 'NOTREcode web' })
        assert.strictEqual(record?.transport, 'websocket')
        assert.strictEqual(record?.via, 'token')
        assert.strictEqual(record?.calls, 1)
      }),
    )
  })
})

describe('http client header', () => {
  const post = (options: { readonly url: string; readonly header?: string }) =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const request = HttpClientRequest.post(`${options.url}/invoke/${whoami.id}`).pipe(
        HttpClientRequest.bodyText('{}', 'application/json'),
        HttpClientRequest.setHeader('authorization', 'Bearer alice-token'),
      )
      const sent = options.header === undefined ? request : HttpClientRequest.setHeader(request, 'x-notrecode-client', options.header)
      const response = yield* client.execute(sent)
      assert.strictEqual(response.status, 200)
    }).pipe(Effect.orDie)

  it.effect('calls sharing the header share one session, calls counted, invalid headers ignored, idle sessions dropped', () =>
    Effect.gen(function* () {
      const fixtures = yield* makeFixtures
      const kernel = yield* makeKernel([fixtures.plugin])
      const registry = yield* makeConnectionRegistry({ httpIdleMillis: 60_000 })
      const server = yield* serve({ expose: () => true, port: 0, connections: registry }).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.provide(layerStaticTokens(tokens)),
      )
      const header = JSON.stringify({ kind: 'cli', name: 'notre', user: 'ada' })
      yield* post({ url: server.url, header })
      yield* post({ url: server.url, header })

      const records = registry.snapshot()
      assert.strictEqual(records.length, 1, 'two calls from the same client are one session')
      const record = records[0]
      assert.strictEqual(record?.transport, 'http')
      assert.strictEqual(record?.via, 'token')
      assert.strictEqual(record?.remote, false)
      assert.strictEqual(record?.calls, 2)
      assert.deepStrictEqual(record?.client, { kind: 'cli', name: 'notre', user: 'ada' })

      yield* post({ url: server.url, header: '{ not json' })
      const untracked = registry.snapshot().find(session => session.client === null)
      assert.isNotNull(untracked, 'an undecodable header is ignored, not an error')
      assert.strictEqual(untracked?.calls, 1)

      yield* TestClock.adjust('61 seconds')
      assert.deepStrictEqual(registry.snapshot(), [], 'an idle http session is dropped lazily')
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )

  it.effect('a CLI and an SDK call of one name and address are two clients, each with its own counters', () =>
    Effect.gen(function* () {
      const fixtures = yield* makeFixtures
      const kernel = yield* makeKernel([fixtures.plugin])
      const registry = yield* makeConnectionRegistry()
      const server = yield* serve({ expose: () => true, port: 0, connections: registry }).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.provide(layerStaticTokens(tokens)),
      )
      // One caller (alice, one address), two legitimate client kinds that both call themselves `notre`.
      const cli = JSON.stringify({ kind: 'cli', name: 'notre' })
      const sdk = JSON.stringify({ kind: 'sdk', name: 'notre' })
      yield* post({ url: server.url, header: cli })
      yield* post({ url: server.url, header: cli })
      yield* post({ url: server.url, header: sdk })

      const records = registry.snapshot()
      assert.deepStrictEqual(records.map(record => record.client?.kind).sort(), ['cli', 'sdk'], 'the kind is part of who a client is')
      const cliRecord = records.find(record => record.client?.kind === 'cli')
      const sdkRecord = records.find(record => record.client?.kind === 'sdk')
      assert.strictEqual(cliRecord?.calls, 2, 'a repeated CLI call reuses the CLI record instead of adding a row')
      assert.strictEqual(sdkRecord?.calls, 1)
      assert.strictEqual(cliRecord?.participant.id, 'alice')
      assert.strictEqual(sdkRecord?.participant.id, 'alice')
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )

  it.effect('one client keeps one row across versions, and anonymous calls share theirs', () =>
    Effect.gen(function* () {
      const fixtures = yield* makeFixtures
      const kernel = yield* makeKernel([fixtures.plugin])
      const registry = yield* makeConnectionRegistry()
      const server = yield* serve({ expose: () => true, port: 0, connections: registry }).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.provide(layerStaticTokens(tokens)),
      )
      // The same client upgraded between two calls: the version is metadata, not a new session.
      yield* post({ url: server.url, header: JSON.stringify({ kind: 'cli', name: 'notre', version: '1.0.0' }) })
      yield* post({ url: server.url, header: JSON.stringify({ kind: 'cli', name: 'notre', version: '1.1.0' }) })

      const upgraded = registry.snapshot()
      assert.strictEqual(upgraded.length, 1, 'a version bump does not add a row')
      assert.strictEqual(upgraded[0]?.calls, 2, 'both calls count on the one row')
      assert.strictEqual(upgraded[0]?.client?.version, '1.0.0', 'the row keeps the client it was opened with')

      // Two calls without the header are one anonymous client at that address, as before the kind joined the key.
      yield* post({ url: server.url })
      yield* post({ url: server.url })
      const records = registry.snapshot()
      assert.strictEqual(records.length, 2, 'the anonymous caller is its own row, next to the named one')
      const anonymous = records.find(record => record.client === null)
      assert.strictEqual(anonymous?.calls, 2, 'the two anonymous calls share one row')
      assert.strictEqual(anonymous?.participant.id, 'alice')
      assert.strictEqual(records.find(record => record.client !== null)?.calls, 2, 'the named client is untouched')
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )
})

describe('frames joined into one message', () => {
  const streamed = (protocol: number) =>
    Effect.gen(function* () {
      const connection = yield* servePair({}).pipe(Effect.provideService(JoinWindow, Duration.millis(50)))
      yield* connection.send({ _tag: 'Hello', token: 'alice-token', protocol: { min: protocol, max: protocol } })
      assert.strictEqual((yield* connection.read())._tag, 'Welcome')
      yield* connection.send({ _tag: 'Stream', id: 's1', operation: burst.id, input: { count: 5 }, credit: 64 })
      const messages: Array<ReadonlyArray<string>> = []
      while (messages.at(-1)?.at(-1) !== 'Complete') {
        const frames = yield* connection.message()
        messages.push(frames.map(frame => (frame._tag === 'Element' ? `Element ${JSON.stringify(frame.output)}` : frame._tag)))
      }

      return messages
    })

  it.effect('the first element goes at once, and the end of the stream takes the waiting ones along, in order', () =>
    Effect.gen(function* () {
      const messages = yield* streamed(3)
      const elements = messages.flat().slice(0, -1)
      assert.strictEqual(messages.length, 2)
      assert.strictEqual(messages[0]?.length, 1)
      assert.deepStrictEqual(messages.flat(), [...elements.toSorted(), 'Complete'])
      assert.strictEqual(new Set(elements).size, 5)
    }),
  )

  it.effect('a peer of an earlier protocol version still gets one frame per message', () =>
    Effect.gen(function* () {
      const messages = yield* streamed(2)
      assert.deepStrictEqual(
        messages.map(frames => frames.length),
        [1, 1, 1, 1, 1, 1],
      )
    }),
  )
})
