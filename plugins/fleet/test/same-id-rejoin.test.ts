import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, PubSub, Ref, Schedule, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { type CoordinatorEvent } from '../src/coordinator.ts'
import { fleetEnroll, fleetPlugin, fleetWorkers } from '../src/index.ts'
import { CoordinatorMessageJson, fleetWireVersions, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { runWorker } from '../src/worker.ts'
import { live } from './cluster.ts'
import { makeTestCoordinator } from '../src/testing.ts'

/**
 * A worker restarted under the same id (the dogfood's G17, step 11: `enrollment denied: worker id wsl-box is already
 * connected`) has to take over the session it just left. Two worker ids are still an error — a second machine must not
 * take an id that is answering — so what admits the restart is silence, read two ways: a closed connection ends its
 * session at once, and a session silent for more than two heartbeats yields its id to the new connection.
 *
 * Every case here opens a real loopback WebSocket; 15 s bounds a hang and asserts nothing about speed.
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
 * One real in-process worker, settling as one line: `joined`, or the refusal it read. A test that awaited only the join
 * would wait out its own bound on the refused case instead of reading why it was refused.
 */
const joinWorker = (input: { readonly url: string; readonly token: string; readonly workerId: string; readonly homeDirectory: string }) =>
  Effect.gen(function* () {
    const outcome = yield* Deferred.make<string>()
    const running = yield* Effect.forkScoped(
      runWorker({ ...input, onJoined: Deferred.succeed(outcome, 'joined') }).pipe(
        Effect.scoped,
        Effect.catch(error => Effect.succeed(`refused: ${error.message}`)),
        Effect.flatMap(line => Deferred.succeed(outcome, line)),
        Effect.asVoid,
      ),
    )

    return { running, settled: Deferred.await(outcome).pipe(Effect.timeoutOption('5 seconds')) }
  })

/**
 * The join a restarted worker makes: its own retry schedule, the way `notre worker join` comes back. A request to replace a
 * session that is still answering is refused, and the refusal is what a retry reads as "not yet"; nothing waits on a clock,
 * so the test states the product's rule (an id yields to the next connection) and its bound is the timeout.
 */
const joinUntilAdmitted = (input: { readonly url: string; readonly token: string; readonly workerId: string; readonly homeDirectory: string }) =>
  Effect.gen(function* () {
    const joined = yield* joinWorker(input)
    const line = Option.getOrUndefined(yield* joined.settled)
    if (line === 'joined') return
    return yield* Effect.fail(line ?? 'the join neither joined nor failed')
  })

/** The next `WorkerLost` for one worker, or none within 5 s: the event the lease would deliver 60 s late. */
const workerLost = (subscription: PubSub.Subscription<CoordinatorEvent>, workerId: string) =>
  Stream.fromSubscription(subscription).pipe(
    Stream.filter((event): event is Extract<CoordinatorEvent, { _tag: 'WorkerLost' }> => event._tag === 'WorkerLost' && event.workerId === workerId),
    Stream.runHead,
    Effect.timeoutOption('5 seconds'),
  )

describe('fleet same-id rejoin', () => {
  // 15 s: a real coordinator and two real workers over loopback WebSockets.
  it.live(
    'a worker that reconnects under its id right after its socket closed is admitted',
    () =>
      live(
        Effect.gen(function* () {
          // A 60 s lease: waiting for it is exactly the silence that failed the next turn after the restart.
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 60_000, heartbeatMs: 1_000 })
          const kernel = yield* makeKernel([fleetPlugin({ coordinator })])
          const home = yield* workerHome('notrecode-same-id-worker-')
          const events = yield* PubSub.subscribe(coordinator.events)
          const first = yield* kernel.invoke(fleetEnroll, {})
          const before = yield* joinWorker({ url: first.url, token: first.token, workerId: 'w1', homeDirectory: home })
          assert.strictEqual(Option.getOrUndefined(yield* before.settled), 'joined', 'the first worker joined')
          yield* coordinator.awaitWorker('w1')

          // The restart: this connection closes without a frame saying so, and the id it held is the id it comes back with.
          yield* Fiber.interrupt(before.running)
          const lost = yield* workerLost(events, 'w1')
          assert.isTrue(Option.isSome(lost), 'the coordinator ends the session of a worker whose connection closed, instead of holding its id for the lease')

          const second = yield* kernel.invoke(fleetEnroll, {})
          const after = yield* joinWorker({ url: second.url, token: second.token, workerId: 'w1', homeDirectory: home })
          const settled = yield* after.settled
          assert.strictEqual(Option.getOrUndefined(settled), 'joined', 'the same worker id is admitted as soon as its earlier connection closed')
          const workers = yield* kernel.invoke(fleetWorkers, {})
          assert.deepStrictEqual(
            workers.map(worker => worker.id),
            ['w1'],
            'the restarted worker is listed once, not denied as already connected',
          )
        }),
      ),
    deadline,
  )

  // 15 s: a real coordinator, one hand-written WebSocket client and one real worker.
  it.live(
    'a session that stopped heartbeating yields its worker id to a new connection',
    () =>
      live(
        Effect.gen(function* () {
          // Heartbeat 50 ms: silent for more than 100 ms is silence a live session cannot show, since it beats 20 times a
          // second; well inside the 60 s lease, which stays the signal for a socket that is open but frozen.
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 60_000, heartbeatMs: 50 })
          const kernel = yield* makeKernel([fleetPlugin({ coordinator })])
          const enrollment = yield* kernel.invoke(fleetEnroll, {})
          yield* Effect.scoped(
            Effect.gen(function* () {
              // A session that is live but says nothing more: its socket stays open, so only its silence tells the
              // coordinator it is not answering.
              const socket = yield* Socket.makeWebSocket(enrollment.url)
              const writer = yield* socket.writer
              const pull = yield* Socket.readerString(socket)
              const decode = Schema.decodeUnknownOption(CoordinatorMessageJson)
              const welcomed = yield* Deferred.make<void>()
              const ended = yield* Deferred.make<void>()
              yield* Effect.forkScoped(
                pull.pipe(
                  Effect.flatMap(texts =>
                    Effect.sync(() => {
                      for (const text of texts) {
                        const frame = decode(text)
                        if (Option.isNone(frame) || frame.value._tag !== 'Welcome') continue
                        Deferred.doneUnsafe(welcomed, Effect.void)
                      }
                    }),
                  ),
                  Effect.forever,
                  // The coordinator closing this connection is a frame that never arrives: the reader ends instead.
                  Effect.onExit(() => Effect.suspend(() => Deferred.succeed(ended, undefined))),
                  Effect.ignore,
                ),
              )
              const hello: WorkerMessage = {
                _tag: 'Hello',
                token: enrollment.token,
                workerId: 'w1',
                capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'linux' },
                cachedBlobs: [],
                wireVersions: [...fleetWireVersions],
              }
              yield* writer.write(Schema.encodeSync(WorkerMessageJson)(hello))
              const greeted = yield* Deferred.await(welcomed).pipe(Effect.timeoutOption('5 seconds'))
              assert.isTrue(Option.isSome(greeted), 'the coordinator greeted this session, so its id is held by a live connection')

              // The silence the window measures is elapsed time and sends no event, so the restarted worker comes back the
              // way the daemon does: it retries, and the attempt that lands after two missed heartbeats is the one admitted.
              const lastRefusal = yield* Ref.make('no attempt was refused')
              const home = yield* workerHome('notrecode-silent-id-worker-')
              const admitted = yield* joinUntilAdmitted({ url: enrollment.url, token: enrollment.token, workerId: 'w1', homeDirectory: home }).pipe(
                Effect.tapError(line => Ref.set(lastRefusal, line)),
                Effect.retry(Schedule.spaced('200 millis')),
                Effect.timeoutOption('5 seconds'),
              )
              assert.isTrue(Option.isSome(admitted), `a silent session never yielded its id to the new connection: ${yield* Ref.get(lastRefusal)}`)
              // The replaced connection is told so, rather than kept open with work that will never be answered.
              const closed = yield* Deferred.await(ended).pipe(Effect.timeoutOption('5 seconds'))
              assert.isTrue(Option.isSome(closed), 'the coordinator closes the silent connection it replaced')
            }),
          )
        }),
      ),
    deadline,
  )
})
