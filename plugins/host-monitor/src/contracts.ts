import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The host dashboard's operations: the machine (CPU, memory, disk, network, load) with a short history, its processes
 * with the NOTREcode owner of each (golden rule 13), and ending one that notrecode owns. `host` names a paired installation
 * (`notre://<its key>/host/<name>`): the reading is then produced there and answered through federation's `peers.call`,
 * so the fleet view reads every machine through the same two operations.
 */

const measured = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

export const OwnerKind = Schema.Literals(['server', 'supervisor', 'supervised', 'harness', 'test', 'worker', 'notre', 'child'])
export type OwnerKind = typeof OwnerKind.Type

export const HostOwner = Schema.Struct({
  kind: OwnerKind,
  /** In the person's words: `NOTREcode server`, a supervised process's name, `claude`, `vitest`, a `notre` title. */
  label: Schema.String,
  /** The thread whose call started it, when its starter recorded one; null is unknown, not "no thread". */
  thread: Schema.NullOr(Schema.String),
})
export type HostOwner = typeof HostOwner.Type

/** One point of the history the dashboard draws: null where that probe did not answer. */
export const HostSample = Schema.Struct({
  at: Schema.Int,
  cpuPercent: Schema.NullOr(measured),
  memoryUsedBytes: Schema.NullOr(measured),
  load1: Schema.NullOr(measured),
  receivedPerSecond: Schema.NullOr(measured),
  sentPerSecond: Schema.NullOr(measured),
  /** CPU and memory of every process notrecode owns, summed. */
  notrecodeCpuPercent: measured,
  notrecodeMemoryBytes: measured,
})
export type HostSample = typeof HostSample.Type

/** What notrecode causes, one row per owner: the server, each supervised process, each harness CLI, the test runs… */
export const OwnerUsage = Schema.Struct({
  owner: HostOwner,
  processes: Schema.Int,
  cpuPercent: measured,
  memoryBytes: measured,
})
export type OwnerUsage = typeof OwnerUsage.Type

/** What one thread causes: every process its calls started (supervised processes, terminals, the CLIs they run). */
export const ThreadUsage = Schema.Struct({
  thread: Schema.String,
  /** The thread's title, when the threads plugin answers for it; null otherwise (unknown, not untitled). */
  title: Schema.NullOr(Schema.String),
  processes: Schema.Int,
  cpuPercent: measured,
  memoryBytes: measured,
})
export type ThreadUsage = typeof ThreadUsage.Type

export const HostMetrics = Schema.Struct({
  host: Schema.Struct({
    name: Schema.String,
    platform: Schema.String,
    cores: Schema.Int,
  }),
  at: Schema.Int,
  /** Share of every core in use, 0–100. */
  cpuPercent: Schema.NullOr(measured),
  /** 1, 5 and 15 minute load averages; divide by `cores` for the share. */
  load: Schema.NullOr(Schema.Struct({ one: measured, five: measured, fifteen: measured })),
  memory: Schema.NullOr(Schema.Struct({ totalBytes: measured, usedBytes: measured })),
  /** The volume the installation's home lives on. */
  disk: Schema.NullOr(Schema.Struct({ path: Schema.String, totalBytes: measured, availableBytes: measured })),
  /** Bytes per second over every interface but loopback, since the previous reading; null on the first one. */
  network: Schema.NullOr(Schema.Struct({ receivedPerSecond: measured, sentPerSecond: measured })),
  /** Oldest first; one point per reading, kept while somebody reads. */
  history: Schema.Array(HostSample),
  /** What notrecode causes, heaviest CPU first. */
  notrecode: Schema.Array(OwnerUsage),
  /** The same, per thread that started it, heaviest CPU first; processes no starter tied to a thread are left out. */
  threads: Schema.Array(ThreadUsage),
  /** The probes that did not answer, each with what would make it answer. */
  unavailable: Schema.Array(Schema.Struct({ probe: Schema.String, reason: Schema.String, hint: Schema.String })),
})
export type HostMetrics = typeof HostMetrics.Type

export const HostProcess = Schema.Struct({
  pid: Schema.Int,
  ppid: Schema.Int,
  /** The program's file name, or a notrecode process's whole title (`notre serve :7340`). */
  name: Schema.String,
  /** The command line, cut to 300 characters. */
  command: Schema.String,
  cpuPercent: measured,
  memoryBytes: measured,
  cpuTimeMs: measured,
  owner: Schema.NullOr(HostOwner),
  /** Whether `host.kill` may end it: notrecode owns it and it is neither the server nor the supervisor. */
  killable: Schema.Boolean,
})
export type HostProcess = typeof HostProcess.Type

/** One configured spawn limit against this machine's attributed processes. `surplus` holds the older processes past `max`. */
export const HostLimitStatus = Schema.Struct({
  command: Schema.String,
  max: Schema.Int,
  running: Schema.Int,
  surplus: Schema.Array(HostProcess),
})
export type HostLimitStatus = typeof HostLimitStatus.Type

export const ProcessSort = Schema.Literals(['cpu', 'memory', 'time', 'name', 'pid'])
export type ProcessSort = typeof ProcessSort.Type
export const ProcessScope = Schema.Literals(['notrecode', 'all'])
export type ProcessScope = typeof ProcessScope.Type

const HostField = Schema.NonEmptyString.annotate({
  description: 'A paired installation (`notre://<its key>/host/<name>`) to read instead of this machine; it answers through `peers.call`.',
})

const WorkerField = Schema.NonEmptyString.annotate({
  description: 'A fleet worker id (`host.targets` lists them) to read instead of this machine; it answers through the fleet coordinator.',
})

export const HostProcessesInput = Schema.Struct({
  host: Schema.optionalKey(HostField),
  worker: Schema.optionalKey(WorkerField),
  scope: Schema.optionalKey(ProcessScope).annotate({
    description: '`notrecode` lists only the processes notrecode owns, `all` every process. Default: the `host-monitor.processScope` setting (`notrecode`).',
  }),
  sort: Schema.optionalKey(ProcessSort).annotate({ description: 'Heaviest first by `cpu` (default), `memory` or `time`; `name` and `pid` ascending.' }),
  query: Schema.optionalKey(Schema.String).annotate({ description: 'Keeps the processes whose name, command or owner contains it, ignoring case.' }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }))).annotate({
    description: 'At most this many rows. Default 200.',
  }),
})
export type HostProcessesInput = typeof HostProcessesInput.Type

export const HostProcesses = Schema.Struct({
  at: Schema.Int,
  /** The scope the list was cut to: the one asked for, else the setting's. */
  scope: ProcessScope,
  /** How many processes matched before `limit`. */
  matched: Schema.Int,
  processes: Schema.Array(HostProcess),
})
export type HostProcesses = typeof HostProcesses.Type

export class HostMonitorFailure extends Schema.TaggedError<HostMonitorFailure>()('HostMonitorFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class KillRefused extends Schema.TaggedError<KillRefused>()('KillRefused', {
  pid: Schema.Int,
  reason: Schema.Literals(['not-found', 'not-owned', 'protected', 'not-a-person', 'remote', 'failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Ending the surplus of a spawn limit was refused or had nothing to end. */
export class SurplusRefused extends Schema.TaggedError<SurplusRefused>()('SurplusRefused', {
  reason: Schema.Literals(['not-a-person', 'nothing', 'failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const hostMetrics = defineOperation({
  id: 'host.metrics',
  kind: 'query',
  description:
    'The machine notrecode runs on, now and over the last readings: CPU, memory, load against its cores, the home volume and network rates, plus what notrecode causes there (the server, supervised processes, harness CLIs, test runs, workers) and per thread, heaviest first. `host` reads a paired installation instead, `worker` a fleet worker. Read-only.',
  input: Schema.Struct({ host: Schema.optionalKey(HostField), worker: Schema.optionalKey(WorkerField) }),
  output: HostMetrics,
  error: HostMonitorFailure,
})

/** What the status bar items draw: the host and its CPU, load, memory and disk, without the dashboard's lists. */
export const HostStatusReading = HostMetrics.mapFields(fields => ({
  host: fields.host,
  cpuPercent: fields.cpuPercent,
  load: fields.load,
  memory: fields.memory,
  disk: fields.disk,
}))
export type HostStatusReading = typeof HostStatusReading.Type

export const hostStatus = defineOperation({
  id: 'host.status',
  kind: 'stream',
  description:
    'This machine’s CPU, load, memory and disk for a status bar: one reading at once, then one each time a value it shows reads differently (35% to 36%, 21 GB to 22 GB), sampled every few seconds while somebody follows it. host.metrics is the full reading. Read-only.',
  input: Schema.Struct({}),
  output: HostStatusReading,
  error: HostMonitorFailure,
})

export const hostProcesses = defineOperation({
  id: 'host.processes',
  kind: 'query',
  description:
    'The processes of the machine notrecode runs on with their CPU, memory and CPU time, each naming the NOTREcode owner that started it (server, supervisor, a supervised process and its thread, a harness CLI, a test run, a worker) or none for the person’s own. Sort, filter by text, or keep only notrecode’s. `host` reads a paired installation, `worker` a fleet worker. Read-only.',
  input: HostProcessesInput,
  output: HostProcesses,
  error: HostMonitorFailure,
})

export const hostKill = defineOperation({
  id: 'host.kill',
  kind: 'mutation',
  description:
    'Ends one process that notrecode owns on this machine (SIGTERM), after checking it again: never the server, the supervisor or a process notrecode did not start. Only a person may run it, with `confirm: true` (`--yes` on the CLI). Runs only when the user asked.',
  input: Schema.Struct({
    pid: Schema.Int.annotate({ description: 'The process id `host.processes` lists with `killable: true`.' }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: ending a process cannot be undone.' }),
    host: Schema.optionalKey(HostField),
  }),
  output: Schema.Struct({ pid: Schema.Int, name: Schema.String, owner: HostOwner }),
  error: KillRefused,
})

export const hostLimits = defineOperation({
  id: 'host.limits',
  kind: 'query',
  description:
    'The configured per-command spawn limits (processes plugin `limits`) against the processes attributed to notrecode on this machine: how many run, and the older surplus past `max`. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ limits: Schema.Array(HostLimitStatus) }),
  error: HostMonitorFailure,
})

export const hostEndSurplus = defineOperation({
  id: 'host.endSurplus',
  kind: 'mutation',
  description:
    'Ends every process past a configured spawn limit on this machine (SIGTERM), re-reading ownership first: never the server, the supervisor, or a process notrecode did not start. One `command` limits it to that limit; omitted, every limit with surplus. Only a person may run it, with `confirm: true` (`--yes` on the CLI). Runs only when the user asked.',
  input: Schema.Struct({
    command: Schema.optionalKey(Schema.String).annotate({ description: 'The limit command to clean up, as `host.limits` names it; every limit when omitted.' }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: ending processes cannot be undone.' }),
  }),
  output: Schema.Struct({
    ended: Schema.Array(Schema.Struct({ pid: Schema.Int, name: Schema.String })),
    skipped: Schema.Array(Schema.Struct({ pid: Schema.Int, name: Schema.String, reason: Schema.Literals(['not-owned', 'protected', 'failed']) })),
  }),
  error: SurplusRefused,
})

/**
 * A machine the Host panel can be pointed at. `Local` is this one; `Paired` an installation whose host readings this one
 * holds a grant for (whether it answers is known only once it is read); `Worker` a fleet worker, read through the fleet
 * coordinator while it is connected, with what it last reported for when it is not.
 */
export const HostTarget = Schema.Union([
  Schema.TaggedStruct('Local', { name: Schema.String }),
  Schema.TaggedStruct('Paired', { host: Schema.String, name: Schema.String }),
  Schema.TaggedStruct('Worker', {
    id: Schema.String,
    name: Schema.String,
    connected: Schema.Boolean,
    freeDiskBytes: Schema.NullOr(measured),
    freeMemoryBytes: Schema.NullOr(measured),
  }),
])
export type HostTarget = typeof HostTarget.Type

export const hostTargets = defineOperation({
  id: 'host.targets',
  kind: 'query',
  description:
    'The machines host.metrics and host.processes can read: this one, each paired installation whose host readings this installation holds a grant for (pass its `host`), and each fleet worker (pass its `worker` id), with what it last reported. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ targets: Schema.Array(HostTarget) }),
})

/** The peer halves: a paired installation answers these for its own machine; `host` is the resource its grant covers. */
export const peersHostMetrics = defineOperation({
  id: 'peers.host.metrics',
  kind: 'query',
  description: 'Internal seam: answers host.metrics for this machine to a peer that holds a grant over its host resource.',
  input: Schema.Struct({ host: Schema.NonEmptyString }),
  output: HostMetrics,
  error: HostMonitorFailure,
})

export const peersHostProcesses = defineOperation({
  id: 'peers.host.processes',
  kind: 'query',
  description: 'Internal seam: answers host.processes for this machine to a peer that holds a grant over its host resource.',
  input: HostProcessesInput,
  output: HostProcesses,
  error: HostMonitorFailure,
})
