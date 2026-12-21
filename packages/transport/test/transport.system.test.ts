import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { errorHints } from '@notrecode/kernel/hints'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Deferred, type Duration, Effect, Exit, Fiber, Layer, Queue, Ref, Schedule, Scope, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Socket } from 'effect/socket'
import { connect } from '../src/client.ts'
import { type Authenticated, type Exposure, layerStaticTokens, type RunningServer, serve } from '../src/index.ts'
import { decodeServerFrame, encodeClientFrame } from '../src/protocol.ts'
import { extraPlugin, hang, itemsGet, logAppend, logWatch, makeFixtures, NotFound, secretRead, seqAppend, seqWatch, ticks, whoami } from './fixtures.ts'

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const ci: Authenticated = { participant: { id: 'bot:ci', kind: 'bot', onBehalfOf: alice.participant }, scope: {} }
const tokens = new Map([
  ['alice-token', alice],
  ['ci-token', ci],
])

const exposed: Exposure = ['test.whoami', 'items.get', 'test.hang', 'test.ticks', 'log.append', 'log.watch', 'test.seq.append', 'test.seq.watch']

const fast = Schedule.spaced('10 millis')

const serveKernel = (options: {
  readonly kernel: KernelShape
  readonly expose?: Exposure
  readonly helloTimeout?: Duration.Input
  readonly health?: boolean
}) =>
  serve({ expose: options.expose ?? exposed, helloTimeout: options.helloTimeout, health: options.health }).pipe(
    Effect.provideService(Kernel, options.kernel),
    Effect.provide(layerStaticTokens(tokens)),
  )

const start = (options: { readonly expose?: Exposure; readonly helloTimeout?: Duration.Input; readonly health?: boolean } = {}) =>
  Effect.gen(function* () {
    const fixtures = yield* makeFixtures
    const kernel = yield* makeKernel([fixtures.plugin])
    const server = yield* serveKernel({ kernel, ...options })

    return { ...fixtures, kernel, server }
  })

const post = (options: { readonly url: string; readonly operation: string; readonly body: unknown; readonly token?: string }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(`${options.url}/invoke/${options.operation}`).pipe(
      HttpClientRequest.bodyText(JSON.stringify(options.body), 'application/json'),
      HttpClientRequest.setHeader('x-correlation-id', 'corr-http'),
    )
    const response = yield* client.execute(
      options.token === undefined ? request : HttpClientRequest.setHeader(request, 'authorization', `Bearer ${options.token}`),
    )

    return { status: response.status, body: yield* response.json }
  }).pipe(Effect.orDie)

const getStatus = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient

    return (yield* client.execute(HttpClientRequest.get(url))).status
  }).pipe(Effect.orDie)

const firstOf = <A, E>(stream: Stream.Stream<A, E>, predicate: (value: A) => boolean) => Stream.runDrain(Stream.take(Stream.filter(stream, predicate), 1))

/**
 * A client that dials whichever server is current. A restarted server binds a fresh free port instead of the one its
 * predecessor freed: once freed, that ephemeral port can become any outbound socket's local port (the reconnecting
 * client's own included), and listening on it again fails with EADDRINUSE.
 */
const connectFollowing = (initial: RunningServer, options: Parameters<typeof connect>[1]) =>
  Effect.gen(function* () {
    const dial = yield* Socket.WebSocketConstructor
    const target = { url: initial.wsUrl }
    const client = yield* connect(initial.wsUrl, options).pipe(
      Effect.provideService(Socket.WebSocketConstructor, (_url: string, protocols?: Socket.WebSocketConstructorOptions) => dial(target.url, protocols)),
    )

    return { client, moveTo: (server: RunningServer) => Effect.sync(() => (target.url = server.wsUrl)) }
  })

describe('transport over a loopback socket', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer), { excludeTestServices: true })(it => {
    it.effect('nothing runs before a successful Hello: bad tokens, early frames and silent sockets are rejected', () =>
      Effect.gen(function* () {
        const installation = yield* start({ expose: () => true, helloTimeout: '50 millis' })
        const refused = yield* Effect.flip(connect(installation.server.wsUrl, { token: 'stolen' }))
        assert.strictEqual(refused._tag, 'Unauthenticated')

        const rawFirstFrame = (frames: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const socket = yield* Socket.makeWebSocket(installation.server.wsUrl)
            const pull = yield* Socket.readerString(socket)
            const writer = yield* socket.writer
            yield* Effect.forEach(frames, frame => writer.write(frame), { discard: true })
            const [first] = yield* pull
            const closed = yield* Effect.flip(pull)

            return { first: yield* decodeServerFrame(first), closed: closed.reason }
          }).pipe(Effect.scoped)
        const early = yield* rawFirstFrame([encodeClientFrame({ _tag: 'Invoke', id: 'r1', operation: secretRead.id, input: {} })])
        assert.strictEqual(early.first._tag, 'Rejected')
        assert.deepInclude(early.closed, { _tag: 'SocketCloseError', code: 4401 })
        const silent = yield* Effect.gen(function* () {
          const socket = yield* Socket.makeWebSocket(installation.server.wsUrl)
          return yield* Effect.flip(Socket.readerString(socket).pipe(Effect.flatMap(pull => pull)))
        }).pipe(Effect.scoped)
        // A missed Hello deadline is a drop, not a refusal: no `Rejected`, so a client frozen past it dials again.
        assert.deepInclude(silent.reason, { _tag: 'SocketCloseError', code: 4400 }, 'a socket that never says Hello is closed after helloTimeout')
        assert.strictEqual(yield* Ref.get(installation.secretReads), 0, 'the early Invoke never dispatched')

        const url = installation.server.url
        assert.strictEqual((yield* post({ url, operation: secretRead.id, body: {} })).status, 401)
        assert.strictEqual((yield* post({ url, operation: secretRead.id, body: {}, token: 'stolen' })).status, 401)
        assert.deepStrictEqual(yield* post({ url, operation: secretRead.id, body: {}, token: 'alice-token' }), { status: 200, body: 'secret' })
        assert.strictEqual(yield* Ref.get(installation.secretReads), 1)
      }),
    )

    it.effect('GET /health answers only when the server opts in, and needs no token', () =>
      Effect.gen(function* () {
        const off = yield* start()
        assert.strictEqual(yield* getStatus(`${off.server.url}/health`), 404, 'health is opt-in')
        const on = yield* start({ health: true })
        assert.strictEqual(yield* getStatus(`${on.server.url}/health`), 200)
      }),
    )

    it.effect('provenance is stamped from the authenticated token, never from the payload', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        assert.deepStrictEqual(client.participant, alice.participant)
        assert.deepStrictEqual(yield* client.invoke(whoami, {}, { correlationId: 'corr-ws' }), {
          participant: 'alice',
          kind: 'human',
          project: 'p1',
          correlationId: 'corr-ws',
        })
        const forged = yield* post({ url: installation.server.url, operation: whoami.id, body: { participant: 'alice', kind: 'human' }, token: 'ci-token' })
        assert.deepStrictEqual(forged, { status: 200, body: { participant: 'bot:ci', kind: 'bot', project: 'none', correlationId: 'corr-http' } })
      }),
    )

    it.effect('only exposed operations are reachable: a list denies everything else, a predicate sees the operation', () =>
      Effect.gen(function* () {
        const listed = yield* start()
        const client = yield* connect(listed.server.wsUrl, { token: 'alice-token' })
        const denied = yield* Effect.flip(client.invoke(secretRead, {}))
        assert.instanceOf(denied, OperationDenied)
        assert.include(denied instanceof OperationDenied ? denied.reason : '', 'not exposed')
        assert.strictEqual((yield* post({ url: listed.server.url, operation: secretRead.id, body: {}, token: 'alice-token' })).status, 403)
        const unknown = yield* post({ url: listed.server.url, operation: 'nope.nope', body: {}, token: 'alice-token' })
        assert.strictEqual(unknown.status, 403, 'an unknown operation looks like an unexposed one')
        assert.strictEqual(yield* Ref.get(listed.secretReads), 0)

        const queriesOnly = yield* start({ expose: operation => operation.kind === 'query' && operation.id !== secretRead.id })
        const reader = yield* connect(queriesOnly.server.wsUrl, { token: 'alice-token' })
        assert.strictEqual((yield* reader.invoke(whoami, {})).participant, 'alice')
        assert.strictEqual((yield* Effect.flip(reader.invoke(logAppend, { text: 'x' })))._tag, 'OperationDenied')
        const unknownByPredicate = yield* post({ url: queriesOnly.server.url, operation: 'nope.nope', body: {}, token: 'alice-token' })
        assert.strictEqual(unknownByPredicate.status, 403)
      }),
    )

    it.effect("typed errors round-trip: the operation's own error arrives as its class, values keep their Schema types", () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        const found = yield* client.invoke(itemsGet, { id: 'i1' })
        assert.instanceOf(found.at, Date)
        const missing = yield* Effect.flip(client.invoke(itemsGet, { id: 'nope' }))
        assert.instanceOf(missing, NotFound)
        assert.deepStrictEqual(missing instanceof NotFound ? missing.id : undefined, 'nope')
        const overHttp = yield* post({ url: installation.server.url, operation: itemsGet.id, body: { id: 'nope' }, token: 'alice-token' })
        assert.deepStrictEqual(overHttp, {
          status: 422,
          body: { _tag: 'OperationFailed', operationId: 'items.get', error: { _tag: 'NotFound', id: 'nope' }, hint: errorHints.failed('items.get') },
        })
        assert.strictEqual((yield* post({ url: installation.server.url, operation: itemsGet.id, body: { id: 42 }, token: 'alice-token' })).status, 400)
      }),
    )

    it.effect('streams deliver elements; ending a stream or interrupting a call cancels it on the server', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        assert.deepStrictEqual(Array.from(yield* Stream.runCollect(Stream.take(client.stream(ticks, {}), 1))), [1])
        yield* Deferred.await(installation.streamCancelled)

        const call = yield* Effect.forkChild(client.invoke(hang, {}))
        yield* Deferred.await(installation.hangStarted)
        yield* Fiber.interrupt(call)
        yield* Deferred.await(installation.invokeCancelled)
      }),
    )

    it.effect('a reconnecting client resubscribes with its last cursor and receives no duplicates', () =>
      Effect.gen(function* () {
        const fixtures = yield* makeFixtures
        const kernel = yield* makeKernel([fixtures.plugin])
        const firstServerScope = yield* Scope.make()
        const firstServer = yield* serveKernel({ kernel }).pipe(Scope.provide(firstServerScope))
        const { client, moveTo } = yield* connectFollowing(firstServer, { token: 'alice-token', reconnect: fast })
        const received = yield* Queue.unbounded<typeof logAppend.output.Type>()
        yield* client.stream(logWatch, {}).pipe(
          Stream.runForEach(item => Queue.offer(received, item)),
          Effect.forkScoped,
        )
        const append = (text: string) => kernel.invoke(logAppend, { text })
        const next = (count: number) => Effect.map(Queue.takeN(received, count), items => items.map(item => `${item.cursor}:${item.text}`))

        yield* append('a')
        yield* append('b')
        assert.deepStrictEqual(yield* next(2), ['1:a', '2:b'])

        yield* Scope.close(firstServerScope, Exit.void)
        yield* firstOf(client.status, status => status === 'reconnecting')
        yield* append('c')
        yield* append('d')
        yield* moveTo(yield* serveKernel({ kernel }))
        yield* firstOf(client.status, status => status === 'connected')
        yield* append('e')
        assert.deepStrictEqual(yield* next(3), ['3:c', '4:d', '5:e'])
        yield* append('f')
        assert.deepStrictEqual(yield* next(1), ['6:f'], 'nothing replayed before the next live item')
        assert.strictEqual(yield* Queue.size(received), 0)
      }),
    )

    it.effect('a reconnect resumes a numeric-seq watch through the kernel resume contract: incrementally, no duplicates', () =>
      Effect.gen(function* () {
        const fixtures = yield* makeFixtures
        const kernel = yield* makeKernel([fixtures.plugin])
        const firstServerScope = yield* Scope.make()
        const firstServer = yield* serveKernel({ kernel }).pipe(Scope.provide(firstServerScope))
        const { client, moveTo } = yield* connectFollowing(firstServer, { token: 'alice-token', reconnect: fast })
        const received = yield* Queue.unbounded<typeof seqWatch.output.Type>()
        yield* client.stream(seqWatch, {}).pipe(
          Stream.runForEach(item => Queue.offer(received, item)),
          Effect.forkScoped,
        )
        const append = (text: string) => Effect.asVoid(kernel.invoke(seqAppend, { text }))
        const next = (count: number) => Effect.map(Queue.takeN(received, count), items => items.map(item => `${item.seq}:${item.text}`))

        yield* append('a')
        yield* append('b')
        assert.deepStrictEqual(yield* next(2), ['1:a', '2:b'])

        yield* Scope.close(firstServerScope, Exit.void)
        yield* firstOf(client.status, status => status === 'reconnecting')
        yield* append('c')
        yield* append('d')
        yield* moveTo(yield* serveKernel({ kernel }))
        yield* firstOf(client.status, status => status === 'connected')
        // The client's cursor is the string "2"; the operation's `resume.from` turns it back into the numeric input cursor.
        yield* append('e')
        assert.deepStrictEqual(yield* next(3), ['3:c', '4:d', '5:e'], 'the socket resumed after seq 2, not from the original input')
        assert.strictEqual(yield* Queue.size(received), 0, 'nothing from before the drop was replayed')
      }),
    )

    it.effect('the client follows kernel generations: Welcome carries the current one, a reload sends a Generation frame', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        const generations = yield* Queue.unbounded<{ readonly id: number; readonly added: ReadonlyArray<string> }>()
        yield* client.generations.pipe(
          Stream.runForEach(info => Queue.offer(generations, { id: info.id, added: info.changes.added })),
          Effect.forkScoped,
        )
        const welcome = yield* Queue.take(generations)
        assert.strictEqual(welcome.id, (yield* installation.kernel.generation).id)
        const reloaded = yield* installation.kernel.reload([installation.plugin, extraPlugin])
        assert.deepStrictEqual(yield* Queue.take(generations), { id: reloaded.id, added: ['extra'] })
        assert.notStrictEqual(reloaded.id, welcome.id)
      }),
    )
  })
})
