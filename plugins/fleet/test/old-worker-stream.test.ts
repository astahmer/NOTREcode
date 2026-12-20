import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Option, Queue, Schedule, Schema, Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { type CoordinatorMessage, CoordinatorMessageJson, fleetWireVersions, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { live, startCluster } from './cluster.ts'

const oldWorkerId = 'old-1'

/**
 * A worker built before streamed commands, as a hand-written WebSocket client: the same `Hello` a pre-streaming notrecode
 * sends (no `streams` capability), then nothing but heartbeats, because that worker answers no request either. Every frame
 * the coordinator writes is kept: the frames such a worker never receives are the claim under test.
 */
const connectOldWorker = (input: { readonly url: string; readonly token: string; readonly heartbeatMs: number }) =>
  Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(input.url)
    const writer = yield* socket.writer
    const pull = yield* Socket.readerString(socket)
    const decode = Schema.decodeUnknownOption(CoordinatorMessageJson)
    const encode = Schema.encodeSync(WorkerMessageJson)
    const frames = yield* Queue.unbounded<CoordinatorMessage>()
    const greeted = yield* Deferred.make<void>()
    // A WebSocket only flushes to a peer whose frames are read, so this reader stays forked for the test's whole scope.
    yield* Effect.forkScoped(
      pull.pipe(
        Effect.flatMap(texts =>
          Effect.sync(() => {
            for (const text of texts) {
              const frame = decode(text)
              if (Option.isNone(frame)) continue
              Queue.offerUnsafe(frames, frame.value)
              if (frame.value._tag === 'Welcome') Deferred.doneUnsafe(greeted, Effect.void)
            }
          }),
        ),
        Effect.forever,
        Effect.ignore,
      ),
    )
    const hello: WorkerMessage = {
      _tag: 'Hello',
      token: input.token,
      workerId: oldWorkerId,
      // `platform: 'legacy'` is a marker only: what makes this worker old is the missing `streams` key.
      capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'legacy' },
      cachedBlobs: [],
      wireVersions: [...fleetWireVersions],
    }
    yield* writer.write(encode(hello))
    yield* Effect.forkScoped(writer.write(encode({ _tag: 'Heartbeat' })).pipe(Effect.ignore, Effect.repeat(Schedule.spaced(input.heartbeatMs)), Effect.asVoid))

    return { frames, greeted }
  })

type Attempt<E> =
  | { readonly _tag: 'Failed'; readonly error: E }
  | { readonly _tag: 'Succeeded' }
  | { readonly _tag: 'Asked'; readonly frame: CoordinatorMessage['_tag'] }

/**
 * Settles a streamed call against the old worker three ways: it failed, it succeeded, or the coordinator asked that worker
 * to do something. The last one is the failure this file is about: an old worker answers nothing, so the caller waits for a
 * timeout instead of reading a refusal. The 5 s bound is the assertion, not a measurement.
 */
const settle = <A, E>(frames: Queue.Queue<CoordinatorMessage>, attempt: Effect.Effect<A, E>): Effect.Effect<Attempt<E>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const asked = yield* Deferred.make<CoordinatorMessage['_tag']>()
    const watching = yield* Effect.forkScoped(
      Stream.runForEach(Stream.fromQueue(frames), frame =>
        // Welcome is the handshake and Denied a refusal: neither asks the worker for anything.
        frame._tag === 'Welcome' || frame._tag === 'Denied' ? Effect.void : Deferred.succeed(asked, frame._tag).pipe(Effect.asVoid),
      ),
    )
    const raced = yield* Effect.raceFirst(
      Effect.match(attempt, {
        onFailure: (error): Attempt<E> => ({ _tag: 'Failed', error }),
        onSuccess: (): Attempt<E> => ({ _tag: 'Succeeded' }),
      }),
      Deferred.await(asked).pipe(Effect.map((frame): Attempt<E> => ({ _tag: 'Asked', frame }))),
    ).pipe(Effect.timeoutOption('5 seconds'), Effect.ensuring(Fiber.interrupt(watching)))

    if (Option.isNone(raced)) assert.fail(`the call neither failed nor reached ${oldWorkerId} within 5 s`)
    return Option.getOrThrow(raced)
  })

describe('fleet streamed commands on a worker built before streamed commands', () => {
  // 5 s inside `settle`, the only timeout this file has: the fixture worker is a hand-written WebSocket client, no process.
  it.live(
    'a stream to a worker whose Hello lacks `streams` is refused with a recovery hint, and no frame is written to it',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          const enrollment = cluster.join(oldWorkerId)
          const old = yield* connectOldWorker({ url: enrollment.url, token: enrollment.token, heartbeatMs: 1_000 })
          const welcomed = yield* Deferred.await(old.greeted).pipe(Effect.timeoutOption('5 seconds'))
          assert.isTrue(Option.isSome(welcomed), 'the coordinator greeted this worker, so its session is live and can be sent frames')
          yield* cluster.coordinator.awaitWorker(oldWorkerId)

          // The same seam `fleet.exec` calls: a coordinator that assumed streamed commands would write RunStream here, and
          // this worker would never answer it, so the caller would sit until its own timeout instead of reading a refusal.
          const settled = yield* settle(
            old.frames,
            Stream.runDrain(
              cluster.coordinator.runStream({
                workerId: oldWorkerId,
                snapshotId: 'snapshot-for-a-worker-with-no-streams',
                binary: 'node',
                args: ['-e', '0'],
                env: {},
                stdin: null,
                cwd: '.',
                timeoutMs: undefined,
              }),
            ),
          )
          if (settled._tag === 'Asked') {
            assert.fail(`the coordinator wrote a ${settled.frame} frame to a worker built before streamed commands: it answers nothing, so the call hangs`)
            return
          }
          if (settled._tag === 'Succeeded') {
            assert.fail('the stream ran on a worker that never declared `streams: true`')
            return
          }
          assert.strictEqual(settled.error._tag, 'WorkerUnavailable')
          assert.include(settled.error.message, oldWorkerId)
          assert.include(settled.error.hint, 'notre upgrade')
          // The refusal registers no queue for the request: a leftover one would make a maintenance drain wait on a worker
          // that will never answer.
          assert.strictEqual(cluster.coordinator.outstanding(oldWorkerId), 0, 'the refused stream left nothing outstanding')
        }),
      ),
    10_000,
  )
})
