import * as NodeSocket from '@effect/platform-node/NodeSocket'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { Effect } from 'effect'
import { Socket } from 'effect/socket'

/** Bytes a loopback TCP proxy forwarded, per direction: everything on the wire, WebSocket framing included. */
interface WireCount {
  coordinatorToWorker: number
  workerToCoordinator: number
}

/** Copies `from` into `to` until either ends, adding every chunk's size through `count`. */
const forward = (from: Socket.Socket, to: Socket.Socket, count: (bytes: number) => void) =>
  Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* to.writer
      const pull = yield* Socket.readerBytes(from)
      for (;;)
        for (const chunk of yield* pull) {
          count(chunk.byteLength)
          yield* writer.write(chunk)
        }
    }),
  )

/**
 * A TCP proxy in front of a coordinator's WebSocket URL that counts every byte it forwards. A worker dialled through
 * `url` speaks to the coordinator unchanged, so what it counts is what that worker's link carried.
 */
export const startWireProxy = Effect.fn('fleet wire proxy')(function* (target: string) {
  const upstream = new URL(target)
  const count: WireCount = { coordinatorToWorker: 0, workerToCoordinator: 0 }
  const server = yield* NodeSocketServer.make({ port: 0, host: '127.0.0.1' })
  yield* Effect.forkScoped(
    server.run(client =>
      Effect.gen(function* () {
        const remote = yield* NodeSocket.makeNet({ port: Number(upstream.port), host: upstream.hostname })
        yield* Effect.raceFirst(
          forward(client, remote, bytes => {
            count.workerToCoordinator += bytes
          }),
          forward(remote, client, bytes => {
            count.coordinatorToWorker += bytes
          }),
        )
      }).pipe(Effect.ignore),
    ),
  )
  const url = new URL(target)
  url.hostname = '127.0.0.1'
  url.port = String(server.address._tag === 'UnixPathAddress' ? 0 : server.address.port)

  return { url: url.toString(), count }
})
