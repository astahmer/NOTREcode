import { harnessProcesses } from '@notrecode/agent-runtime-contracts/harness-processes'
import { HeavyRuns, Host } from '@notrecode/host'
import { processesLimits } from '@notrecode/processes/contracts'
import type { ResolvedCommandLimit } from '@notrecode/processes/limits'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CallerGrant, CallerSession, type CallerSessionShape, CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Clock, Config, Duration, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import {
  HostMetrics,
  HostStatusReading,
  HostMonitorFailure,
  type HostProcess,
  HostProcesses,
  type HostProcessesInput,
  hostEndSurplus,
  hostKill,
  hostLimits,
  hostMetrics,
  hostQueue,
  hostPrograms,
  hostProcesses,
  hostStatus,
  type HostTarget,
  hostTargets,
  hostWatch,
  type HostWatchInput,
  KillRefused,
  peersHostMetrics,
  peersHostProcesses,
  type ProcessScope,
  SurplusRefused,
} from './contracts.ts'
import { BusiestPrograms } from './busiest-programs.ts'
import { watchHeavyTsc } from './heavy-tsc.ts'
import { surplusOf } from './limits.ts'
import { listProcesses } from './process-list.ts'
import { processRows, makeSampler } from './sampler.ts'
import { HostStatusFeed } from './status-feed.ts'
import { makeStatusSampler } from './status-sampler.ts'
import { hostMonitorUi } from './ui-metadata.ts'
import { HostWatchFeed } from './watch-feed.ts'

/**
 * `host-monitor`: the host dashboard's server half. `machine.metrics` and `machine.processes` read this machine through one
 * shared sampler (a reading per interval, history only while somebody reads); `machine.kill` ends one process notrecode owns.
 * With `host`, both readings are produced by a paired installation and come back through federation's `peers.call`;
 * with `worker`, by a fleet worker through `fleet.readHost`. Every machine is read with the same two operations, and
 * `machine.watch` follows one through them while a Host panel is open. The one background read is a
 * `ps` every 30 seconds that logs the parent chain of a `tsc` past 4 GiB and keeps which programs used the processors
 * since the one before (`machine.programs`).
 */
export interface HostMonitorOptions {
  /** Two reads closer than this share one reading. Default 1000. */
  readonly intervalMs?: number | undefined
  /** How often `machine.status` samples while somebody follows it; it sends a reading only when the shown words change. Default 5000. */
  readonly statusIntervalMs?: number | undefined
  /** Points of history kept (one per reading). Default 120: four minutes at the dashboard's two seconds. */
  readonly historySize?: number | undefined
  /** The volume the Disk tile shows. Default the installation home (`NOTRECODE_HOME`, else `HOME`). */
  readonly diskPath?: string | undefined
  /** The processes `machine.processes` lists when the caller names no scope. Default `notrecode`: what notrecode runs. */
  readonly processScope?: ProcessScope | undefined
}

/** `notre://<key>/host/<name>`: a paired installation's host resource, the one a grant covers. */
const hostResource = /^notre:\/\/z[1-9A-HJ-NP-Za-km-z]+\/host\/[A-Za-z0-9._-]+$/u

const ProcessRecord = Schema.Struct({
  name: Schema.String,
  pid: Schema.NullOr(Schema.Int),
  thread: Schema.NullOr(Schema.String),
  status: Schema.String,
  /** Set for a process on another machine: its pid is a number of that machine and says nothing about this one. */
  worker: Schema.optionalKey(Schema.String),
})
const RuntimeHome = Schema.Struct({ home: Schema.String })
const decodeRuntimeHome = Schema.decodeUnknownOption(RuntimeHome)
const decodeRecords = Schema.decodeUnknownOption(Schema.Array(ProcessRecord))

/** Federation's held capabilities and the fleet's roster, read by id so this plugin loads without either. */
const HeldGrants = Schema.Array(Schema.Struct({ resource: Schema.String, operations: Schema.Array(Schema.String) }))
const decodeGrants = Schema.decodeUnknownOption(HeldGrants)
const Roster = Schema.Struct({
  hosts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      connected: Schema.Boolean,
      freeDiskBytes: Schema.NullOr(Schema.Number),
      freeMemoryBytes: Schema.NullOr(Schema.Number),
    }),
  ),
})
const decodeRoster = Schema.decodeUnknownOption(Roster)
/** `fleet.readHost`'s answers, read by shape so this plugin never imports the fleet. */
const WorkerMetrics = Schema.TaggedStruct('Metrics', { metrics: HostMetrics })
const WorkerStatus = Schema.TaggedStruct('Status', { status: HostStatusReading })
const WorkerProcesses = Schema.TaggedStruct('Processes', { processes: HostProcesses })
/** What `fleet.readHost` asks a worker for, written out here for the same reason. */
type WorkerAsk =
  | { readonly _tag: 'Metrics' | 'Status' }
  | { readonly _tag: 'Processes'; readonly input: Pick<HostProcessesInput, 'scope' | 'sort' | 'query' | 'limit'> }
/** What the fleet says when it cannot read a worker: its FleetFailure, as `invokeEncoded` hands it back inside OperationFailed. */
const decodeFleetRefusal = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))
const shortName = (hostname: string) => hostname.split('.')[0] ?? hostname
/** The tailnet's name for this machine: what workers dial and the fleet names its hosts by. */
const decodeTailnetSelf = Schema.decodeUnknownOption(Schema.Struct({ self: Schema.Struct({ name: Schema.String }) }))

/** The `<name>` a host resource ends with: what its owner called the machine when it shared it. */
const resourceName = (resource: string) => resource.slice(resource.lastIndexOf('/') + 1)

const ThreadTitle = Schema.Struct({ title: Schema.String })
const decodeTitle = Schema.decodeUnknownOption(ThreadTitle)

/** The spawn limits, read through the processes plugin when it is loaded; nothing when it is not (the guard is off). */
const configuredLimits: Effect.Effect<ReadonlyArray<ResolvedCommandLimit>, never, Kernel> = Effect.gen(function* () {
  const kernel = yield* Kernel
  const answer = yield* kernel.invoke(processesLimits, {}).pipe(Effect.option)

  return Option.isSome(answer) ? answer.value.limits : []
})

/** `machine.watch`'s pace when the caller names none. */
const watchEveryMs = 2000

/** The reads `machine.watch` carries that a caller with this grant is not served. A caller without a grant is this machine's own. */
const readsNotServed = (grant: ReadonlySet<string> | undefined) =>
  [hostMetrics, hostProcesses, hostLimits].filter(read => grant?.has(read.id) === false).map(read => read.id)

/** The feed follows the permissions of its component reads. */
const servedItsReads = Effect.gen(function* () {
  const missing = readsNotServed(yield* CallerGrant)

  return missing.length === 0
    ? Verdict.allow
    : Verdict.deny(
        `this client is not served ${missing.join(', ')}, which machine.watch carries. Pair it with \`@tools\` as well as \`@admin\` to follow the feed.`,
      )
})

/** One session check covers all parts of a reading. */
const servedForReading = Effect.fnUntraced(function* (session: CallerSessionShape | undefined) {
  if (session === undefined) return
  const ended = (message: string) =>
    new HostMonitorFailure({ message, accessChanged: true, hint: 'Pair this client with `@tools` as well as `@admin`, then open the Machine panel again.' })
  const { grant } = yield* session.check(hostWatch.id).pipe(Effect.mapError(() => ended('this client is no longer served machine.watch')))
  const missing = readsNotServed(grant)
  if (missing.length > 0) return yield* ended(`this client is no longer served ${missing.join(', ')}, which machine.watch carries`)
})

/**
 * One machine followed through its own reads, so whatever guards or extends `machine.metrics` and `machine.processes` covers
 * the feed too; the sampler makes the two of one tick the same reading. Nothing is sampled once the follower leaves.
 */
const watchMachine = ({ everyMs = watchEveryMs, since, ...table }: HostWatchInput) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const session = yield* CallerSession
      const machine = {
        ...(table.host === undefined ? {} : { host: table.host }),
        ...(table.worker === undefined ? {} : { worker: table.worker }),
      }
      const local = table.host === undefined && table.worker === undefined
      // `machine.limits` runs its own `ps`: a tick pays for it only while a limit is configured.
      const limits = Effect.gen(function* () {
        if (!local || (yield* configuredLimits).length === 0) return []

        // The limits count processes, so they fail when the process table is unread; the metrics already say why.
        return (yield* kernel.invoke(hostLimits, {}).pipe(Effect.orElseSucceed(() => ({ limits: [] })))).limits
      })
      const read = Effect.all(
        {
          metrics: kernel.invoke(hostMetrics, machine),
          listed: kernel.invoke(hostProcesses, table),
          limits,
        },
        { concurrency: 'unbounded' },
      )
      // Another machine's clock may be off: the wait never passes one interval.
      const wait = since === undefined ? 0 : Math.min(everyMs, Math.max(0, since + everyMs - (yield* Clock.currentTimeMillis)))

      return Stream.fromEffect(Effect.sleep(Duration.millis(wait))).pipe(
        Stream.flatMap(() => Stream.tick(Duration.millis(everyMs))),
        // Asked after the read, right before the reading leaves.
        Stream.mapEffect(() => Effect.tap(read, () => servedForReading(session))),
        Stream.mapAccum(
          () => HostWatchFeed.start(since),
          (sent, reading) => {
            const [now, element] = HostWatchFeed.next(sent, reading)
            return [now, [element]]
          },
        ),
      )
    }),
  )

const invalidHost = (host: string) =>
  new HostMonitorFailure({
    message: `${host} is not a paired installation`,
    hint: 'Name a paired installation as `notre://<its key>/host/<name>`; `notre peers list` shows the ones this installation knows.',
  })

export const makeHostMonitorPlugin = (options: HostMonitorOptions = {}) =>
  definePlugin({
    id: 'host-monitor',
    version: '0.1.0',
    operations: [
      hostMetrics,
      hostStatus,
      hostWatch,
      hostPrograms,
      hostProcesses,
      hostTargets,
      hostKill,
      hostLimits,
      hostQueue,
      hostEndSurplus,
      peersHostMetrics,
      peersHostProcesses,
      harnessProcesses,
    ],
    setup: Effect.gen(function* () {
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const configuredHome = yield* Config.option(Config.String('NOTRECODE_HOME'))
      const userHome = yield* Config.option(Config.String('HOME'))
      const home = Option.getOrElse(
        Option.orElse(configuredHome, () => userHome),
        () => '/',
      )
      const programs = BusiestPrograms.make(host.cpuTimes)
      yield* Effect.forkScoped(
        watchHeavyTsc({
          spawner,
          every: '30 seconds',
          thresholdKib: 4 * 1024 * 1024,
          platform: host.platform,
          onRows: programs.add,
          handle: yield* KernelHandle,
        }),
      )

      // The processes the supervisor runs, with their threads: read through the processes plugin when it is loaded, and
      // nothing (never a failure) when it is not.
      const supervised = Effect.gen(function* () {
        const kernel = yield* Kernel
        const raw = yield* kernel.invokeEncoded('processes.list', {}).pipe(Effect.option)

        const records = Option.getOrElse(Option.flatMap(raw, decodeRecords), () => [])
        return records.flatMap(record =>
          record.pid === null || record.status !== 'running' || record.worker !== undefined
            ? []
            : [{ pid: record.pid, name: record.name, thread: record.thread }],
        )
      })

      // The harness CLIs each agent runtime runs, with their threads: every runtime adds its own to this empty base.
      const harnesses = Effect.gen(function* () {
        const kernel = yield* Kernel
        return yield* kernel.invoke(harnessProcesses, {}).pipe(Effect.orElseSucceed(() => []))
      })

      // The home the session helpers name in their titles: the runtime's own, unknown in a kernel without the runtime.
      const runtimeHome = Effect.gen(function* () {
        const kernel = yield* Kernel
        const info = yield* kernel.invokeEncoded('runtime.info', {}).pipe(Effect.option)

        return Option.getOrNull(Option.map(Option.flatMap(info, decodeRuntimeHome), found => found.home))
      })

      const sampler = yield* makeSampler({
        spawner,
        fs,
        platform: host.platform,
        hostname: host.hostname,
        selfPid: host.pid,
        home: runtimeHome,
        diskPath: options.diskPath ?? home,
        intervalMs: options.intervalMs ?? 1000,
        historySize: options.historySize ?? 120,
        supervised,
        harnesses,
      })

      const statusIntervalMs = options.statusIntervalMs ?? 5000
      const statusReading = yield* makeStatusSampler({ host, spawner, fs, diskPath: options.diskPath ?? home, intervalMs: statusIntervalMs })

      /** One reading produced by a paired installation: `peers.call` signs it, the peer half answers it there. */
      const remote = <I, O, E>(target: string, operation: OperationDef<I, O, E, UnaryKind>, input: I) =>
        Effect.gen(function* () {
          if (!hostResource.test(target)) return yield* invalidHost(target)
          const kernel = yield* Kernel
          const encoded = yield* Schema.encodeEffect(operation.input)(input).pipe(
            Effect.mapError(
              () => new HostMonitorFailure({ message: `could not encode ${operation.id}`, hint: 'Report this: the input passed its own Schema.' }),
            ),
          )
          const raw = yield* Participants.asPartOf('host-monitor')(
            kernel.invokeEncoded('peers.call', { resource: target, operation: operation.id, input: encoded }),
          ).pipe(
            Effect.mapError(
              error =>
                new HostMonitorFailure({
                  message: `${target} did not answer: ${error._tag}`,
                  hint: 'Check that the installation is paired and online (`notre peers list`) and that it shares its machine readings with this installation.',
                }),
            ),
          )
          return yield* Schema.decodeUnknownEffect(operation.output)(raw).pipe(
            Effect.mapError(
              () =>
                new HostMonitorFailure({
                  message: `${target} answered ${operation.id} in a shape this version cannot read`,
                  hint: 'Update NOTREcode on both machines to the same version.',
                }),
            ),
          )
        })

      /** One fleet worker's own reading, asked through the fleet coordinator by id so this plugin loads without the fleet. */
      const fromWorker = <A>(worker: string, ask: WorkerAsk, answer: Schema.Decoder<A>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const raw = yield* kernel.invokeEncoded('fleet.readHost', { worker, ask }).pipe(
            Effect.mapError(
              error =>
                new HostMonitorFailure({
                  message: Option.getOrElse(
                    Option.map(error._tag === 'OperationFailed' ? decodeFleetRefusal(error.error) : Option.none(), refusal => refusal.message),
                    () => `${worker} did not answer: ${error._tag}`,
                  ),
                  hint: 'Check that the worker is connected (`notre fleet workers`) and runs the same NOTREcode version as this server.',
                }),
            ),
          )

          return yield* Schema.decodeUnknownEffect(answer)(raw).pipe(
            Effect.mapError(
              () =>
                new HostMonitorFailure({
                  message: `${worker} answered its machine reading in a shape this version cannot read`,
                  hint: 'Update NOTREcode on both machines to the same version.',
                }),
            ),
          )
        })

      const refuse = (pid: number, reason: KillRefused['reason'], message: string, hint: string) => new KillRefused({ pid, reason, message, hint })
      const surplusRefuse = (reason: SurplusRefused['reason'], message: string, hint: string) => new SurplusRefused({ reason, message, hint })
      const defaultScope = options.processScope ?? 'notrecode'

      /** SIGTERM one process; a structured failure so kill and end-surplus can each phrase their own refusal. */
      const killProcess = (row: HostProcess): Effect.Effect<void, { readonly message: string; readonly hint: string }> =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner
              .spawn(ChildProcess.make('kill', ['-s', 'TERM', String(row.pid)], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))
              .pipe(Effect.mapError(error => ({ message: `kill could not run: ${error.message}`, hint: 'Check that `kill` answers in a shell here.' })))
            const code = yield* handle.exitCode.pipe(
              Effect.mapError(error => ({ message: `kill could not run: ${error.message}`, hint: 'Check that `kill` answers in a shell here.' })),
            )
            if (Number(code) !== 0)
              yield* Effect.fail({
                message: `${row.name} (${row.pid}) could not be signalled`,
                hint: 'It may have stopped already, or it runs as another account.',
              })
          }),
        )

      // Each thread's title through the threads plugin when it is loaded, so a row reads as the conversation, not its id.
      const titled = (metrics: HostMetrics) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threads = yield* Effect.forEach(
            metrics.threads,
            usage =>
              kernel.invokeEncoded('threads.get', { thread: usage.thread }).pipe(
                Effect.option,
                Effect.map(answer => ({
                  ...usage,
                  title: Option.getOrNull(Option.flatMap(answer, raw => Option.map(decodeTitle(raw), found => found.title))),
                })),
              ),
            { concurrency: 4 },
          )

          return { ...metrics, threads }
        })

      /**
       * Netdata's node filter and Grafana's instance picker: this machine, then the paired hosts this installation may read,
       * then the fleet workers, read through the fleet coordinator. A worker that is also a paired host is read as the paired host.
       */
      const targets = Effect.gen(function* () {
        const kernel = yield* Kernel
        const grants = Option.getOrElse(Option.flatMap(yield* kernel.invokeEncoded('capabilities.list', {}).pipe(Effect.option), decodeGrants), () => [])
        const paired = grants
          .filter(grant => hostResource.test(grant.resource) && grant.operations.includes(peersHostMetrics.id))
          .map((grant): HostTarget => ({ _tag: 'Paired', host: grant.resource, name: resourceName(grant.resource) }))
        const pairedNames = new Set(paired.map(target => target.name.toLowerCase()))
        const roster = Option.getOrElse(Option.flatMap(yield* kernel.invokeEncoded('fleet.machines', {}).pipe(Effect.option), decodeRoster), () => ({
          hosts: [],
        }))

        const workers = roster.hosts
          .filter(host => !pairedNames.has(host.id.toLowerCase()))
          .map((host): HostTarget => ({
            _tag: 'Worker',
            id: host.id,
            name: host.name === '' ? host.id : host.name,
            connected: host.connected,
            freeDiskBytes: host.freeDiskBytes,
            freeMemoryBytes: host.freeMemoryBytes,
          }))
        const tailnet = Option.flatMap(yield* kernel.invokeEncoded('tailscale.machines', {}).pipe(Effect.option), decodeTailnetSelf)
        const name = Option.isSome(tailnet) ? tailnet.value.self.name : shortName((yield* host.hostname) ?? 'this machine')

        return { targets: [{ _tag: 'Local', name } satisfies HostTarget, ...paired, ...workers] }
      })

      return [
        contribute(hostPrograms).impl({ name: 'kept', run: () => programs.latest }),
        contribute(harnessProcesses).impl({ name: 'recorded', strength: 'default', run: () => Effect.succeed([]) }),
        contribute(hostTargets).impl({ name: 'known', run: () => targets }),
        contribute(hostMetrics).impl({
          name: 'sample',
          run: input =>
            input.worker !== undefined
              ? Effect.map(fromWorker(input.worker, { _tag: 'Metrics' }, WorkerMetrics), answer => answer.metrics)
              : input.host === undefined
                ? Effect.flatMap(sampler.current, reading => titled(reading.metrics))
                : remote(input.host, peersHostMetrics, { host: input.host }),
        }),
        contribute(hostStatus).impl({
          name: 'sample',
          run: input =>
            Stream.tick(Duration.millis(statusIntervalMs)).pipe(
              Stream.mapEffect(() =>
                input.worker === undefined ? statusReading : Effect.map(fromWorker(input.worker, { _tag: 'Status' }, WorkerStatus), answer => answer.status),
              ),
              Stream.changesWith(HostStatusFeed.sameShown),
            ),
        }),
        contribute(hostWatch).admit({ name: 'served-its-reads', guard: () => servedItsReads }),
        contribute(hostWatch).impl({ name: 'sample', run: watchMachine }),
        contribute(hostProcesses).impl({
          name: 'sample',
          run: input =>
            input.worker !== undefined
              ? Effect.map(
                  fromWorker(
                    input.worker,
                    {
                      _tag: 'Processes',
                      input: {
                        scope: input.scope ?? defaultScope,
                        ...(input.sort === undefined ? {} : { sort: input.sort }),
                        ...(input.query === undefined ? {} : { query: input.query }),
                        ...(input.limit === undefined ? {} : { limit: input.limit }),
                      },
                    },
                    WorkerProcesses,
                  ),
                  answer => answer.processes,
                )
              : input.host === undefined
                ? Effect.map(sampler.current, reading => listProcesses(reading, input, defaultScope))
                : remote(input.host, peersHostProcesses, { ...input, host: input.host }),
        }),
        contribute(peersHostMetrics).impl({ name: 'sample', run: () => Effect.flatMap(sampler.current, reading => titled(reading.metrics)) }),
        contribute(peersHostProcesses).impl({
          name: 'sample',
          run: input => Effect.map(sampler.current, reading => listProcesses(reading, input, defaultScope)),
        }),
        contribute(hostKill).impl({
          name: 'terminate',
          run: input =>
            Effect.gen(function* () {
              const caller = (yield* CurrentInvocation).participant
              if (!Participants.actsAsPerson(caller))
                return yield* refuse(
                  input.pid,
                  'not-a-person',
                  `${caller.kind} ${caller.id} may not stop processes`,
                  'Ask the person at this machine to stop it from the Machine panel or `notre machine kill`.',
                )
              if (input.host !== undefined)
                return yield* refuse(
                  input.pid,
                  'remote',
                  'stopping a process on a paired installation is not offered',
                  'Stop it on that machine, from its own Machine panel or `notre machine kill`.',
                )
              const reading = yield* sampler.fresh
              if (reading.unread !== undefined)
                return yield* refuse(input.pid, 'failed', `the processes here could not be read: ${reading.unread.reason}`, reading.unread.hint)
              const row = processRows(reading).find(candidate => candidate.pid === input.pid)
              if (row === undefined)
                return yield* refuse(
                  input.pid,
                  'not-found',
                  `no process ${input.pid} runs on this machine`,
                  'It may have stopped already; `notre machine processes` lists the ones that run.',
                )
              if (row.owner === null)
                return yield* refuse(
                  input.pid,
                  'not-owned',
                  `${row.name} (${input.pid}) was not started by NOTREcode`,
                  'Only processes notrecode started can be ended here; use your system monitor for the others.',
                )
              if (!row.killable)
                return yield* refuse(
                  input.pid,
                  'protected',
                  `${row.owner.label} (${input.pid}) runs notrecode itself`,
                  'Stop NOTREcode with `notre server stop`, or the supervisor with `notre processes shutdown --confirm`.',
                )
              const owner = row.owner
              yield* killProcess(row).pipe(Effect.mapError(failure => refuse(input.pid, 'failed', failure.message, failure.hint)))

              return { pid: input.pid, name: row.name, owner }
            }).pipe(Effect.withSpan('host kill', { attributes: { pid: input.pid } })),
        }),
        contribute(hostLimits).impl({
          name: 'limits',
          run: () =>
            Effect.gen(function* () {
              // The process table is the whole read: a limit counts processes, so the machine's disk, memory, load and
              // network probes would be four processes and their output spent on an answer they never reach.
              const reading = yield* sampler.processes
              if (reading.unread !== undefined)
                return yield* new HostMonitorFailure({ message: `the processes here could not be read: ${reading.unread.reason}`, hint: reading.unread.hint })
              const limits = yield* configuredLimits

              return { limits: surplusOf({ rows: processRows(reading), agents: reading.agents, limits }) }
            }),
        }),
        contribute(hostQueue).impl({
          name: 'queue',
          // One reader for the queue and for `notre machine queue` (`HeavyRuns`): no `ps` of its own, no second system.
          run: () =>
            Effect.gen(function* () {
              const env = yield* host.env
              // The services setup already resolved, handed to the one reader the queue and this panel share.
              const reading = yield* HeavyRuns.read({ env }).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              )
              const row = (run: { readonly pid: number; readonly since: number; readonly workspace: string; readonly command: string }) => ({
                pid: run.pid,
                since: run.since,
                workspace: run.workspace,
                command: run.command,
              })

              return {
                directory: reading.directory,
                slots: reading.slots.map(row),
                waiting: reading.waiting.map(row),
                machine: {
                  cores: reading.machine.cores,
                  pressure: reading.machine.pressure,
                  outcome: reading.machine.outcome,
                  limit: reading.machine.limit,
                },
              }
            }),
        }),
        contribute(hostEndSurplus).impl({
          name: 'terminate-surplus',
          run: input =>
            Effect.gen(function* () {
              const caller = (yield* CurrentInvocation).participant
              if (!Participants.actsAsPerson(caller))
                return yield* surplusRefuse(
                  'not-a-person',
                  `${caller.kind} ${caller.id} may not stop processes`,
                  'Ask the person at this machine to stop them from the Machine panel or `notre machine end-surplus --yes`.',
                )
              // Ownership is re-read from the process table alone: ending a process needs no disk, memory or network probe.
              const reading = yield* sampler.processes
              if (reading.unread !== undefined)
                return yield* surplusRefuse('failed', `the processes here could not be read: ${reading.unread.reason}`, reading.unread.hint)
              const limits = yield* configuredLimits
              const statuses = surplusOf({ rows: processRows(reading), agents: reading.agents, limits }).filter(
                status => input.command === undefined || status.command === input.command,
              )
              const surplus = statuses.flatMap(status => status.surplus)
              // An agent may be in a turn or have background work, which nobody here can rule out: a person ends one by its pid.
              const agents = statuses
                .flatMap(status => status.leftAlone)
                .map(row => ({ _tag: 'Skipped' as const, pid: row.pid, name: row.name, reason: 'agent' as const }))
              if (surplus.length === 0 && agents.length === 0)
                return yield* surplusRefuse(
                  'nothing',
                  input.command === undefined ? 'no process is over a configured spawn limit now' : `no ${input.command} process is over its spawn limit now`,
                  'Run `notre machine limits` to see the configured limits and running counts.',
                )
              const signalled = yield* Effect.forEach(
                surplus,
                row =>
                  Effect.gen(function* () {
                    if (row.owner === null) return { _tag: 'Skipped' as const, pid: row.pid, name: row.name, reason: 'not-owned' as const }
                    if (!row.killable) return { _tag: 'Skipped' as const, pid: row.pid, name: row.name, reason: 'protected' as const }
                    return yield* killProcess(row).pipe(
                      Effect.as({ _tag: 'Ended' as const, pid: row.pid, name: row.name }),
                      Effect.catch(() => Effect.succeed({ _tag: 'Skipped' as const, pid: row.pid, name: row.name, reason: 'failed' as const })),
                    )
                  }),
                { concurrency: 1 },
              )
              const outcomes = [...signalled, ...agents]

              return {
                ended: outcomes.flatMap(outcome => (outcome._tag === 'Ended' ? [{ pid: outcome.pid, name: outcome.name }] : [])),
                skipped: outcomes.flatMap(outcome => (outcome._tag === 'Skipped' ? [{ pid: outcome.pid, name: outcome.name, reason: outcome.reason }] : [])),
              }
            }).pipe(Effect.withSpan('host end surplus')),
        }),
        // A paired installation may read this machine through `peers.call`: the two readings, covered by a `host` grant.
        // Federation is another plugin, selected by id, so this one loads without it.
        contributeEach({
          select: operation => operation.id === 'peers.operations',
          build: () => ({
            phase: 'finalize',
            name: 'host-readings',
            map: (known: ReadonlyArray<unknown>) =>
              Effect.succeed([
                ...known,
                { operation: peersHostMetrics.id, resourceKind: 'host', resourceField: 'host' },
                { operation: peersHostProcesses.id, resourceKind: 'host', resourceField: 'host' },
              ]),
          }),
        }),
        contributeUi({ plugin: 'host-monitor', entries: hostMonitorUi }),
      ]
    }),
  })
