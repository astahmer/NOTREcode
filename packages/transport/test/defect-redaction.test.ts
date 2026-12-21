import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Cause, Effect, Layer, Logger, Option, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Socket } from 'effect/socket'
import { connect } from '../src/client.ts'
import { decodeServerFrame, encodeClientFrame } from '../src/protocol.ts'
import { type Authenticated, type Exposure, layerStaticTokens, serve } from '../src/index.ts'

/** What a stack would leak: the marker path a defect's message carries, and the first frame of a V8 stack. */
const secret = '/secret/path'
const stackFrame = '    at '

const dieAtSecret = () => Effect.die(new Error(`cannot read ${secret}`))

const defectInvoke = defineOperation({ id: 'test.defect.invoke', kind: 'query', input: Schema.Struct({}), output: Schema.String })

class FixtureNotFound extends Schema.TaggedError<FixtureNotFound>()('FixtureNotFound', { id: Schema.String }) {}

/** `triggers.list` on 2026-12-21: a declared error union, and a stored row whose name failed the output's trimmed check. */
const unencodableOutput = defineOperation({
  id: 'test.defect.output',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Trimmed),
  error: FixtureNotFound,
})

/** `fanout` puts its failure on the shared path: one run feeds every subscriber, and its end goes through the hub. */
const defectStream = defineOperation({ id: 'test.defect.stream', kind: 'subscription', input: Schema.Struct({}), output: Schema.Number, fanout: true })

const plugin = definePlugin({
  id: 'defect-fixtures',
  version: '1.0.0',
  operations: [defectInvoke, defectStream, unencodableOutput],
  setup: Effect.succeed([
    contribute(unencodableOutput).impl({ name: 'impl', run: () => Effect.succeed(['goal: clipped on a space ']) }),
    contribute(defectInvoke).impl({ name: 'impl', run: () => dieAtSecret() }),
    contribute(defectStream).impl({ name: 'impl', run: () => Stream.fromEffect(dieAtSecret()) }),
  ]),
})

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const tokens = new Map([['alice-token', alice]])
const exposed: Exposure = ['test.defect.invoke', 'test.defect.stream', 'test.defect.output']

/** The id a defect is reported under on the wire: a trace id, or the fallback a server uses outside any span. */
const correlationId = /^(?:[0-9a-f]{32}|http:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

/** One log event as the test reads it: its message, and the cause's pretty text when it logged one. */
interface Logged {
  readonly message: ReadonlyArray<unknown>
  readonly cause: string
}

/**
 * A run whose server-side log the test can read, installed as the only logger: what a defect logs is proof that the
 * stack stays on the server, and that it is logged once rather than dropped with the answer.
 */
const start = Effect.gen(function* () {
  // The logger collects on its own call, outside any fiber bookkeeping: one entry per event the server logs.
  const logged: Array<Logged> = []
  const logger = Logger.make<unknown, void>(options => {
    const message = Array.isArray(options.message) ? options.message : [options.message]
    const causes = message.filter(Cause.isCause).map(cause => Cause.pretty(cause))
    logged.push({ message, cause: [...causes, Cause.pretty(options.cause)].join('\n') })
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: exposed, port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(tokens)),
    // The server's fibers inherit this context, so what it logs about a defect lands in `logged`.
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
  )

  const defectLogs = Effect.sync(() =>
    logged.filter(line => line.message[0] === 'http invoke defect' || line.message[0] === 'shared stream defect' || line.message[0] === 'socket invoke defect'),
  )
  return { server, defectLogs }
})

describe('a defect at the server', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer), { excludeTestServices: true })(it => {
    it.effect('a defect in invoke reaches the HTTP caller without its stack, under a correlation id', () =>
      Effect.gen(function* () {
        const installation = yield* start
        const client = yield* HttpClient.HttpClient
        const response = yield* client.execute(
          HttpClientRequest.post(`${installation.server.url}/invoke/${defectInvoke.id}`).pipe(
            HttpClientRequest.bodyText('{}', 'application/json'),
            HttpClientRequest.setHeader('authorization', 'Bearer alice-token'),
            HttpClientRequest.setHeader('x-correlation-id', 'corr-defect'),
          ),
        )
        const text = yield* response.text
        assert.strictEqual(response.status, 500)
        assert.notInclude(text, secret, 'the body carries no path from the defect')
        assert.notInclude(text, stackFrame, 'the body carries no stack frame')
        const body = JSON.parse(text)
        assert.strictEqual(body._tag, 'InternalError')
        assert.strictEqual(body.message, 'the server failed unexpectedly')
        assert.match(body.correlationId, correlationId, 'the caller gets an id it can quote')
        assert.include(body.hint, body.correlationId, 'the hint names the id to look up')

        const logs = yield* installation.defectLogs
        const invokes = logs.filter(line => line.message[0] === 'http invoke defect')
        assert.strictEqual(invokes.length, 1, 'the cause is logged once, not per answer')
        assert.include(invokes[0]?.cause ?? '', secret, 'the server side keeps the detail')
      }),
    )

    it.effect('a defect in invoke over the socket answers a failure frame, without its stack, instead of silence', () =>
      Effect.gen(function* () {
        const installation = yield* start
        const socket = yield* Socket.makeWebSocket(installation.server.wsUrl)
        const pull = yield* Socket.readerString(socket)
        const writer = yield* socket.writer
        yield* writer.write(encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol: { min: 2, max: 2 } }))
        const [welcome] = yield* pull
        assert.strictEqual((yield* decodeServerFrame(welcome ?? ''))._tag, 'Welcome')
        yield* writer.write(encodeClientFrame({ _tag: 'Invoke', id: 'i1', operation: defectInvoke.id, input: {} }))
        // Before the fix the call's fiber died and no frame ever came: the caller waited until its own timeout.
        const [raw] = yield* pull.pipe(Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => Effect.succeed(['silence']) }))
        assert.include(raw ?? '', '"Failure"', 'the caller is answered')
        const frame = yield* decodeServerFrame(raw ?? '')
        assert.notInclude(raw ?? '', secret, 'the frame carries no path from the defect')
        assert.notInclude(raw ?? '', stackFrame, 'the frame carries no stack frame')
        const wire =
          frame._tag === 'Failure'
            ? Schema.decodeUnknownOption(
                Schema.Struct({
                  _tag: Schema.Literal('OperationFailed'),
                  error: Schema.Struct({ _tag: Schema.Literal('InternalError'), correlationId: Schema.String }),
                }),
              )(frame.error)
            : Option.none()
        assert.isTrue(Option.isSome(wire), 'the failure is the same InternalError the HTTP caller reads')
        assert.match(Option.isSome(wire) ? wire.value.error.correlationId : '', correlationId)
        const logs = yield* installation.defectLogs
        assert.include(logs.map(line => line.cause).join('\n'), secret, 'the server side keeps the detail')
      }).pipe(Effect.scoped),
    )

    // Owner, 2026-12-21: the Triggers page said "a value does not match the operation's Schema: Expected TriggerNotFound |
    // InvalidTrigger | TriggersStorageFailure … Run the same notrecode version": the client decoded the server's
    // InternalError with the operation's own error union and blamed the versions.
    it.effect("a client reads a server defect as the server's failure with its correlation id, not as a contract mismatch", () =>
      Effect.gen(function* () {
        const installation = yield* start
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        const failure = yield* Effect.flip(client.invoke(unencodableOutput, {}))
        assert.strictEqual(failure._tag, 'ProtocolError')
        const said = failure._tag === 'ProtocolError' ? failure : undefined
        assert.notInclude(said?.message ?? '', 'does not match', 'not blamed on a contract mismatch')
        assert.include(said?.message ?? '', 'the server failed unexpectedly')
        assert.match(said?.hint ?? '', /notre traces get \S+ on the server/u, 'the hint names the id to look up')
        assert.notInclude(said?.hint ?? '', 'same notrecode version')
      }).pipe(Effect.scoped),
    )

    it.effect('a defect in a shared stream reaches its subscribers without its stack, under a correlation id', () =>
      Effect.gen(function* () {
        const installation = yield* start
        const socket = yield* Socket.makeWebSocket(installation.server.wsUrl)
        const pull = yield* Socket.readerString(socket)
        const writer = yield* socket.writer
        // Protocol 2 with credit: a flow-controlled subscriber is the one the server serves from the shared hub.
        yield* writer.write(encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol: { min: 2, max: 2 } }))
        const [welcome] = yield* pull
        assert.strictEqual((yield* decodeServerFrame(welcome ?? ''))._tag, 'Welcome')
        yield* writer.write(encodeClientFrame({ _tag: 'Stream', id: 's1', operation: defectStream.id, input: {}, credit: 8 }))
        // The run dies before its first element, so the only frame left is the failure of that read.
        let failure: string | undefined
        for (let index = 0; index < 4 && failure === undefined; index += 1) {
          const [raw] = yield* pull
          if (raw === undefined) break
          if (raw.includes('"Failure"')) failure = raw
        }
        assert.isDefined(failure, 'the subscriber got a failure frame')
        const frame = yield* decodeServerFrame(failure ?? '')
        assert.strictEqual(frame._tag, 'Failure')
        assert.notInclude(failure ?? '', secret, 'the frame carries no path from the defect')
        assert.notInclude(failure ?? '', stackFrame, 'the frame carries no stack frame')
        assert.strictEqual(frame._tag === 'Failure' ? frame.error._tag : 'none', 'OperationFailed')
        const wire =
          frame._tag === 'Failure'
            ? Schema.decodeUnknownOption(Schema.Struct({ error: Schema.Struct({ _tag: Schema.Literal('StreamStopped'), correlationId: Schema.String }) }))(
                frame.error,
              )
            : Option.none()
        assert.isTrue(Option.isSome(wire), 'the failure names why it stopped')
        const id = Option.isSome(wire) ? wire.value.error.correlationId : ''
        assert.match(id, correlationId, 'the cause is an id to look up, not the stack')

        const logs = yield* installation.defectLogs
        const streams = logs.filter(line => line.message[0] === 'shared stream defect')
        assert.isAtLeast(streams.length, 1, 'the hub logs the cause it redacted')
        assert.include(streams.map(line => line.cause).join('\n'), secret, 'the server side keeps the detail')
      }).pipe(Effect.scoped),
    )
  })
})
