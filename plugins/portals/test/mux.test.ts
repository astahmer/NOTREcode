import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Layer, Option, Queue, Ref, Stream } from 'effect'
import { HttpClient, HttpServer, HttpServerError, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { Socket } from 'effect/socket'
import { PortalBrowserWebSocket } from '../src/browser.ts'
import { type PortalForwardOptions, forwardPortal } from '../src/forward.ts'
import { type PortalClient, type PortalDuplex, clientMux, serveMux } from '../src/mux.ts'
import { type PortalWsFrame, defaultMaxPayload, decodeWire, encodeWire, recordKind } from '../src/wire.ts'
import { numberOf, numbered, numberedSocket, pausedBrowser, sentBeforeStall } from './slow-reader.ts'

/**
 * The portal mux carries many HTTP exchanges and long-lived WebSocket frames over one channel of small binary records.
 * These tests run the real mux over an in-memory pipe against a real `effect/http` server (and its WebSocket echo), so a
 * framing bug, a lost frame or a reset path shows up as a wrong body instead of a mocked call count.
 */

/** Deterministic bytes: the same request twice returns the same body, so a byte-equal assertion means something. */
const bytesOf = (options: { readonly seed: number; readonly size: number }) =>
  Uint8Array.from({ length: options.size }, (_, index) => (options.seed + index * 31) % 251)

const concat = (left: Uint8Array, right: Uint8Array) => {
  const out = new Uint8Array(left.length + right.length)
  out.set(left)
  out.set(right, left.length)
  return out
}

const collectBytes = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.runFold(stream, () => new Uint8Array(0), concat)

/** A real loopback listener's port, closed when the test scope closes. */
const listenerPort = Effect.map(makeNodeHttpServer({ port: 0, host: '127.0.0.1' }), server => Number(new URL(HttpServer.formatAddress(server.address)).port))

/** A port nothing listens on: bind one, read its port, close it again. */
const closedPort = Effect.scoped(listenerPort)

interface Fixture {
  /** The loopback origin the fixture server was bound to, for absolute `Location` headers. */
  readonly base: Ref.Ref<string>
  /** How many upstream WebSocket connections the fixture accepted. */
  readonly sockets: Ref.Ref<number>
}

const headersRecord = (request: HttpServerRequest.HttpServerRequest) => {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(request.headers)) out[name] = value
  return out
}

/** Echoes every WebSocket frame, the shape Vite's HMR socket has after its `connected` greeting. */
const echoSocket = (state: Fixture, socket: Socket.Socket) =>
  Effect.scoped(
    Effect.gen(function* () {
      const reader = yield* socket.reader
      const writer = yield* socket.writer
      yield* Ref.update(state.sockets, count => count + 1)
      yield* Effect.gen(function* () {
        for (;;) {
          const frames = yield* reader.pull
          for (const frame of frames) yield* writer.write(frame)
        }
      }).pipe(Effect.catchTag('SocketError', () => Effect.void))
    }),
  ).pipe(Effect.as(HttpServerResponse.empty()))

/** The upstream dev server a portal forwards to: bodies, headers echo, an absolute redirect, a WebSocket echo. */
const fixtureApp = (
  state: Fixture,
): Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError.HttpServerError | Socket.SocketError, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const path = request.url.split('?')[0] ?? ''
    if (request.headers.upgrade?.toLowerCase() === 'websocket') {
      const socket = yield* request.upgrade
      return yield* echoSocket(state, socket)
    }
    const body = /^\/body\/(\d+)\/(\d+)$/.exec(path)
    if (body !== null) return HttpServerResponse.uint8Array(bytesOf({ seed: Number(body[1]), size: Number(body[2]) }))
    if (path === '/hello') return HttpServerResponse.text('hello portal')
    if (path === '/echo-headers') return HttpServerResponse.text(JSON.stringify(headersRecord(request)))
    if (path === '/echo-body') {
      const received = yield* request.text
      return HttpServerResponse.text(JSON.stringify({ contentType: request.headers['content-type'] ?? null, body: received }))
    }
    if (path === '/old') return HttpServerResponse.redirect(`${yield* Ref.get(state.base)}/new`)

    return HttpServerResponse.text('missing', { status: 404 })
  })

interface Harness {
  readonly client: PortalClient
  readonly fixtures: Fixture
  /** Records the host wrote, how many and the largest. */
  readonly hostRecords: Ref.Ref<number>
  readonly hostRecordMax: Ref.Ref<number>
  readonly port: number
  readonly origin: string
}

interface HarnessOptions {
  /** Forward to a port nothing listens on, to exercise the reset path. */
  readonly down?: boolean | undefined
}

const harness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const fixtures: Fixture = { base: yield* Ref.make(''), sockets: yield* Ref.make(0) }
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(fixtureApp(fixtures))
    const base = HttpServer.formatAddress(server.address)
    yield* Ref.set(fixtures.base, base)
    const upstream = Number(new URL(base).port)
    const port = options.down === true ? yield* closedPort : upstream
    const origin = 'http://ptl_abc.portal.localhost:7100'
    const httpClient = yield* HttpClient.HttpClient
    const forward: PortalForwardOptions = { client: httpClient, port, origin, viewer: 'human' }

    const toHost = yield* Queue.unbounded<Uint8Array>()
    const toViewer = yield* Queue.unbounded<Uint8Array>()
    const hostRecords = yield* Ref.make(0)
    const hostRecordMax = yield* Ref.make(0)
    const count = (record: Uint8Array) =>
      Effect.andThen(
        Ref.update(hostRecords, n => n + 1),
        Ref.update(hostRecordMax, max => Math.max(max, record.length)),
      )
    const host: PortalDuplex<never> = {
      send: record => Queue.offer(toViewer, record).pipe(Effect.andThen(count(record)), Effect.asVoid),
      receive: Queue.take(toHost),
    }
    const viewer: PortalDuplex<never> = {
      send: record => Queue.offer(toHost, record).pipe(Effect.asVoid),
      receive: Queue.take(toViewer),
    }

    yield* serveMux({ duplex: host, open: request => forwardPortal(forward)(request) }).pipe(Effect.forkScoped)
    const client = yield* clientMux({ duplex: viewer, maxPayload: defaultMaxPayload })

    return { client, fixtures, hostRecords, hostRecordMax, port, origin } satisfies Harness
  })

const environment = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici, Socket.layerWebSocketConstructorGlobal)

const provided = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.scoped, Effect.provide(environment))

describe('portal wire', () => {
  it.live('rejects an oversized record, an unknown type and the reserved stream 0', () =>
    Effect.gen(function* () {
      const oversized = yield* Effect.flip(encodeWire({ _tag: 'Data', stream: 1, bytes: new Uint8Array(defaultMaxPayload) }, { maxPayload: defaultMaxPayload }))
      assert.strictEqual(oversized.reason, 'too-large', 'a record over the budget would break the iroh carrier')

      const overBudget = yield* Effect.flip(decodeWire(new Uint8Array(defaultMaxPayload + 1), { maxPayload: defaultMaxPayload }))
      assert.strictEqual(overBudget.reason, 'too-large')

      const unknown = yield* Effect.flip(decodeWire(Uint8Array.of(0x7f, 0, 0, 0, 1)))
      assert.strictEqual(unknown.reason, 'unknown-type')

      const reserved = yield* Effect.flip(decodeWire(Uint8Array.of(recordKind.end, 0, 0, 0, 0)))
      assert.strictEqual(reserved.reason, 'reserved-stream', 'stream 0 is reserved, so an unset id can never address a stream')

      const truncated = yield* Effect.flip(decodeWire(Uint8Array.of(recordKind.end, 0, 0)))
      assert.strictEqual(truncated.reason, 'truncated')

      const roundTrip = yield* encodeWire({ _tag: 'Reset', stream: 7, reason: 'upstream refused' })
      const decoded = yield* decodeWire(roundTrip)
      assert.deepStrictEqual(decoded, { _tag: 'Reset', stream: 7, reason: 'upstream refused' })
    }),
  )
})

describe('portal mux', () => {
  it.live('coalesces a small response into one record and streams a large one byte-equal', () =>
    provided(
      Effect.gen(function* () {
        const { client, hostRecords } = yield* harness()

        const before = yield* Ref.get(hostRecords)
        const small = yield* client.request({ method: 'GET', path: '/hello', headers: {} })
        assert.deepStrictEqual(yield* collectBytes(small.body), new TextEncoder().encode('hello portal'))
        assert.strictEqual((yield* Ref.get(hostRecords)) - before, 1, 'a response that fits one record travels as one record')

        const size = 300 * 1024
        const large = yield* client.request({ method: 'GET', path: `/body/7/${size}`, headers: {} })
        assert.deepStrictEqual(yield* collectBytes(large.body), bytesOf({ seed: 7, size }), '300 KiB arrives byte-equal')
        assert.isAbove((yield* Ref.get(hostRecords)) - before, 1, 'a large response is split into several records')
      }),
    ),
  )

  it.live(
    'carries 300 requests at 8 in parallel and 20 at once over one channel',
    () =>
      provided(
        Effect.gen(function* () {
          const { client, hostRecordMax } = yield* harness()
          const sizes = Array.from({ length: 300 }, (_, index) => 128 + ((index * 37) % 1_800))
          const answered = yield* Effect.forEach(
            sizes,
            (size, index) =>
              Effect.gen(function* () {
                const conversation = yield* client.request({ method: 'GET', path: `/body/${index}/${size}`, headers: {} })

                return { index, expected: bytesOf({ seed: index, size }), body: yield* collectBytes(conversation.body) }
              }),
            { concurrency: 8 },
          )
          for (const { index, expected, body } of answered) assert.deepStrictEqual(body, expected, `request ${index} came back byte-equal`)

          const burst = yield* Effect.forEach(
            Array.from({ length: 20 }, (_, index) => index),
            index =>
              Effect.gen(function* () {
                const conversation = yield* client.request({ method: 'GET', path: `/body/${index}/2048`, headers: {} })
                return yield* collectBytes(conversation.body)
              }),
            { concurrency: 20 },
          )
          for (const [index, body] of burst.entries())
            assert.deepStrictEqual(body, bytesOf({ seed: index, size: 2048 }), 'a 20-way burst shares the same channel')

          assert.isAtMost(yield* Ref.get(hostRecordMax), defaultMaxPayload, 'every record fits the budget')
        }),
      ),
    30_000, // 300 real request/response round trips through a local HTTP server; this machine runs under load 20-45.
  )

  it.live(
    'keeps one WebSocket open through a request burst and echoes text and binary frames',
    () =>
      provided(
        Effect.gen(function* () {
          const { client, fixtures, port } = yield* harness()
          const upgraded = yield* client.upgrade({ path: '/ws', protocols: ['vite-hmr'] })
          assert.strictEqual(upgraded._tag, 'Upgraded')
          if (upgraded._tag !== 'Upgraded') return
          // The frames stream is subscribed once, as the gateway's browser socket does: it carries every frame.
          const frames = yield* Queue.unbounded<PortalWsFrame>()
          yield* upgraded.frames.pipe(
            Stream.runForEach(frame => Queue.offer(frames, frame)),
            Effect.forkScoped,
          )
          const nextFrameOf = Queue.take(frames)

          yield* upgraded.send({ _tag: 'Text', text: '{"type":"connected"}' })
          assert.deepStrictEqual(yield* nextFrameOf, { _tag: 'Text', text: '{"type":"connected"}' })

          yield* Effect.forEach(
            Array.from({ length: 300 }, (_, index) => index),
            index =>
              Effect.gen(function* () {
                const conversation = yield* client.request({ method: 'GET', path: `/body/${index}/256`, headers: {} })
                assert.deepStrictEqual(yield* collectBytes(conversation.body), bytesOf({ seed: index, size: 256 }))
              }),
            { concurrency: 8 },
          )
          // The HMR socket stayed open and ordered through 300 exchanges: the next frame still crosses it.
          yield* upgraded.send({ _tag: 'Binary', bytes: Uint8Array.of(1, 2, 3) })
          assert.deepStrictEqual(yield* nextFrameOf, { _tag: 'Binary', bytes: Uint8Array.of(1, 2, 3) })
          assert.strictEqual(yield* Ref.get(fixtures.sockets), 1, `one upstream WebSocket on 127.0.0.1:${port} carried every frame`)

          // Close it before the scope does: the fixture server waits for its open WebSockets when it stops.
          yield* upgraded.send({ _tag: 'Close', code: 1000, reason: 'test done' })
        }),
      ),
    30_000, // a real WebSocket plus 300 HTTP exchanges on the same channel; this machine runs under load 20-45.
  )

  it.live('carries a WebSocket frame larger than one record both ways, text split on whole characters', () =>
    provided(
      Effect.gen(function* () {
        const { client, hostRecordMax } = yield* harness()
        const upgraded = yield* client.upgrade({ path: '/ws' })
        if (upgraded._tag !== 'Upgraded') return assert.fail('the upgrade was refused')
        const frames = yield* Queue.unbounded<PortalWsFrame>()
        yield* upgraded.frames.pipe(
          Stream.runForEach(frame => Queue.offer(frames, frame)),
          Effect.forkScoped,
        )

        // 20,000 bytes is the frame that closed `notre portals attach` with 1011; four records' worth both ways.
        const binary = bytesOf({ seed: 7, size: 20_000 })
        yield* upgraded.send({ _tag: 'Binary', bytes: binary })
        assert.deepStrictEqual(yield* Queue.take(frames), { _tag: 'Binary', bytes: binary })

        // Three-byte and four-byte characters straddle every record boundary unless the split respects them.
        const text = 'é€😀'.repeat(6_000)
        yield* upgraded.send({ _tag: 'Text', text })
        assert.deepStrictEqual(yield* Queue.take(frames), { _tag: 'Text', text })
        assert.isAtMost(yield* Ref.get(hostRecordMax), defaultMaxPayload, 'every record stays within the channel limit')

        yield* upgraded.send({ _tag: 'Close', code: 1000, reason: 'test done' })
      }),
    ),
  )

  it.live('refuses a WebSocket frame larger than one window with a reason instead of stalling', () =>
    provided(
      Effect.gen(function* () {
        const { client } = yield* harness()
        const upgraded = yield* client.upgrade({ path: '/ws' })
        if (upgraded._tag !== 'Upgraded') return assert.fail('the upgrade was refused')
        const refused = yield* Effect.flip(upgraded.send({ _tag: 'Binary', bytes: new Uint8Array(2 * 1024 * 1024) }))
        assert.strictEqual(refused._tag, 'PortalWireInvalid')
        if (refused._tag === 'PortalWireInvalid') assert.strictEqual(refused.reason, 'too-large')
        yield* upgraded.send({ _tag: 'Close', code: 1000, reason: 'test done' })
      }),
    ),
  )

  it.live('rewrites an upstream Location and strips notrecode cookies, authorization and the browser Host', () =>
    provided(
      Effect.gen(function* () {
        const { client, origin, port } = yield* harness()
        const echoed = yield* client.request({
          method: 'GET',
          path: '/echo-headers',
          headers: {
            cookie: 'notre_portal_ptl_abc=s3cret; theme=dark',
            authorization: 'Bearer token',
            host: 'ptl_abc.portal.localhost:7100',
            accept: 'text/html',
          },
        })
        const received: Record<string, string> = JSON.parse(new TextDecoder().decode(yield* collectBytes(echoed.body)))
        assert.strictEqual(received.cookie, 'theme=dark', 'the NOTREcode portal cookie never reaches the local app')
        assert.isUndefined(received.authorization)
        assert.strictEqual(received.host, `127.0.0.1:${port}`, 'the upstream app sees its own Host, so Vite needs no allowedHosts entry')
        assert.strictEqual(received['accept-encoding'], 'identity', 'no gzip, so the body needs no decoding before framing')
        assert.strictEqual(received['x-forwarded-host'], 'ptl_abc.portal.localhost:7100')
        assert.strictEqual(received['x-forwarded-proto'], 'http')
        assert.strictEqual(received['x-notre-portal-viewer'], 'human')
        assert.strictEqual(received.accept, 'text/html')

        // A form or JSON POST keeps its body and its content-type all the way to the local app.
        const posted = yield* client.request({
          method: 'POST',
          path: '/echo-body',
          headers: { 'content-type': 'application/json' },
          body: Stream.make(new TextEncoder().encode('{"hello":"portal"}')),
        })
        const postReceived: { readonly contentType: string | null; readonly body: string } = JSON.parse(
          new TextDecoder().decode(yield* collectBytes(posted.body)),
        )
        assert.deepStrictEqual(postReceived, { contentType: 'application/json', body: '{"hello":"portal"}' })

        const moved = yield* client.request({ method: 'GET', path: '/old', headers: {} })
        assert.strictEqual(moved.head.status, 302)
        assert.strictEqual(moved.head.headers.location, `${origin}/new`, 'an absolute upstream Location points at the portal origin')
      }),
    ),
  )

  it.live('resets the stream when the upstream port refuses the connection', () =>
    provided(
      Effect.gen(function* () {
        const { client } = yield* harness({ down: true })
        const refused = yield* Effect.flip(client.request({ method: 'GET', path: '/hello', headers: {} }))
        assert.strictEqual(refused._tag, 'PortalStreamRefused')
        assert.include(refused.reason, 'unreachable')

        // A second request still works on the same channel: a reset ends one stream, not the mux.
        const again = yield* Effect.flip(client.request({ method: 'GET', path: '/hello', headers: {} }))
        assert.strictEqual(again._tag, 'PortalStreamRefused')
      }),
    ),
  )

  /** A mux pair whose owner answers every upgrade with one in-memory dev server socket. */
  const slowPair = (options: { readonly total: number; readonly size: number }) =>
    Effect.gen(function* () {
      const app = yield* numberedSocket(options)
      const toHost = yield* Queue.unbounded<Uint8Array>()
      const toViewer = yield* Queue.unbounded<Uint8Array>()
      yield* serveMux({
        duplex: { send: record => Queue.offer(toViewer, record).pipe(Effect.asVoid), receive: Queue.take(toHost) },
        open: () => Effect.succeed(app.answer),
      }).pipe(Effect.forkScoped)
      const client = yield* clientMux({
        duplex: { send: record => Queue.offer(toHost, record).pipe(Effect.asVoid), receive: Queue.take(toViewer) },
      })

      return { app, client }
    })

  it.live('a viewer that reads no frames stops the dev server socket near one window, then gets every frame', () =>
    provided(
      Effect.gen(function* () {
        const total = 1_024
        const size = 8 * 1024
        const { app, client } = yield* slowPair({ total, size })
        const upgraded = yield* client.upgrade({ path: '/ws' })
        assert.strictEqual(upgraded._tag, 'Upgraded')
        if (upgraded._tag !== 'Upgraded') return

        const held = (yield* sentBeforeStall(app.sent, total)) * size
        assert.isAtMost(held, 1024 * 1024 + size, 'the frames nobody read stay within one 1 MiB window')

        const frames = yield* Stream.runCollect(upgraded.frames)
        assert.deepStrictEqual(
          frames.map(frame => (frame._tag === 'Binary' ? numberOf(frame.bytes) : frame._tag)),
          [...Array.from({ length: total }, (_, index) => index), 'Close'],
          'reading again delivers every frame in order',
        )
      }),
    ),
  )

  it.live('a dev server frame larger than one window closes both ends with 1009 and the reason', () =>
    provided(
      Effect.gen(function* () {
        const { app, client } = yield* slowPair({ total: 1, size: 2 * 1024 * 1024 })
        const upgraded = yield* client.upgrade({ path: '/ws' })
        if (upgraded._tag !== 'Upgraded') return assert.fail('the upgrade was refused')
        const frames = yield* Stream.runCollect(upgraded.frames)
        assert.strictEqual(frames.length, 1)
        const [viewer] = frames
        assert.strictEqual(viewer?._tag, 'Close')
        if (viewer?._tag === 'Close') {
          assert.strictEqual(viewer.code, 1009)
          assert.include(viewer.reason, 'frame limit')
        }
        const told = yield* Queue.take(app.received)
        assert.strictEqual(told._tag === 'Close' ? told.code : told._tag, 1009, 'the dev server reads why its socket closed')
      }),
    ),
  )

  /** A mux pair whose owner holds every request and frame until `reading` opens, and counts what the viewer wrote. */
  const heldOwner = () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>()
      const received = yield* Queue.unbounded<Uint8Array>()
      const frames = yield* Queue.unbounded<PortalWsFrame>()
      const written = yield* Queue.unbounded<number>()
      const toHost = yield* Queue.unbounded<Uint8Array>()
      const toViewer = yield* Queue.unbounded<Uint8Array>()
      yield* serveMux({
        duplex: { send: record => Queue.offer(toViewer, record).pipe(Effect.asVoid), receive: Queue.take(toHost) },
        open: request =>
          request.upgrade
            ? Effect.succeed({
                _tag: 'Ws' as const,
                headers: {},
                receive: Effect.never,
                send: (frame: PortalWsFrame) => Deferred.await(reading).pipe(Effect.andThen(Queue.offer(frames, frame)), Effect.asVoid),
              })
            : Deferred.await(reading).pipe(
                Effect.andThen(Stream.runForEach(request.body, bytes => Queue.offer(received, bytes))),
                Effect.as({ _tag: 'Http' as const, status: 204, headers: {}, body: Stream.empty }),
              ),
      }).pipe(Effect.forkScoped)
      const client = yield* clientMux({
        duplex: {
          send: record => Queue.offer(written, Math.max(0, record.length - 5)).pipe(Effect.andThen(Queue.offer(toHost, record)), Effect.asVoid),
          receive: Queue.take(toViewer),
        },
      })
      /** Bytes the viewer wrote once it stopped writing: half a second without a record is the end, as in `sentBeforeStall`. */
      const writtenBeforeStall = Effect.gen(function* () {
        let total = 0
        for (;;) {
          const next = yield* Queue.take(written).pipe(Effect.timeoutOption('500 millis'))
          if (Option.isNone(next)) return total
          total += next.value
        }
      })

      return { client, reading, received, frames, writtenBeforeStall }
    })

  it.live('an upload the local app does not read stops the viewer near one window, then arrives byte-equal', () =>
    provided(
      Effect.gen(function* () {
        const { client, reading, received, writtenBeforeStall } = yield* heldOwner()
        const pieces = Array.from({ length: 64 }, (_, index) => bytesOf({ seed: index, size: 64 * 1024 }))
        const answered = yield* client.request({ method: 'POST', path: '/upload', body: Stream.fromIterable(pieces) }).pipe(Effect.forkScoped)

        assert.isAtMost(yield* writtenBeforeStall, 1024 * 1024 + 64 * 1024, 'the 4 MiB the owner did not read stay within one 1 MiB window')

        yield* Deferred.succeed(reading, undefined)
        const conversation = yield* Fiber.join(answered)
        assert.strictEqual(conversation.head.status, 204)
        // The owner answered after reading the whole body, so every piece is already queued.
        const total = yield* Queue.size(received)
        const parts = yield* Queue.takeN(received, total)
        assert.deepStrictEqual(
          parts.reduce((all: Uint8Array, part) => concat(all, part), new Uint8Array(0)),
          pieces.reduce((all: Uint8Array, part) => concat(all, part), new Uint8Array(0)),
        )
      }),
    ),
  )

  it.live('WebSocket frames the local app does not read stop the viewer near one window, then arrive in order', () =>
    provided(
      Effect.gen(function* () {
        const { client, reading, frames, writtenBeforeStall } = yield* heldOwner()
        const upgraded = yield* client.upgrade({ path: '/ws' })
        if (upgraded._tag !== 'Upgraded') return assert.fail('the upgrade was refused')
        const total = 512
        const size = 8 * 1024
        const sending = yield* Effect.forEach(Array.from({ length: total }, (_, index) => index), index => upgraded.send({ _tag: 'Binary', bytes: numbered(index, size) }), {
          discard: true,
        }).pipe(Effect.forkScoped)

        assert.isAtMost(yield* writtenBeforeStall, 1024 * 1024 + size, 'the 4 MiB of frames the owner did not read stay within one 1 MiB window')

        yield* Deferred.succeed(reading, undefined)
        yield* Fiber.join(sending)
        const got = yield* Effect.forEach(Array.from({ length: total }), () => Queue.take(frames))
        assert.deepStrictEqual(
          got.map(frame => (frame._tag === 'Binary' ? numberOf(frame.bytes) : frame._tag)),
          Array.from({ length: total }, (_, index) => index),
        )
      }),
    ),
  )

  it.live('a viewer that leaves closes the dev server socket, also while the owner waits for it to read', () =>
    provided(
      Effect.gen(function* () {
        const { app, client } = yield* slowPair({ total: 1_024, size: 8 * 1024 })
        const upgraded = yield* client.upgrade({ path: '/ws' })
        if (upgraded._tag !== 'Upgraded') return assert.fail('the upgrade was refused')
        yield* sentBeforeStall(app.sent, 1_024)
        yield* upgraded.frames.pipe(Stream.take(1), Stream.runDrain)
        const told = yield* Queue.take(app.received).pipe(Effect.timeoutOption('2 seconds'))
        assert.strictEqual(told._tag, 'Some', 'the dev server is told that its browser left')
        if (told._tag === 'Some') assert.strictEqual(told.value._tag, 'Close')
      }),
    ),
  )

  it.live(
    'an attached browser that stops reading its WebSocket stops the dev server too',
    () =>
      provided(
        Effect.gen(function* () {
          // More than the kernel's own socket buffers hold on Linux and macOS, so only a bound of ours can stop it.
          const total = 8_192
          const size = 8 * 1024
          const { app, client } = yield* slowPair({ total, size })
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1', websocket: { clientTracking: false } })
          yield* server.serve(
            Effect.flatMap(HttpServerRequest.HttpServerRequest, request => PortalBrowserWebSocket.pump({ request, client, hint: 'open it again' })),
          )
          const browser = yield* pausedBrowser({ url: HttpServer.formatAddress(server.address).replace(/^http/, 'ws'), headers: {} })

          const held = (yield* sentBeforeStall(app.sent, total)) * size
          assert.isAtMost(held, 24 * 1024 * 1024, 'the browser that does not read holds the dev server back')

          assert.deepStrictEqual(
            yield* browser.readAll,
            Array.from({ length: total }, (_, index) => index),
          )
        }),
      ),
    30_000, // 64 MiB over a real loopback socket; this machine runs under load 20-45.
  )
})
