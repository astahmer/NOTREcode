import { contribute, type EachContribution, type Contribution } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import {
  Process,
  ProcessControlFailure,
  type ProcessLogEvent,
  type ProcessPlacement,
  ProcessesError,
  ProcessStartFailed,
  processesFollow,
  processesList,
  processesLogs,
  processesRestart,
  processesStart,
  processesStop,
} from '@notrecode/processes/contracts'
import { Duration, Effect, Option, Schema, Scope, Semaphore, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { FleetFailure, fleetTunnel } from './contracts.ts'
import type { Coordinator, LeaseExpired, WorkerUnavailable } from './coordinator.ts'
import { listenLoopback } from './node.ts'
import type { ProcessCallOp } from './protocol.ts'
import { RemoteLog, type RemoteStart } from './worker-processes.ts'

/** How often a host-side follow of a worker process asks for new output: the local follow's own pace. */
const followPollMs = 250
const defaultStopGraceMs = 5_000
const decodeError = Schema.decodeUnknownEffect(ProcessesError)
const terminal = (status: Process['status']) => status !== 'running'

const unreachable = (operation: string) => (error: WorkerUnavailable | LeaseExpired) =>
  new ProcessControlFailure({
    operation,
    message: error._tag === 'LeaseExpired' ? `${error.workerId} stopped heartbeating; its lease expired` : `${error.workerId}: ${error.message}`,
    hint: (error._tag === 'WorkerUnavailable' ? error.hint : undefined) ?? 'Check the worker with fleet.workers; it answers again once it rejoins.',
  })

/**
 * `processes.*` for a process placed on a fleet worker (astahmer/NOTREcode#2): a start with `placement` runs under the
 * worker's own supervisor, and `logs`, `follow`, `stop`, `restart` and `list` reach it by name from here. Nothing about
 * a placed process is stored on this machine: which worker runs a name is remembered for this generation, and a name it
 * does not know is looked for on every connected worker, so a restarted host still finds a dev server that kept running.
 *
 * Not carried: `processes.input`/`resize` (a remote terminal), the host's process limits, and the escape stripping the
 * local follow does on a log's output.
 */
export const remoteProcesses = Effect.fn('remote processes make')(function* (coordinator: Coordinator) {
  /** Which worker runs a placed name, as this generation last saw it. */
  const placedOn = new Map<string, string>()

  /** One call on a worker's supervisor; its answer is decoded here, its typed error rebuilt as the local one would fail. */
  const call = <A>({
    workerId,
    op,
    input,
    output,
  }: {
    readonly workerId: string
    readonly op: ProcessCallOp
    readonly input: unknown
    readonly output: Schema.Codec<A, unknown>
  }) =>
    Effect.gen(function* () {
      const result = yield* coordinator.processCall({ workerId, op, input }).pipe(Effect.mapError(unreachable(`processes.${op} on ${workerId}`)))
      if (result._tag === 'Failed')
        return yield* decodeError(result.error).pipe(
          Effect.mapError(
            () =>
              new ProcessControlFailure({
                operation: `processes.${op} on ${workerId}`,
                message: 'the worker answered an error this host cannot read',
                hint: 'Upgrade the host and that worker together (notre upgrade).',
              }),
          ),
          Effect.flatMap(Effect.fail),
        )

      return yield* Schema.decodeUnknownEffect(output)(result.output).pipe(
        Effect.mapError(
          error =>
            new ProcessControlFailure({
              operation: `processes.${op} on ${workerId}`,
              message: `the worker answered output this host cannot read: ${error.message}`,
              hint: 'Upgrade the host and that worker together (notre upgrade).',
            }),
        ),
      )
    })

  const tagged = (workerId: string, record: Process): Process => ({ ...record, worker: workerId })

  /** The worker running `name`: the one this generation placed it on, else the first connected one that has it. */
  const locate = (name: string) =>
    Effect.gen(function* () {
      const known = placedOn.get(name)
      if (known !== undefined) return Option.some(known)
      const workers = yield* coordinator.processWorkers()
      const found = yield* Effect.forEach(workers, workerId => Effect.option(call({ workerId, op: 'get', input: { name }, output: Process })), {
        concurrency: 4,
      })
      const index = found.findIndex(Option.isSome)
      const workerId = workers[index]
      if (workerId !== undefined) placedOn.set(name, workerId)

      return Option.fromUndefinedOr(workerId)
    })

  const notFound = (error: unknown) => typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'ProcessNotFound'

  /** Runs `remote` when `name` is placed on a worker, else the local implementation; a local miss looks on the workers. */
  const routed = <A, E, R, E2, R2>(
    name: string,
    local: Effect.Effect<A, E, R>,
    remote: (workerId: string) => Effect.Effect<A, E2, R2>,
  ): Effect.Effect<A, E | E2, R | R2> => {
    const known = placedOn.get(name)
    if (known !== undefined) return remote(known)
    return local.pipe(
      Effect.catch((error): Effect.Effect<A, E | E2, R2> =>
        notFound(error)
          ? Effect.flatMap(locate(name), (found): Effect.Effect<A, E | E2, R2> => (Option.isSome(found) ? remote(found.value) : Effect.fail(error)))
          : Effect.fail(error),
      ),
    )
  }

  const choose = (placement: ProcessPlacement, start: { readonly name: string; readonly command: string }) =>
    Effect.gen(function* () {
      const workers = yield* coordinator.processWorkers(placement.labels ?? [])
      const chosen = placement.workerId === undefined ? workers[0] : workers.find(id => id === placement.workerId)
      if (chosen !== undefined) return chosen
      const asked = placement.workerId === undefined ? `a worker with labels ${(placement.labels ?? []).join(', ')}` : `worker ${placement.workerId}`
      return yield* new ProcessStartFailed({
        name: start.name,
        command: start.command,
        message: `${asked} is not connected, or runs a notrecode without placed processes`,
        hint: 'List the connected workers with fleet.workers; join or upgrade one (notre worker join, notre upgrade), or change `placement`.',
      })
    })

  const followRemote = (workerId: string, input: { readonly name: string; readonly tail?: number | undefined; readonly from?: number | undefined }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const first = yield* call({
          workerId,
          op: 'read',
          input: input.from === undefined ? { name: input.name, tail: input.tail ?? 200 } : { name: input.name, from: input.from },
          output: RemoteLog,
        })
        const head: ProcessLogEvent =
          input.from === undefined
            ? { _tag: 'Snapshot', process: tagged(workerId, first.process), text: first.text, cursor: first.cursor }
            : { _tag: 'Status', process: tagged(workerId, first.process) }
        const rest = Stream.paginate({ cursor: first.cursor, last: first.process }, state =>
          Effect.gen(function* () {
            const read = yield* call({ workerId, op: 'read', input: { name: input.name, from: state.cursor }, output: RemoteLog })
            const events: Array<ProcessLogEvent> = []
            if (read.process.status !== state.last.status || read.process.pid !== state.last.pid)
              events.push({ _tag: 'Status', process: tagged(workerId, read.process) })
            if (read.cursor > state.cursor && read.text !== '')
              events.push({ _tag: 'Append', process: tagged(workerId, read.process), text: read.text, cursor: read.cursor })
            // Ends like the local follow: the process stopped and a read found nothing left to drain.
            const drained = terminal(read.process.status) && read.cursor === state.cursor
            if (events.length === 0 && !drained) yield* Effect.sleep(Duration.millis(followPollMs))

            return [events, drained ? Option.none() : Option.some({ cursor: read.cursor, last: read.process })] as const
          }),
        )

        return Stream.concat(Stream.make(head), rest)
      }),
    )

  /** One loopback listener per worker port, made once and kept for the plugin generation. */
  const scope = yield* Effect.scope
  const listeners = new Map<string, number>()
  const gate = yield* Semaphore.make(1)
  const pipe = (workerId: string, port: number) => (socket: Socket.Socket) =>
    Effect.scoped(
      Effect.gen(function* () {
        const tunnel = yield* coordinator.openTunnel({ workerId, port })
        const writer = yield* socket.writer
        yield* Effect.raceFirst(
          Stream.runForEach(Socket.toStream(socket), data => tunnel.write(data)),
          Stream.runForEach(tunnel.incoming, data => writer.write(data)),
        )
      }),
    ).pipe(Effect.ignore)
  const tunnel = (workerId: string, port: number) =>
    Semaphore.withPermits(
      gate,
      1,
    )(
      Effect.gen(function* () {
        const key = `${workerId}:${port}`
        const known = listeners.get(key)
        if (known !== undefined) return known
        const server = yield* listenLoopback().pipe(Scope.provide(scope))
        const localPort = server.address._tag === 'InetAddressV4' || server.address._tag === 'InetAddressV6' ? server.address.port : 0
        yield* Effect.forkIn(server.run(pipe(workerId, port)).pipe(Effect.ignore), scope)
        listeners.set(key, localPort)

        return localPort
      }),
    )

  const contributions: ReadonlyArray<Contribution | EachContribution> = [
    contribute(fleetTunnel).impl({
      name: 'coordinator',
      run: input =>
        Effect.gen(function* () {
          const workers = yield* coordinator.processWorkers()
          if (!workers.includes(input.worker))
            return yield* new FleetFailure({
              message: `worker ${input.worker} is not connected, or runs a notrecode without port tunnels`,
              hint: 'List the connected workers with fleet.workers; upgrade that machine (notre upgrade) and rejoin it.',
            })
          const localPort = yield* tunnel(input.worker, input.port).pipe(
            Effect.mapError(
              error => new FleetFailure({ message: `could not listen for the tunnel: ${error.message}`, hint: 'Retry; another process may hold the port.' }),
            ),
          )

          return { worker: input.worker, port: input.port, localPort }
        }),
    }),
    ...[
      contribute(processesStart).around({
        name: 'fleet-placement',
        wrap: next => input =>
          input.placement === undefined
            ? next(input)
            : Effect.gen(function* () {
                const workerId = yield* choose(input.placement ?? {}, input)
                const calling = (yield* CurrentInvocation).scope.thread
                if (input.thread !== undefined && calling !== undefined && input.thread !== calling)
                  return yield* new ProcessStartFailed({
                    name: input.name,
                    command: input.command,
                    message: 'a call made from a thread cannot start a process for another thread',
                    hint: 'Omit `thread`: a process started from a thread belongs to that thread.',
                  })
                const request: RemoteStart = {
                  name: input.name,
                  command: input.command,
                  ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
                  thread: input.thread ?? calling ?? null,
                  env: input.env ?? {},
                  ports: input.ports ?? {},
                  restart: { policy: input.restart?.policy ?? 'never', maxRestarts: input.restart?.maxRestarts ?? 3 },
                  terminal: input.terminal ?? null,
                }
                const started = yield* call({ workerId, op: 'start', input: request, output: Process })
                placedOn.set(input.name, workerId)

                return tagged(workerId, started)
              }),
      }),
      contribute(processesLogs).around({
        name: 'fleet-placement',
        wrap: next => input =>
          routed(input.name, next(input), workerId =>
            Effect.map(call({ workerId, op: 'read', input: { name: input.name, tail: input.tail ?? 200 }, output: RemoteLog }), read => ({
              ...read,
              process: tagged(workerId, read.process),
            })),
          ),
      }),
      contribute(processesStop).around({
        name: 'fleet-placement',
        wrap: next => input =>
          routed(input.name, next(input), workerId =>
            Effect.map(call({ workerId, op: 'stop', input: { name: input.name, timeoutMs: input.timeoutMs ?? defaultStopGraceMs }, output: Process }), record =>
              tagged(workerId, record),
            ),
          ),
      }),
      contribute(processesRestart).around({
        name: 'fleet-placement',
        wrap: next => input =>
          routed(input.name, next(input), workerId =>
            Effect.map(
              call({ workerId, op: 'restart', input: { name: input.name, timeoutMs: input.timeoutMs ?? defaultStopGraceMs }, output: Process }),
              record => tagged(workerId, record),
            ),
          ),
      }),
      contribute(processesFollow).around({
        name: 'fleet-placement',
        wrap: next => input => {
          const known = placedOn.get(input.name)
          if (known !== undefined) return followRemote(known, input)
          // A local follow fails before its first event when the name is not here; only then are the workers asked.
          return next(input).pipe(
            Stream.catch(error =>
              notFound(error)
                ? Stream.unwrap(Effect.map(locate(input.name), found => (Option.isSome(found) ? followRemote(found.value, input) : Stream.fail(error))))
                : Stream.fail(error),
            ),
          )
        },
      }),
      contribute(processesList).around({
        name: 'fleet-placement',
        wrap: next => input =>
          Effect.gen(function* () {
            const local = yield* next(input)
            // A worker that does not answer lists nothing: the host's own processes are still worth reading.
            const remote = yield* Effect.forEach(
              yield* coordinator.processWorkers(),
              workerId =>
                call({ workerId, op: 'list', input: {}, output: Schema.Array(Process) }).pipe(
                  Effect.map(records => records.map(record => tagged(workerId, record))),
                  Effect.orElseSucceed(() => []),
                ),
              { concurrency: 4 },
            )
            for (const record of remote.flat()) if (record.worker !== undefined) placedOn.set(record.name, record.worker)
            const mine = remote.flat().filter(record => input.thread === undefined || record.thread === input.thread)

            return [...local, ...mine]
          }),
      }),
    ].map(whenLoaded),
  ]
  return contributions
})
