import { Cause, Effect, Exit, Queue, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { dialLoopback } from './node.ts'
import type { WorkerMessage } from './protocol.ts'

/**
 * The worker's end of a port tunnel: each `TunnelOpen` dials `127.0.0.1:<port>` on this machine and copies bytes both
 * ways as `TunnelData` over the session the worker already opened, so the host reaches a worker port without the worker
 * opening an inbound one. A connection that cannot be made, or ends on either side, answers `TunnelClose`.
 *
 * Bytes are queued in arrival order and never dropped; there is no flow control beyond the WebSocket's own, which is
 * enough for a preview page and wrong for bulk transfer.
 */
export const makeWorkerTunnels = Effect.fn('worker tunnels make')(function* (send: (message: WorkerMessage) => Effect.Effect<void, unknown>) {
  const scope = yield* Effect.scope
  const open = new Map<string, Queue.Queue<Uint8Array, Cause.Done>>()

  const connect = (tunnelId: string, port: number, inbound: Queue.Queue<Uint8Array, Cause.Done>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* dialLoopback(port)
        const writer = yield* socket.writer
        const outbound = Stream.runForEach(Socket.toStream(socket), data => send({ _tag: 'TunnelData', tunnelId, data }))
        const forward = Stream.runForEach(Stream.fromQueue(inbound), data => writer.write(data))
        yield* Effect.raceFirst(outbound, forward)
      }),
    )

  return {
    /** Dials the port in the session's scope; the answer to a refused dial is a `TunnelClose` naming why. */
    open: (tunnelId: string, port: number) =>
      Effect.gen(function* () {
        // audit-justified unbounded-queue: the coordinator's bytes for one connection, in order; dropping one corrupts the stream
        const inbound = yield* Queue.unbounded<Uint8Array, Cause.Done>()
        open.set(tunnelId, inbound)
        yield* connect(tunnelId, port, inbound).pipe(
          Effect.exit,
          Effect.flatMap(exit =>
            send({
              _tag: 'TunnelClose',
              tunnelId,
              ...(Exit.isFailure(exit) ? { reason: `127.0.0.1:${port} on the worker: ${Cause.pretty(exit.cause).split('\n')[0]}` } : {}),
            }),
          ),
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => open.delete(tunnelId))),
          Effect.forkIn(scope),
        )
      }),
    data: (tunnelId: string, data: Uint8Array) =>
      Effect.sync(() => {
        const inbound = open.get(tunnelId)
        if (inbound !== undefined) Queue.offerUnsafe(inbound, data)
      }),
    close: (tunnelId: string) =>
      Effect.sync(() => {
        const inbound = open.get(tunnelId)
        if (inbound !== undefined) Queue.endUnsafe(inbound)
      }),
  }
})
