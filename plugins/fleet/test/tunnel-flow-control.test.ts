import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Option, Queue, Schedule, Schema, Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { listenLoopback } from '../src/node.ts'
import { type CoordinatorMessage, CoordinatorMessageJson, fleetWireVersions, WorkerMessage } from '../src/protocol.ts'
import { makeFrameEncoder } from '../src/wire.ts'
import { live, startCluster } from './cluster.ts'

/**
 * A port tunnel is flow-controlled like a streamed output: `TunnelOpen` carries the window, and each side sends at most
 * that many `TunnelData` frames the other has not read, getting more back in `Credit` frames as its reader consumes them.
 * A fast dev server or a slow portal client therefore waits on its own socket instead of growing either side's memory.
 */

/** `TunnelData` frames one tunnel may hold unread per direction in these cases: small, so a few socket reads exhaust it. */
const window = 4

/** 64 MiB, far more than the window plus every socket buffer between the two ends can hold. */
const floodBytes = 64 * 1024 * 1024
const chunk = new Uint8Array(64 * 1024).fill(0x78)

/** What the coordinator holds unread for one worker right now, streams and tunnels together. */
const bufferedOn = (
  cluster: { readonly coordinator: { readonly liveWorkers: Effect.Effect<ReadonlyArray<{ readonly id: string; readonly buffered: number }>> } },
  workerId: string,
) => Effect.map(cluster.coordinator.liveWorkers, workers => workers.find(worker => worker.id === workerId)?.buffered ?? 0)

/**
 * A TCP server on the worker's loopback (the fleet's own `listenLoopback`), running `handler` per connection until the
 * scope ends. `open` counts the connections whose handler is still running.
 */
const serve = <E>(handler: (socket: Socket.Socket) => Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    const server = yield* listenLoopback()
    const port = server.address._tag === 'InetAddressV4' || server.address._tag === 'InetAddressV6' ? server.address.port : 0
    const open = { count: 0 }
    yield* Effect.forkScoped(
      server.run(socket =>
        Effect.scoped(
          Effect.gen(function* () {
            open.count += 1
            // Taking the reader opens the connection and keeps it paused: nothing is read until a handler pulls, so a
            // handler that never pulls is a port whose receive buffer fills.
            yield* socket.reader
            yield* handler(socket)
          }),
        ).pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => void (open.count -= 1)))),
      ),
    )

    return { port, open }
  })

/** Writes `floodBytes` as fast as the socket takes them (each write waits for `drain`), counting what it took. */
const flood = (socket: Socket.Socket, written: { bytes: number; done: boolean }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* socket.writer
      while (written.bytes < floodBytes) {
        yield* writer.write(chunk)
        written.bytes += chunk.byteLength
      }
      written.done = true
    }),
  )

/**
 * Samples `read` until it stops moving: two samples 150 ms apart that agree. A bounded wait on progress, never a pass
 * condition — the assertions after it decide.
 */
const settled = (read: () => number) =>
  Effect.gen(function* () {
    let last = -1
    return yield* Effect.sync(read).pipe(
      Effect.repeat({
        schedule: Schedule.spaced('150 millis'),
        until: value => {
          const same = value === last && value > 0
          last = value
          return same
        },
      }),
      Effect.timeout('20 seconds'),
    )
  })

/**
 * A worker that ignores its credit, as a hand-written WebSocket client: on `TunnelOpen` it sends `frames` `TunnelData`
 * frames at once and never waits for a `Credit`. Every frame the coordinator writes to it is kept.
 */
const connectGreedyWorker = (input: { readonly url: string; readonly token: string; readonly workerId: string; readonly frames: number }) =>
  Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(input.url)
    const writer = yield* socket.writer
    const pull = yield* Socket.readerString(socket)
    const decode = Schema.decodeUnknownOption(CoordinatorMessageJson)
    const encode = makeFrameEncoder(WorkerMessage)
    const received = yield* Queue.unbounded<CoordinatorMessage>()
    const greeted = yield* Deferred.make<void>()
    yield* Effect.forkScoped(
      pull.pipe(
        Effect.flatMap(texts =>
          Effect.forEach(texts, text =>
            Effect.gen(function* () {
              const frame = decode(text)
              if (Option.isNone(frame)) return
              Queue.offerUnsafe(received, frame.value)
              if (frame.value._tag === 'Welcome') yield* Deferred.succeed(greeted, undefined)
              if (frame.value._tag !== 'TunnelOpen') return
              const tunnelId = frame.value.tunnelId
              for (let index = 0; index < input.frames; index++) yield* writer.write(yield* encode({ _tag: 'TunnelData', tunnelId, data: chunk }))
            }),
          ),
        ),
        Effect.forever,
        Effect.ignore,
      ),
    )
    yield* writer.write(
      yield* encode({
        _tag: 'Hello',
        token: input.token,
        workerId: input.workerId,
        capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'test', streams: true, tunnels: true },
        cachedBlobs: [],
        wireVersions: [...fleetWireVersions],
      }),
    )
    yield* Deferred.await(greeted).pipe(Effect.timeout('5 seconds'))

    return { received }
  })

describe('fleet tunnel flow control', () => {
  // 30 s: a real worker over a loopback WebSocket and a 64 MiB flood that must stall; nothing asserts a duration.
  it.live(
    'a dev server writing faster than the portal client reads stalls on its socket, and the coordinator holds no more than the window',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1, tunnelWindow: window })
          const written = { bytes: 0, done: false }
          const app = yield* serve(socket => flood(socket, written))
          const scope = yield* Scope.make()
          const tunnel = yield* cluster.coordinator.openTunnel({ workerId: 'worker-1', port: app.port }).pipe(Scope.provide(scope))
          const release = yield* Deferred.make<void>()
          // The slow portal client: it takes one chunk and stops reading.
          const reading = yield* Effect.forkScoped(Stream.runForEach(tunnel.incoming, () => Deferred.await(release)))

          const stalledAt = yield* settled(() => written.bytes)
          assert.isFalse(written.done, 'the dev server could not write everything while the portal client did not read')
          assert.isBelow(stalledAt, floodBytes / 2, 'what the dev server wrote is bounded by the window and the socket buffers')
          assert.isAtMost(yield* bufferedOn(cluster, 'worker-1'), window, 'the coordinator holds no more frames than the window it granted')

          // Closing the host end releases what the tunnel held and the worker's end of the connection with it.
          yield* Fiber.interrupt(reading)
          yield* Scope.close(scope, Exit.void)
          const drained = yield* bufferedOn(cluster, 'worker-1').pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: count => count === 0 }),
            Effect.timeoutOption('5 seconds'),
          )
          assert.isTrue(Option.isSome(drained), 'the closed tunnel released every frame it held')
          const closed = yield* Effect.sync(() => app.open.count).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: count => count === 0 }),
            Effect.timeoutOption('5 seconds'),
          )
          assert.isTrue(Option.isSome(closed), "the worker's paused end of the connection closed with the tunnel")
        }),
      ),
    30_000,
  )

  // 30 s: a real worker and a worker-side server that never reads; the host's writes must stall on credit.
  it.live(
    'a host writing faster than the worker port reads waits for credit, and a close on the worker side releases the paused write',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1, tunnelWindow: window })
          const accepted = yield* Deferred.make<Socket.Socket>()
          // A port that accepts and never reads: its receive buffer fills, then the worker cannot write to it.
          const app = yield* serve(socket => Effect.andThen(Deferred.succeed(accepted, socket), Effect.never))
          const tunnel = yield* cluster.coordinator.openTunnel({ workerId: 'worker-1', port: app.port })
          const sent = { bytes: 0 }
          const writing = yield* Effect.forkScoped(
            Effect.gen(function* () {
              for (let index = 0; index < floodBytes / chunk.byteLength; index++) {
                yield* tunnel.write(chunk)
                sent.bytes += chunk.byteLength
              }
            }).pipe(Effect.exit),
          )
          const socket = yield* Deferred.await(accepted).pipe(Effect.timeout('10 seconds'))
          const stalledAt = yield* settled(() => sent.bytes)
          assert.isBelow(stalledAt, floodBytes / 2, 'the host paused on credit instead of handing every byte to the worker')

          // The worker's port goes away while the host waits for credit: the write fails instead of waiting forever.
          yield* Effect.scoped(Effect.flatMap(socket.writer, writer => writer.write(new Socket.CloseEvent(1011, 'gone'))))
          const ended = yield* Fiber.join(writing).pipe(Effect.timeout('10 seconds'))
          assert.isTrue(Exit.isFailure(ended), 'the paused write failed once the worker closed its end')
          if (Exit.isFailure(ended)) assert.include(String(ended.cause), 'closed')
        }),
      ),
    30_000,
  )

  // 10 s: a hand-written worker over a loopback WebSocket, no process.
  it.live(
    'a worker that sends tunnel bytes past its credit has its tunnel closed, and the coordinator never holds the excess',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0, tunnelWindow: window })
          const greedy = yield* connectGreedyWorker({ ...cluster.join('greedy-1'), frames: 10 * window })
          yield* cluster.coordinator.awaitWorker('greedy-1')
          const tunnel = yield* cluster.coordinator.openTunnel({ workerId: 'greedy-1', port: 4321 })
          const release = yield* Deferred.make<void>()
          const reading = yield* Effect.forkScoped(Stream.runForEach(tunnel.incoming, () => Deferred.await(release)).pipe(Effect.exit))

          const closed = yield* Stream.fromQueue(greedy.received).pipe(
            Stream.filter(frame => frame._tag === 'TunnelClose'),
            Stream.runHead,
            Effect.timeout('5 seconds'),
          )
          assert.isTrue(Option.isSome(closed), 'the coordinator closed the tunnel that overran its credit')
          assert.isAtMost(yield* bufferedOn(cluster, 'greedy-1'), window, 'the frames past the credit were never queued')

          yield* Deferred.succeed(release, undefined)
          const ended = yield* Fiber.join(reading).pipe(Effect.timeout('5 seconds'))
          assert.isTrue(Exit.isFailure(ended), 'the overrun tunnel failed instead of ending quietly')
          if (Exit.isFailure(ended)) assert.include(String(ended.cause), 'past the credit')
          assert.strictEqual(yield* bufferedOn(cluster, 'greedy-1'), 0, 'the ended tunnel holds nothing for the worker any more')
        }),
      ),
    10_000,
  )
})
