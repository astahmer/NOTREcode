import { Effect, FileSystem, Option, Schema, Scope, Semaphore, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { listenLoopback } from './node.ts'
import { makeStagedFile } from './staged-file.ts'

/**
 * The address this machine reaches a worker's NOTREcode at: one loopback port per worker, the same one after a restart,
 * because a pairing is bound to the address it was made for. The worker's own port changes with every start, so each
 * connection asks for the current one. Kept in `<stateDirectory>/fleet/notrecode-ports.json`.
 */

const PortsFile = Schema.fromJsonString(Schema.Struct({ version: Schema.Literal(1), ports: Schema.Record(Schema.String, Schema.Int) }))
const encodePortsFile = Schema.encodeSync(PortsFile)
const decodePortsFile = Schema.decodeUnknownOption(PortsFile)

/** One end of a tunnel to a worker port, as the coordinator opens it. */
interface TunnelEnd<E> {
  readonly incoming: Stream.Stream<Uint8Array, E>
  readonly write: (data: Uint8Array) => Effect.Effect<void, E>
}

/** Carries one accepted connection through a tunnel until either side ends. */
export const pipeSocket = Effect.fnUntraced(function* <E>(socket: Socket.Socket, tunnel: TunnelEnd<E>) {
  const writer = yield* socket.writer
  yield* Effect.raceFirst(
    Stream.runForEach(Socket.toStream(socket), data => tunnel.write(data)),
    Stream.runForEach(tunnel.incoming, data => writer.write(data)),
  )
})

export const makeNotrecodeForwards = Effect.fn('fleet notrecode forwards')(function* <E, R>(options: {
  readonly file: string | undefined
  /** Opens a tunnel to the worker's NOTREcode as it runs now; fails when none does. */
  readonly open: (workerId: string) => Effect.Effect<TunnelEnd<E>, E, R>
}) {
  const fs = yield* FileSystem.FileSystem
  const scope = yield* Effect.scope
  const { file } = options
  const ports = new Map<string, number>()
  const gate = yield* Semaphore.make(1)
  const write = file === undefined ? undefined : yield* makeStagedFile({ file })
  const keep = Effect.suspend(() => (write === undefined ? Effect.void : write(encodePortsFile({ version: 1, ports: Object.fromEntries(ports) }))))

  const listen = Effect.fnUntraced(
    function* (workerId: string, port: number) {
      const server = yield* listenLoopback(port)
      const bound = server.address._tag === 'InetAddressV4' || server.address._tag === 'InetAddressV6' ? server.address.port : 0
      yield* Effect.forkScoped(
        server
          .run(socket => Effect.scoped(Effect.flatMap(options.open(workerId), tunnel => pipeSocket(socket, tunnel))).pipe(Effect.ignore))
          .pipe(Effect.ignore),
      )

      return bound
    },
    Effect.provideService(Scope.Scope, scope),
  )

  const text = file === undefined ? Option.none<string>() : yield* fs.readFileString(file).pipe(Effect.option)
  const kept = Option.flatMap(text, decodePortsFile)
  if (Option.isSome(text) && Option.isNone(kept))
    yield* Effect.logWarning(`fleet: ${file} holds no readable addresses; choose each machine under “Runs on” again to reach it`)
  if (Option.isSome(kept))
    for (const [workerId, port] of Object.entries(kept.value.ports))
      yield* listen(workerId, port).pipe(
        Effect.tap(bound => Effect.sync(() => ports.set(workerId, bound))),
        // Another program took the port: the next click on that machine gives it a new address and pairs it there.
        Effect.catch(error => Effect.logWarning(`fleet: port ${port} for ${workerId} is taken (${error.message}); choose that machine under “Runs on” again`)),
      )

  return {
    /** The address of a worker's NOTREcode on this machine, made on the first ask and kept across restarts. */
    origin: (workerId: string) =>
      gate.withPermit(
        Effect.gen(function* () {
          const known = ports.get(workerId)
          if (known !== undefined) return `http://127.0.0.1:${known}`
          const port = yield* listen(workerId, 0)
          ports.set(workerId, port)
          yield* keep.pipe(
            Effect.catch(error => Effect.logWarning(`fleet: could not write ${file ?? ''} (${error.reason._tag}); this address lasts until this server stops`)),
          )

          return `http://127.0.0.1:${port}`
        }),
      ),
  }
})
