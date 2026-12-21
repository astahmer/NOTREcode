import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Deferred, Effect, Exit, FileSystem, Option, Path, PubSub, Queue, Ref, Schedule, Schema, Scope } from 'effect'
import { Socket } from 'effect/socket'
import { fleetEnroll, fleetPlugin } from '../src/index.ts'
import { CoordinatorMessageJson, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { joinWorker } from '../src/worker-main.ts'
import { live } from './cluster.ts'
import { makeTestCoordinator } from '../src/testing.ts'

/**
 * A worker that lost its coordinator has to come back by itself: the dogfood (G3) saw a lease expiry, a generation swap
 * and a coordinator kill each leave `notre worker join` exited with no line and `notre fleet workers` empty. Every case here
 * opens a real loopback WebSocket and runs a real daemon. 15 s bounds a hang — the reconnect schedule is injected at
 * 10 ms, so nothing waits on a real backoff — and asserts nothing about speed.
 */
const deadline = 15_000

/** A worker home: a real temporary directory, removed with the test. */
const workerHome = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix })

    return path.join(root, 'worker')
  })

/**
 * A coordinator that greets the first connection, ends it the way a lost socket ends — an ordinary `1001` close, not the
 * drain code — and greets the next one. It hands out one rejoin token per connection and keeps every `Hello` it is sent,
 * so a test reads which token a rejoin presents.
 */
const lossyCoordinator = (heartbeatMs: number) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1', maxPayload: 1024 * 1024 })
    const hellos = yield* Queue.unbounded<Extract<WorkerMessage, { _tag: 'Hello' }>>()
    const connections = yield* Ref.make(0)
    const encode = Schema.encodeSync(CoordinatorMessageJson)
    yield* Effect.forkScoped(
      server
        .run(socket =>
          Effect.scoped(
            Effect.gen(function* () {
              const greeted = yield* Ref.updateAndGet(connections, count => count + 1)
              const writer = yield* socket.writer
              const pull = yield* Socket.readerString(socket)
              for (const text of yield* pull) {
                const frame = Schema.decodeUnknownOption(WorkerMessageJson)(text)
                if (Option.isNone(frame) || frame.value._tag !== 'Hello') continue
                yield* Queue.offer(hellos, frame.value)
                yield* writer.write(encode({ _tag: 'Welcome', heartbeatMs, wireVersion: 1, rejoinToken: `rejoin-${greeted}` }))
                if (greeted === 1) yield* writer.write(new Socket.CloseEvent(1001, 'lost'))
              }
            }),
          ),
        )
        .pipe(Effect.ignore),
    )

    const address = server.address
    const port = address._tag === 'InetAddressV4' || address._tag === 'InetAddressV6' ? address.port : 0
    return { url: `ws://127.0.0.1:${port}`, hellos }
  })

describe('fleet worker reconnect', () => {
  // 15 s: a real daemon and a loopback WebSocket fixture, as `wire-version.test.ts` does.
  it.live(
    'a worker rejoins after its connection ends',
    () =>
      live(
        Effect.gen(function* () {
          const coordinator = yield* lossyCoordinator(1_000)
          const home = yield* workerHome('notrecode-reconnect-worker-')
          const joins = yield* Ref.make(0)
          const rejoined = yield* Deferred.make<void>()
          const statuses = yield* Queue.unbounded<string>()
          yield* Effect.forkScoped(
            joinWorker(
              { url: coordinator.url, token: 'enrollment-token', workerId: 'w1', home },
              {
                onJoined: Effect.gen(function* () {
                  const count = yield* Ref.updateAndGet(joins, joined => joined + 1)
                  if (count === 2) yield* Deferred.succeed(rejoined, undefined)
                }),
                onStatus: line => Queue.offer(statuses, line).pipe(Effect.asVoid),
                reconnect: Schedule.spaced('10 millis'),
              },
            ),
          )
          yield* Deferred.await(rejoined).pipe(Effect.timeout('10 seconds'))
          assert.strictEqual(yield* Ref.get(joins), 2, 'the worker joined again on its own')
          const first = yield* Queue.take(coordinator.hellos).pipe(Effect.timeout('10 seconds'))
          const second = yield* Queue.take(coordinator.hellos).pipe(Effect.timeout('10 seconds'))
          assert.strictEqual(first.token, 'enrollment-token', 'the first join presents the token a person issued')
          assert.strictEqual(second.token, 'rejoin-1', 'the rejoin presents the token its lost session was handed')
          const lost = yield* Queue.take(statuses).pipe(Effect.timeout('10 seconds'))
          const back = yield* Queue.take(statuses).pipe(Effect.timeout('10 seconds'))
          assert.include(lost, 'lost the coordinator')
          assert.include(back, 'rejoined')
        }),
      ),
    deadline,
  )

  // 15 s: a real daemon, a real coordinator it loses, and the replacement that answers the same URL.
  it.live(
    'a refused rejoin names the re-enroll step once and keeps the worker retrying',
    () =>
      live(
        Effect.gen(function* () {
          // A coordinator in its own scope, so the test can close it — what a coordinator restart looks like to a
          // worker, with no drain involved — and free its port for the one that refuses the rejoin.
          const scope = yield* Scope.make()
          const first = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 }).pipe(Scope.provide(scope))
          const port = Number(first.url.slice(first.url.lastIndexOf(':') + 1))
          const kernel = yield* makeKernel([fleetPlugin({ coordinator: first })])
          const enrollment = yield* kernel.invoke(fleetEnroll, { workerId: 'w1' })
          const home = yield* workerHome('notrecode-reconnect-refused-')
          const joined = yield* Deferred.make<void>()
          const refusal = yield* Deferred.make<string>()
          const lines: Array<string> = []
          const worker = yield* Effect.forkScoped(
            joinWorker(
              { url: enrollment.url, token: enrollment.token, workerId: 'w1', home },
              {
                onJoined: Deferred.succeed(joined, undefined).pipe(Effect.asVoid),
                onStatus: line =>
                  Effect.andThen(
                    Effect.sync(() => lines.push(line)),
                    line.includes('enrollment denied') ? Deferred.succeed(refusal, line) : Effect.void,
                  ).pipe(Effect.asVoid),
                reconnect: Schedule.spaced('10 millis'),
              },
            ),
          )
          yield* Deferred.await(joined).pipe(Effect.timeout('10 seconds'))
          yield* Scope.close(scope, Exit.void)
          // The coordinator that answers this URL now never issued this worker a rejoin token, so the one it holds is unknown.
          const second = yield* makeTestCoordinator({ port, leaseTtlMs: 10_000, heartbeatMs: 1_000 })
          const events = yield* PubSub.subscribe(second.events)
          const denied = yield* Deferred.await(refusal).pipe(Effect.timeout('10 seconds'))
          assert.include(denied, 'notre fleet enroll --worker-id w1')

          // Five refusals later, the worker still runs and has said the same refusal once.
          const refusals = (remaining: number): Effect.Effect<void> =>
            remaining === 0
              ? Effect.void
              : Effect.flatMap(PubSub.take(events), event => refusals(event._tag === 'EnrollmentDenied' ? remaining - 1 : remaining))
          yield* refusals(5).pipe(Effect.timeout('10 seconds'))
          assert.isUndefined(worker.pollUnsafe(), 'a refused rejoin keeps the worker running')
          assert.strictEqual(lines.filter(line => line.includes('enrollment denied')).length, 1)
        }),
      ),
    deadline,
  )
})
