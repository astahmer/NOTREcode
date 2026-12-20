import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, FileSystem, Option, Path, Queue, Ref, Schedule, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { fleetExec } from '../src/contracts.ts'
import { type CoordinatorMessage, CoordinatorMessageJson, fleetWireVersions, WorkerMessageJson } from '../src/protocol.ts'
import { live, startCluster, waitForEmptyRunDirectories } from './cluster.ts'

/**
 * A worker's `Output` frames are flow-controlled: `RunStream` carries the credit the coordinator grants, the worker stops
 * reading its program's pipes when the credit is spent, and the coordinator grants more as its consumer takes frames. A
 * program that writes faster than its caller reads therefore waits on its pipe instead of growing this host's memory.
 */

/** Output frames one stream may hold unconsumed in these cases: small, so a few pipe reads exhaust it. */
const window = 4

/**
 * Frames a stream may hold beyond its credit: the one-off frames no credit gates (`Collected`, `Changed`, a cleanup note
 * on stderr, and the terminal `StreamDone`/`Failed`).
 */
const unmetered = 4

/** 16 MiB of lines, written as fast as the pipe takes them: hundreds of pipe reads, so far more frames than the window. */
const floodBytes = 16 * 1024 * 1024
const floodScript = `const line = 'x'.repeat(1023) + '\\n'; for (let i = 0; i < ${floodBytes / 1024}; i++) process.stdout.write(line)`

/** Writes forever, respecting the pipe: it blocks on `drain` when nobody reads, so it is only ever ended by a kill. */
const endlessScript = [
  "console.error('pid:' + process.pid)",
  "const chunk = 'y'.repeat(65536)",
  "const pump = () => { while (process.stdout.write(chunk)); process.stdout.once('drain', pump) }",
  'pump()',
].join('\n')

/** What the coordinator holds unconsumed for one worker right now. */
const bufferedOn = (
  cluster: { readonly coordinator: { readonly liveWorkers: Effect.Effect<ReadonlyArray<{ readonly id: string; readonly buffered: number }>> } },
  workerId: string,
) => Effect.map(cluster.coordinator.liveWorkers, workers => workers.find(worker => worker.id === workerId)?.buffered ?? 0)

/**
 * A worker that ignores its credit, as a hand-written WebSocket client: on `RunStream` it sends `frames` `Output` frames
 * at once and never waits for a `Credit`. Every frame the coordinator writes to it is kept.
 */
const connectGreedyWorker = (input: { readonly url: string; readonly token: string; readonly workerId: string; readonly frames: number }) =>
  Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(input.url)
    const writer = yield* socket.writer
    const pull = yield* Socket.readerString(socket)
    const decode = Schema.decodeUnknownOption(CoordinatorMessageJson)
    const encode = Schema.encodeSync(WorkerMessageJson)
    const received = yield* Queue.unbounded<CoordinatorMessage>()
    const greeted = yield* Deferred.make<void>()
    // A WebSocket only flushes to a peer whose frames are read, so this reader stays forked for the test's whole scope.
    yield* Effect.forkScoped(
      pull.pipe(
        Effect.flatMap(texts =>
          Effect.forEach(texts, text =>
            Effect.gen(function* () {
              const frame = decode(text)
              if (Option.isNone(frame)) return
              Queue.offerUnsafe(received, frame.value)
              if (frame.value._tag === 'Welcome') yield* Deferred.succeed(greeted, undefined)
              if (frame.value._tag !== 'RunStream') return
              const requestId = frame.value.requestId
              for (let index = 0; index < input.frames; index++)
                yield* writer.write(encode({ _tag: 'Output', requestId, stream: 'stdout', text: `line ${index}\n` }))
            }),
          ),
        ),
        Effect.forever,
        Effect.ignore,
      ),
    )
    yield* writer.write(
      encode({
        _tag: 'Hello',
        token: input.token,
        workerId: input.workerId,
        capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'test', streams: true },
        cachedBlobs: [],
        wireVersions: [...fleetWireVersions],
      }),
    )
    yield* Deferred.await(greeted).pipe(Effect.timeout('5 seconds'))

    return { received }
  })

describe('fleet stream flow control', () => {
  // 10 s: a hand-written worker over a loopback WebSocket, no process.
  it.live(
    'a worker that sends output past its credit fails its stream and is cancelled, and the coordinator never holds the excess',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0, streamWindow: window })
          const greedy = yield* connectGreedyWorker({ ...cluster.join('greedy-1'), frames: 10 * (window + unmetered) })
          yield* cluster.coordinator.awaitWorker('greedy-1')
          const delivered = yield* Ref.make(0)
          const release = yield* Deferred.make<void>()
          const consuming = yield* Effect.forkScoped(
            Stream.runForEach(
              cluster.coordinator.runStream({
                workerId: 'greedy-1',
                snapshotId: 'snapshot-of-a-greedy-worker',
                binary: 'node',
                args: [],
                env: {},
                stdin: null,
                cwd: '.',
                timeoutMs: undefined,
              }),
              () =>
                Effect.gen(function* () {
                  yield* Ref.update(delivered, count => count + 1)
                  // The consumer holds on its first frame, so everything else the worker sends has to wait in the queue.
                  yield* Deferred.await(release)
                }),
            ).pipe(Effect.exit),
          )
          // The coordinator answers the overrun with a `Cancel`: that frame, not a clock, says the overrun was seen.
          const cancelled = yield* Stream.fromQueue(greedy.received).pipe(
            Stream.filter(frame => frame._tag === 'Cancel'),
            Stream.runHead,
            Effect.timeout('5 seconds'),
          )
          assert.isTrue(Option.isSome(cancelled), 'the coordinator cancelled the stream that overran its credit')
          assert.isAtMost(yield* bufferedOn(cluster, 'greedy-1'), window + unmetered, 'the frames past the credit were never queued')

          yield* Deferred.succeed(release, undefined)
          const ended = yield* Fiber.join(consuming).pipe(Effect.timeout('5 seconds'))
          assert.isTrue(Exit.isFailure(ended), 'the overrun stream failed instead of ending quietly')
          if (Exit.isFailure(ended)) assert.include(String(ended.cause), 'past the credit')
          // What the consumer read is what was queued: at most one batch it already held plus one full queue, never the
          // frames the worker sent past them.
          assert.isAtMost(yield* Ref.get(delivered), 2 * (window + unmetered), 'the frames past the credit were never delivered')
          assert.strictEqual(yield* bufferedOn(cluster, 'greedy-1'), 0, 'the ended stream holds nothing for the worker any more')
        }),
      ),
    10_000,
  )

  // 30 s: a real worker over a loopback WebSocket and a real `node` process writing 16 MiB to a consumer that sleeps per
  // frame. The deadline bounds a hung run; nothing here asserts a duration.
  it.live(
    'a program writing faster than its consumer reads keeps the coordinator queue within the credit, and loses no byte',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1, streamWindow: window })
          const largest = yield* Ref.make(0)
          const received = yield* Ref.make(0)
          const exits: Array<number | null> = []
          yield* Stream.runForEach(
            cluster.kernel.stream(fleetExec, { workerId: 'worker-1', binary: process.execPath, args: ['-e', floodScript], timeoutMs: 60_000 }),
            event =>
              Effect.gen(function* () {
                const held = yield* bufferedOn(cluster, 'worker-1')
                yield* Ref.update(largest, current => Math.max(current, held))
                if (event._tag === 'Stdout') yield* Ref.update(received, total => total + event.text.length)
                if (event._tag === 'Exited') exits.push(event.exitCode)
                // The slow consumer: every frame costs it a little, so an unmetered worker would pile frames up here.
                // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the consumer's pace, not a synchronization: nothing asserts on time
                yield* Effect.sleep('2 millis')
              }),
          )
          assert.deepStrictEqual(exits, [0], 'the program ran to its end')
          assert.strictEqual(yield* Ref.get(received), floodBytes, 'every byte the program wrote arrived, in spite of the pauses')
          assert.isAtMost(yield* Ref.get(largest), window + unmetered, 'the coordinator never held more frames than the credit it granted')
        }),
      ),
    30_000,
  )

  // 15 s: a real worker over a loopback WebSocket and a program that writes until it is killed.
  it.live(
    'a stream paused on its credit still cancels: the program is killed and its run directory deleted',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1, streamWindow: window })
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const runs = path.join(cluster.homes, 'worker-1', 'runs')
          const pid = yield* Deferred.make<number>()
          const holdForever = yield* Deferred.make<void>()
          const consuming = yield* Effect.forkScoped(
            Stream.runForEach(
              cluster.kernel.stream(fleetExec, { workerId: 'worker-1', binary: process.execPath, args: ['-e', endlessScript], timeoutMs: 60_000 }),
              event =>
                event._tag === 'Stderr' && event.text.startsWith('pid:')
                  ? Effect.andThen(Deferred.succeed(pid, Number(event.text.slice(4).trim())), Deferred.await(holdForever))
                  : Deferred.await(holdForever),
            ),
          )
          const program = yield* Deferred.await(pid).pipe(Effect.timeout('10 seconds'))
          // The consumer took one frame and stopped: the worker spends its credit and pauses, which is the state to cancel.
          // A bounded wait on what the coordinator holds, then the assertion decides.
          const held = yield* bufferedOn(cluster, 'worker-1').pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: count => count >= window - 1 }),
            Effect.timeoutOption('10 seconds'),
          )
          assert.isTrue(Option.isSome(held), 'the stream filled its credit while its consumer held')
          assert.isAtMost(yield* bufferedOn(cluster, 'worker-1'), window + unmetered, 'a paused stream holds no more than its credit')

          yield* Fiber.interrupt(consuming)
          yield* waitForEmptyRunDirectories(runs)
          assert.deepStrictEqual(yield* fs.readDirectory(runs), [], 'the cancelled run left no directory behind')
          const gone = yield* Effect.sync(() => {
            try {
              process.kill(program, 0)
              return false
            } catch {
              return true
            }
          }).pipe(Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: dead => dead }), Effect.timeoutOption('5 seconds'))
          assert.isTrue(Option.isSome(gone), 'the paused program was killed by the cancel')
          assert.strictEqual(yield* bufferedOn(cluster, 'worker-1'), 0, 'the cancelled stream released what it held')
        }),
      ),
    15_000,
  )
})
