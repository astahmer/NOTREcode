import { Cause, Data, Effect, Exit, Queue, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { type CreditGate, makeCreditGate, makeCreditReturn } from './credit.ts'
import { dialLoopback } from './node.ts'
import type { WorkerMessage } from './protocol.ts'

/** One open tunnel: the coordinator's bytes not yet written to the port, and the credit this side has to send its own. */
interface TunnelEntry {
  readonly inbound: Queue.Queue<Uint8Array, Cause.Done | TunnelOverrun>
  /** Absent for a coordinator from before tunnel credit, which grants none and reads whatever arrives. */
  readonly gate: CreditGate | undefined
}

/** The coordinator sent `TunnelData` past the window it set: the tunnel closes, naming why. */
class TunnelOverrun extends Data.TaggedError('TunnelOverrun')<{ readonly message: string }> {}

/**
 * The worker's end of a port tunnel: each `TunnelOpen` dials `127.0.0.1:<port>` on this machine and copies bytes both
 * ways as `TunnelData` over the session the worker already opened, so the host reaches a worker port without the worker
 * opening an inbound one. A connection that cannot be made, or ends on either side, answers `TunnelClose`.
 *
 * Bytes are queued in arrival order and never dropped. A `TunnelOpen` that carries `credit` meters both directions with
 * it: this side sends at most that many `TunnelData` frames the coordinator has not read (it stops reading the port, so
 * a fast dev server waits on its own socket), holds at most that many of the coordinator's, and returns `Credit` as it
 * writes them to the port. One without `credit` comes from a coordinator that predates it, and runs unmetered.
 */
export const makeWorkerTunnels = Effect.fn('worker tunnels make')(function* (send: (message: WorkerMessage) => Effect.Effect<void, unknown>) {
  const scope = yield* Effect.scope
  const open = new Map<string, TunnelEntry>()

  const connect = (tunnelId: string, port: number, entry: TunnelEntry, window: number | undefined) =>
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* dialLoopback(port)
        const writer = yield* socket.writer
        const gate = entry.gate
        const returned = window === undefined ? undefined : makeCreditReturn(window, n => send({ _tag: 'Credit', requestId: tunnelId, n }))
        const outbound = Stream.runForEach(Socket.toStream(socket), data =>
          gate === undefined ? send({ _tag: 'TunnelData', tunnelId, data }) : Effect.andThen(gate.take, send({ _tag: 'TunnelData', tunnelId, data })),
        )
        // A chunk is read once the port took it: only then is its credit returned, so a port that does not read stops the host.
        const forward = Stream.runForEach(Stream.fromQueue(entry.inbound), data =>
          returned === undefined ? writer.write(data) : Effect.andThen(writer.write(data), returned.consumed),
        )
        yield* Effect.raceFirst(outbound, forward)
      }),
    )

  return {
    /** Dials the port in the session's scope; the answer to a refused dial is a `TunnelClose` naming why. */
    open: (tunnelId: string, port: number, credit: number | undefined) =>
      Effect.gen(function* () {
        const inbound =
          credit === undefined
            ? // audit-justified unbounded-queue: a coordinator from before tunnel credit, which does not wait for any
              yield* Queue.unbounded<Uint8Array, Cause.Done | TunnelOverrun>()
            : // Never full while the coordinator keeps to the window; one that overruns it closes the tunnel (`data`).
              yield* Queue.bounded<Uint8Array, Cause.Done | TunnelOverrun>(Math.max(1, credit))
        const entry: TunnelEntry = { inbound, gate: credit === undefined ? undefined : makeCreditGate(credit) }
        open.set(tunnelId, entry)
        yield* connect(tunnelId, port, entry, credit).pipe(
          Effect.exit,
          Effect.flatMap(exit =>
            send({
              _tag: 'TunnelClose',
              tunnelId,
              ...(Exit.isFailure(exit) ? { reason: `127.0.0.1:${port} on the worker: ${Cause.pretty(exit.cause).split('\n')[0]}` } : {}),
            }),
          ),
          Effect.ignore,
          Effect.ensuring(
            Effect.sync(() => {
              open.delete(tunnelId)
              entry.gate?.release()
            }),
          ),
          Effect.forkIn(scope),
        )
      }),
    data: (tunnelId: string, data: Uint8Array) =>
      Effect.sync(() => {
        const entry = open.get(tunnelId)
        if (entry === undefined || Queue.offerUnsafe(entry.inbound, data)) return
        // Holding it would make this machine's memory the coordinator's to grow: the tunnel closes and says why.
        Queue.failCauseUnsafe(
          entry.inbound,
          Cause.fail(new TunnelOverrun({ message: 'the coordinator sent tunnel bytes past the credit this worker granted' })),
        )
      }),
    /** The coordinator read `n` more of this tunnel's frames; a credit for a tunnel that already closed finds nothing. */
    credit: (tunnelId: string, n: number) => open.get(tunnelId)?.gate?.grant(n),
    close: (tunnelId: string) =>
      Effect.sync(() => {
        const entry = open.get(tunnelId)
        if (entry === undefined) return
        Queue.endUnsafe(entry.inbound)
        entry.gate?.release()
      }),
  }
})
