import { contribute, type EachContribution, type Contribution } from '@notrecode/kernel/contribution'
import { HostRoster } from './host-roster.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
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
  processesRunning,
  processesStart,
  processesStop,
  processesWatch,
} from '@notrecode/processes/contracts'
import { countRunning } from '@notrecode/processes/running'
import { Clock, Deferred, Duration, Effect, Option, PubSub, Schema, Scope, Semaphore, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { FleetFailure, fleetTunnel } from './contracts.ts'
import type { Coordinator, LeaseExpired, WorkerUnavailable } from './coordinator.ts'
import { listenLoopback } from './node.ts'
import { pipeSocket } from './notrecode-forward.ts'
import { PlacedProcessFile } from './placed-process-file.ts'
import type { ProcessCallOp } from './protocol.ts'
import { RemoteLog, type RemoteStart } from './worker-processes.ts'

/** How often a host-side follow of a worker process asks for new output: the local follow's own pace. */
const followPollMs = 250
const defaultStopGraceMs = 5_000
/** The counts of `processes.running` ask a machine again once its table is this old; they never wait for the answer. */
const countsReadAfter = Duration.seconds(30)
const decodeError = Schema.decodeUnknownEffect(ProcessesError)
const terminal = (status: Process['status']) => status !== 'running'

/** What this generation knows of one worker's process table. */
interface WorkerTable {
  /** The session that answered the last whole read; another one means the table was not read since it joined. */
  epoch: number | undefined
  /** When that read answered, for the age a held table is shown with. */
  readAt: number | undefined
  /** The last read of it failed. */
  silent: boolean
  /** Settled when the read now running ends; one runs at a time. */
  reading: Deferred.Deferred<void> | undefined
  /** Counts the records a start, stop or restart answered here, so a list asked before one does not undo it. */
  changes: number
  readonly changedAt: Map<string, number>
  /** Every thread that has, or may have, a process there. Only grows: a thread too many costs one read. */
  readonly threads: Set<string>
  readonly records: Map<string, Process>
}

export interface RemoteProcessesOptions {
  /** The longest a list waits for the machines, all together. */
  readonly listWaitMs: number
  /** After this long without an answer a machine counts as not answering, and the next list asks it again. */
  readonly readTimeoutMs: number
}

/** The last record of a process whose machine does not answer: what was running there may still run. */
const unanswered = (workerId: string, record: Process): Process =>
  record.status === 'running' || record.status === 'orphaned'
    ? { ...record, status: 'unknown', note: `${workerId} does not answer; it was ${record.status} when last read. \`notre fleet machines\` shows the machine.` }
    : record

/** A record held from an earlier read, while the machine takes its time over this one. */
const held = (workerId: string, record: Process, ageMs: number): Process =>
  (record.status === 'running' || record.status === 'orphaned') && record.note === null
    ? { ...record, note: `${workerId} has not answered yet; this is from ${Math.max(0, Math.round(ageMs / 1_000))} s ago.` }
    : record

const unreachable = (operation: string) => (error: WorkerUnavailable | LeaseExpired) =>
  new ProcessControlFailure({
    operation,
    message: error._tag === 'LeaseExpired' ? `${error.workerId} stopped heartbeating; its lease expired` : `${error.workerId}: ${error.message}`,
    hint: (error._tag === 'WorkerUnavailable' ? error.hint : undefined) ?? 'Check the worker with fleet.workers; it answers again once it rejoins.',
  })

/**
 * `processes.*` for a process placed on a fleet worker (astahmer/NOTREcode#2): a start with `placement` runs under the
 * worker's own supervisor, and `logs`, `follow`, `stop`, `restart` and `list` reach it by name from here. Which worker
 * runs a name is remembered for this generation, and a name it does not know is looked for on every connected worker, so
 * a restarted host still finds a dev server that kept running. The only thing kept on this machine is the list of what
 * was last seen running (`placed-process-file.ts`), so a machine that is away after a restart is not listed as empty.
 *
 * Not carried: `processes.input`/`resize` (a remote terminal), the host's process limits, and the escape stripping the
 * local follow does on a log's output.
 */
export const remoteProcesses = Effect.fn('remote processes make')(function* (coordinator: Coordinator, options: RemoteProcessesOptions) {
  const scope = yield* Effect.scope
  /** Which worker runs a placed name, as this generation last saw it. */
  const placedOn = new Map<string, string>()
  const tables = new Map<string, WorkerTable>()
  /** A start, stop or restart this host ran on a worker: the local supervisor's mark, which the watch follows, never moves for it. */
  const moved = yield* PubSub.sliding<{ readonly at: number }>(1)
  const tellMoved = Effect.flatMap(Clock.currentTimeMillis, at => PubSub.publish(moved, { at }))
  const tableOf = (workerId: string) => {
    const known = tables.get(workerId)
    if (known !== undefined) return known
    const table: WorkerTable = {
      epoch: undefined,
      readAt: undefined,
      silent: false,
      reading: undefined,
      changes: 0,
      changedAt: new Map(),
      threads: new Set(),
      records: new Map(),
    }
    tables.set(workerId, table)

    return table
  }
  const file = yield* PlacedProcessFile.make({ file: coordinator.placedFile })
  for (const record of file.last) {
    if (record.worker === undefined) continue
    const table = tableOf(record.worker)
    table.records.set(record.name, record)
    if (record.thread !== null) table.threads.add(record.thread)
  }
  const keep = Effect.suspend(() => file.keep([...tables.values()].flatMap(table => [...table.records.values()])))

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
                message: 'the worker answered an error this machine cannot read',
                hint: 'Update the machine and that worker together (notre update).',
              }),
          ),
          Effect.flatMap(Effect.fail),
        )

      return yield* Schema.decodeUnknownEffect(output)(result.output).pipe(
        Effect.mapError(
          error =>
            new ProcessControlFailure({
              operation: `processes.${op} on ${workerId}`,
              message: `the worker answered output this machine cannot read: ${error.message}`,
              hint: 'Update the machine and that worker together (notre update).',
            }),
        ),
      )
    })

  const tagged = (workerId: string, record: Process): Process => ({ ...record, worker: workerId })

  /** A record a worker just answered, kept for the day it does not answer. */
  const remembered = (workerId: string, answer: Process): Process => {
    const record = tagged(workerId, answer)
    const table = tableOf(workerId)
    table.records.set(record.name, record)
    if (record.thread !== null) table.threads.add(record.thread)
    placedOn.set(record.name, workerId)

    return record
  }

  const remember = (workerId: string, answer: Process) =>
    Effect.suspend(() => {
      const record = remembered(workerId, answer)
      const table = tableOf(workerId)
      table.changes += 1
      table.changedAt.set(record.name, table.changes)

      return Effect.as(keep, record)
    })

  /** Whether this session of a machine answered its last read, with no process. A failed or missing answer is not that. */
  const saidEmpty = (workerId: string) => {
    const table = tableOf(workerId)
    return !table.silent && table.epoch !== undefined && table.epoch === coordinator.sessionEpoch(workerId) && table.records.size === 0
  }

  /** What a list says of a machine: its records, those of one that is away, unread or failing as unknown. */
  const shown = (workerId: string, table: WorkerTable, connected: boolean): ReadonlyArray<Process> => {
    const known = connected && !table.silent && table.epoch !== undefined && table.epoch === coordinator.sessionEpoch(workerId)
    return [...table.records.values()].map(record => (known ? record : unanswered(workerId, record)))
  }
  const summary = (workerId: string, table: WorkerTable) =>
    shown(workerId, table, true)
      .map(each => `${each.name} ${each.status} ${each.pid} ${each.restarts}`)
      .toSorted()
      .join('\n')

  /** Reads a worker's whole table; one that does not answer keeps the records of its last answer. */
  const readTable = (workerId: string, table: WorkerTable) =>
    Effect.gen(function* () {
      const epoch = coordinator.sessionEpoch(workerId)
      const asked = table.changes
      const before = summary(workerId, table)
      const answer = yield* call({ workerId, op: 'list', input: {}, output: Schema.Array(Process) }).pipe(
        Effect.timeoutOption(options.readTimeoutMs),
        Effect.option,
      )
      const records = Option.flatten(answer)
      table.silent = Option.isNone(records)
      if (Option.isSome(records)) {
        const newer = (name: string) => (table.changedAt.get(name) ?? 0) > asked
        for (const name of table.records.keys()) if (!newer(name)) table.records.delete(name)
        for (const record of records.value) if (!newer(record.name)) remembered(workerId, record)
        table.changedAt.clear()
        table.epoch = epoch
        table.readAt = yield* Clock.currentTimeMillis
      }
      yield* keep
      if (summary(workerId, table) !== before) yield* tellMoved
    })

  /** The read of a machine that is running now, or a new one. It goes on when the list that started it stops waiting. */
  const reading = (workerId: string) =>
    Effect.suspend(() => {
      const table = tableOf(workerId)
      if (table.reading !== undefined) return Effect.succeed(table.reading)
      const done = Deferred.makeUnsafe<void>()
      table.reading = done
      const ended = Effect.suspend(() => {
        table.reading = undefined
        return Deferred.succeed(done, undefined)
      })

      return Effect.as(Effect.forkIn(Effect.ensuring(readTable(workerId, table), ended), scope), done)
    }).pipe(Effect.uninterruptible)

  /** The connected machines. One a person forgot takes its processes with it. */
  const present = Effect.gen(function* () {
    const connected = yield* coordinator.processWorkers()
    const hosts = new Set((yield* coordinator.hosts.list).map(host => host.id))
    for (const workerId of tables.keys()) if (!hosts.has(workerId) && !connected.includes(workerId)) tables.delete(workerId)

    return connected
  })

  /**
   * The placed processes, of one thread or of all. The host is the only one that starts a process for a thread on a
   * worker, so once a session's table was read, a worker without that thread has nothing to answer and is not asked.
   *
   * A machine that takes longer than `listWaitMs` holds nobody back: its last known records stand in, with their age,
   * and `processes.watch` tells when its answer changed them. One whose last answer was empty is read but not waited
   * for: only this host places processes there, and a start here puts its record in the table at once.
   */
  const listRemote = (thread: string | undefined) =>
    Effect.gen(function* () {
      const connected = yield* present
      const unread = (workerId: string) => tableOf(workerId).epoch !== coordinator.sessionEpoch(workerId)
      const asked = connected.filter(workerId => thread === undefined || unread(workerId) || tableOf(workerId).threads.has(thread))
      const empty = new Set(asked.filter(saidEmpty))
      const reads = yield* Effect.forEach(asked, reading)
      const awaited = reads.filter((_, index) => !empty.has(asked[index] ?? ''))
      yield* Effect.forEach(awaited, Deferred.await, { concurrency: 'unbounded', discard: true }).pipe(Effect.timeoutOption(options.listWaitMs))
      const late = new Set(asked.filter((_, index) => reads[index] !== undefined && !Deferred.isDoneUnsafe(reads[index])))
      yield* keep
      const now = yield* Clock.currentTimeMillis

      return [...tables]
        .flatMap(([workerId, table]) => {
          const records = shown(workerId, table, connected.includes(workerId))
          return late.has(workerId) && table.readAt !== undefined ? records.map(record => held(workerId, record, now - (table.readAt ?? now))) : records
        })
        .filter(record => thread === undefined || record.thread === thread)
    })

  /**
   * The placed jobs of each thread, from the tables held here. A start, stop or restart from this host is in them at once;
   * a machine whose table is old or unread is read beside the answer, and `processes.watch` tells what that changed.
   */
  const countRemote = Effect.gen(function* () {
    const connected = yield* present
    const now = yield* Clock.currentTimeMillis
    const due = connected.filter(workerId => {
      const table = tableOf(workerId)
      return table.epoch !== coordinator.sessionEpoch(workerId) || table.readAt === undefined || now - table.readAt >= Duration.toMillis(countsReadAfter)
    })
    yield* Effect.forEach(due, reading, { discard: true })

    return countRunning([...tables].flatMap(([workerId, table]) => shown(workerId, table, connected.includes(workerId))))
  })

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
      // A placed process runs until someone stops it, so it never fits a host with allowed hours.
      const takes = (id: string) => {
        const policy = coordinator.hosts.policy(id, WallClock.currentTimeMillis())
        return !policy.paused && HostRoster.fits(policy, undefined)
      }
      const named = workers.filter(id => placement.workerId === undefined || id === placement.workerId)
      const chosen = named.find(takes)
      if (chosen !== undefined) return chosen
      const [held] = named
      if (held !== undefined)
        return yield* new ProcessStartFailed({
          name: start.name,
          command: start.command,
          message: `${named.length === 1 ? `worker ${held} is` : `workers ${named.join(', ')} are`} paused, or limited to allowed hours, and a placed process has no end`,
          hint: `\`notre fleet machines\` shows which; let ${held} take it with \`notre fleet resume ${held}\` or \`notre fleet hours ${held} --always\`, or change \`placement\`.`,
        })
      const asked = placement.workerId === undefined ? `a worker with labels ${(placement.labels ?? []).join(', ')}` : `worker ${placement.workerId}`
      return yield* new ProcessStartFailed({
        name: start.name,
        command: start.command,
        message: `${asked} is not connected, or runs a notrecode without placed processes`,
        hint: 'List the connected workers with fleet.workers; join or update one (notre worker join, notre update), or change `placement`.',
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
  const listeners = new Map<string, number>()
  const gate = yield* Semaphore.make(1)
  const pipe = (workerId: string, port: number) => (socket: Socket.Socket) =>
    Effect.scoped(
      Effect.gen(function* () {
        const tunnel = yield* coordinator.openTunnel({ workerId, port })
        yield* pipeSocket(socket, tunnel)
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
              hint: 'List the connected workers with fleet.workers; update that machine (notre update) and rejoin it.',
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
                // Before the call: a start whose answer is lost may still have started, and a list must ask for it.
                if (request.thread !== null) tableOf(workerId).threads.add(request.thread)

                return yield* call({ workerId, op: 'start', input: request, output: Process }).pipe(
                  Effect.flatMap(answer => remember(workerId, answer)),
                  Effect.ensuring(tellMoved),
                )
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
            Effect.flatMap(
              call({ workerId, op: 'stop', input: { name: input.name, timeoutMs: input.timeoutMs ?? defaultStopGraceMs }, output: Process }),
              record => remember(workerId, record),
            ).pipe(Effect.ensuring(tellMoved)),
          ),
      }),
      contribute(processesRestart).around({
        name: 'fleet-placement',
        wrap: next => input =>
          routed(input.name, next(input), workerId =>
            Effect.flatMap(
              call({ workerId, op: 'restart', input: { name: input.name, timeoutMs: input.timeoutMs ?? defaultStopGraceMs }, output: Process }),
              record => remember(workerId, record),
            ).pipe(Effect.ensuring(tellMoved)),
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
      contribute(processesWatch).around({
        name: 'fleet-placement',
        wrap: next => input => Stream.unwrap(Effect.map(PubSub.subscribe(moved), placed => Stream.merge(next(input), Stream.fromSubscription(placed)))),
      }),
      contribute(processesList).around({
        name: 'fleet-placement',
        wrap: next => input =>
          Effect.gen(function* () {
            const local = yield* next(input)

            return [...local, ...(yield* listRemote(input.thread))]
          }),
      }),
      contribute(processesRunning).around({
        name: 'fleet-placement',
        wrap: next => input =>
          Effect.gen(function* () {
            const total = new Map((yield* next(input)).threads.map(each => [each.thread, each.running]))
            for (const each of yield* countRemote) total.set(each.thread, (total.get(each.thread) ?? 0) + each.running)

            return { threads: Array.from(total, ([thread, running]) => ({ thread, running })) }
          }),
      }),
    ].map(whenLoaded),
  ]
  return contributions
})
