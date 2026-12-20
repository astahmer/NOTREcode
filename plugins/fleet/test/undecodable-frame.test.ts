import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Logger, Option, Schema } from 'effect'
import { Socket } from 'effect/socket'
import {
  type CoordinatorMessage,
  CoordinatorMessageJson,
  fleetWireVersions,
  unreadableFrameCloseCode,
  type WorkerMessage,
  WorkerMessageJson,
} from '../src/protocol.ts'
import { makeTestCoordinator } from '../src/testing.ts'
import { runWorker } from '../src/worker.ts'
import { live } from './cluster.ts'

/**
 * A frame one side cannot decode is a protocol fault, never something to skip: a worker that dropped a `Blobs` frame it
 * could not read waited forever for it, which is how a Buffer encoding bug showed up as a hang. Each side ends that
 * connection with an error naming the frame's tag and size, and never its content, which can be file content or a secret.
 */

/** Content no log or close reason may ever carry: what a real frame's file content or secret would be. */
const secret = 'do-not-log-this-content'

/** A `Blobs` frame whose blob list is not a list: its tag reads, the frame does not decode. */
const undecodableBlobs = JSON.stringify({ _tag: 'Blobs', snapshotId: 's1', blobs: secret })
const undecodableBlobsBytes = new TextEncoder().encode(undecodableBlobs).byteLength

/** A coordinator fixture that answers a `Hello` with `before`, then sends `frame` as it is. */
const fixtureCoordinator = (input: { readonly before: ReadonlyArray<CoordinatorMessage>; readonly frame: string }) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1', maxPayload: 1024 * 1024 })
    const closed = yield* Deferred.make<Socket.SocketError>()
    const encode = Schema.encodeSync(CoordinatorMessageJson)
    yield* Effect.forkScoped(
      server
        .run(socket =>
          Effect.scoped(
            Effect.gen(function* () {
              const writer = yield* socket.writer
              const pull = yield* Socket.readerString(socket)
              const reading = Effect.forever(
                Effect.flatMap(pull, texts =>
                  Effect.forEach(texts, text => {
                    const frame = Schema.decodeUnknownOption(WorkerMessageJson)(text)
                    if (Option.isNone(frame) || frame.value._tag !== 'Hello') return Effect.void
                    return Effect.andThen(
                      Effect.forEach(input.before, message => writer.write(encode(message))),
                      writer.write(input.frame),
                    )
                  }),
                ),
              )
              yield* reading.pipe(Effect.catch(error => Deferred.succeed(closed, error)))
            }),
          ),
        )
        .pipe(Effect.ignore),
    )

    const address = server.address
    const port = address._tag === 'InetAddressV4' || address._tag === 'InetAddressV6' ? address.port : 0
    return { url: `ws://127.0.0.1:${port}`, closed }
  })

/** Runs a real worker against `url` and answers how it ended, within 5 s. */
const workerOutcome = (url: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-undecodable-frame-' })
    const outcome = yield* Effect.scoped(
      Effect.result(runWorker({ url, token: 'enrollment-token', workerId: 'undecodable-1', homeDirectory: home, slots: 1 })),
    ).pipe(Effect.timeoutOption('5 seconds'))

    if (Option.isNone(outcome)) return assert.fail('the worker kept running after a frame it could not decode: it dropped the frame')
    return outcome.value
  })

describe('fleet frames that do not decode', () => {
  // 10 s each: a real worker (`runWorker`) against a loopback coordinator fixture.
  it.live.each([
    { label: 'after Welcome', before: [{ _tag: 'Welcome', heartbeatMs: 60_000, wireVersion: 2 }] },
    { label: 'in place of Welcome', before: [] },
  ] satisfies ReadonlyArray<{ label: string; before: ReadonlyArray<CoordinatorMessage> }>)(
    'a worker fails on a frame it cannot decode $label, naming its tag and size but not its content',
    ({ before }) =>
      live(
        Effect.gen(function* () {
          const coordinator = yield* fixtureCoordinator({ before, frame: undecodableBlobs })
          const outcome = yield* workerOutcome(coordinator.url)
          if (outcome._tag !== 'Failure') return assert.fail('a worker that cannot read a frame must fail, not end as an ordinary disconnect')
          if (outcome.failure._tag !== 'WorkerError')
            return assert.fail(`an undecodable frame failed the worker with ${outcome.failure._tag}, which reads as a lost coordinator`)
          assert.include(outcome.failure.message, 'Blobs')
          assert.include(outcome.failure.message, `${undecodableBlobsBytes} bytes`)
          assert.notInclude(outcome.failure.message, secret)
          assert.notInclude(outcome.failure.hint, secret)
          assert.include(outcome.failure.hint, 'notre upgrade')

          const closed = yield* Deferred.await(coordinator.closed).pipe(Effect.timeoutOption('5 seconds'))
          if (Option.isNone(closed)) return assert.fail('the worker left its connection open after a frame it could not decode')
          const reason = closed.value.reason
          if (reason._tag !== 'SocketCloseError') return assert.fail(`the connection ended with ${reason._tag}, not a close frame`)
          assert.strictEqual(reason.code, unreadableFrameCloseCode, 'an unreadable frame closes with its own code, not an ordinary close')
          assert.include(reason.closeReason ?? '', 'Blobs')
          assert.notInclude(reason.closeReason ?? '', secret)
        }),
      ),
    10_000,
  )

  // 10 s: a real coordinator and a hand-written WebSocket worker.
  it.live(
    'a coordinator closes a worker that sent a frame it cannot decode, and logs its tag and size but not its content',
    () => {
      const logged: Array<string> = []
      const capture = Logger.make<unknown, void>(({ message }) => {
        logged.push((Array.isArray(message) ? message : [message]).map(String).join(' '))
      })
      return live(
        Effect.gen(function* () {
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
          const token = yield* coordinator.issueEnrollmentToken(60_000, { workerId: 'sender-1' })
          const socket = yield* Socket.makeWebSocket(coordinator.url)
          const writer = yield* socket.writer
          const pull = yield* Socket.readerString(socket)
          const greeted = yield* Deferred.make<void>()
          const closed = yield* Deferred.make<Socket.SocketError>()
          yield* Effect.forkScoped(
            Effect.forever(
              Effect.flatMap(pull, texts =>
                Effect.sync(() => {
                  for (const text of texts) {
                    const frame = Schema.decodeUnknownOption(CoordinatorMessageJson)(text)
                    if (Option.isSome(frame) && frame.value._tag === 'Welcome') Deferred.doneUnsafe(greeted, Effect.void)
                  }
                }),
              ),
            ).pipe(Effect.catch(error => Deferred.succeed(closed, error))),
          )
          const hello: WorkerMessage = {
            _tag: 'Hello',
            token,
            workerId: 'sender-1',
            capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'test', streams: true },
            cachedBlobs: [],
            wireVersions: [...fleetWireVersions],
          }
          yield* writer.write(Schema.encodeSync(WorkerMessageJson)(hello))
          yield* Deferred.await(greeted).pipe(Effect.timeout('5 seconds'))

          // An `Output` whose text is not a string: its tag reads, the frame does not decode.
          const frame = JSON.stringify({ _tag: 'Output', requestId: 'r1', stream: 'stdout', text: { secret } })
          yield* writer.write(frame)

          const ended = yield* Deferred.await(closed).pipe(Effect.timeoutOption('5 seconds'))
          if (Option.isNone(ended)) return assert.fail('the coordinator kept a connection that sent a frame it could not decode')
          const reason = ended.value.reason
          if (reason._tag !== 'SocketCloseError') return assert.fail(`the connection ended with ${reason._tag}, not a close frame`)
          assert.strictEqual(reason.code, 1003, 'the coordinator closes an unreadable frame with 1003, unsupported data')
          assert.include(reason.closeReason ?? '', 'Output')
          assert.notInclude(reason.closeReason ?? '', secret)

          const line = logged.find(entry => entry.includes('Output'))
          if (line === undefined) return assert.fail(`no log line names the undecodable frame; logged: ${JSON.stringify(logged)}`)
          assert.include(line, 'sender-1', 'the line names the worker that sent it')
          assert.include(line, `${new TextEncoder().encode(frame).byteLength} bytes`)
          assert.notInclude(line, secret)
        }).pipe(Effect.provide(Logger.layer([capture]))),
      )
    },
    10_000,
  )
})
