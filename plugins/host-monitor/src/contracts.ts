import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The host dashboard's operations: the machine (CPU, memory, disk, network, load) with a short history, its processes
 * with the NOTREcode owner of each (golden rule 13), and ending one that notrecode owns. `host` names a paired installation
 * (`notre://<its key>/host/<name>`): the reading is then produced there and answered through federation's `peers.call`,
 * so the fleet view reads every machine through the same two operations.
 */

const measured = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

export const OwnerKind = Schema.Literals(['server', 'supervisor', 'supervised', 'harness', 'helper', 'test', 'worker', 'notre', 'child'])
export type OwnerKind = typeof OwnerKind.Type

export const HostOwner = Schema.Struct({
  kind: OwnerKind,
  /** In the person's words: `NOTREcode server`, a supervised process's name, `claude`, `vitest`, a worker's title. */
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
  /** CPU and memory of every process notrecode owns, summed; null when the process table could not be read. */
  notrecodeCpuPercent: Schema.NullOr(measured),
  notrecodeMemoryBytes: Schema.NullOr(measured),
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
  /** The probes that did not answer or answered something unreadable, each with what would make it answer. */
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
  /** Whether `machine.kill` may end it: notrecode owns it and it is neither the server nor the supervisor. */
  killable: Schema.Boolean,
})
export type HostProcess = typeof HostProcess.Type

/**
 * One configured spawn limit against this machine's attributed processes. `surplus` holds the newer processes past `max`
 * that `machine.endSurplus` ends; `leftAlone` the ones past it that hold an agent, which may be working: only `machine.kill` stops one.
 */
export const HostLimitStatus = Schema.Struct({
  command: Schema.String,
  max: Schema.Int,
  running: Schema.Int,
  surplus: Schema.Array(HostProcess),
  leftAlone: Schema.Array(HostProcess),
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
  description: 'A fleet worker id (`machine.targets` lists them) to read instead of this machine; it answers through the fleet coordinator.',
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
  /** Present only when the process table could not be read: the empty list then means unknown, not "none runs". */
  unavailable: Schema.optionalKey(Schema.Struct({ reason: Schema.String, hint: Schema.String })),
})
export type HostProcesses = typeof HostProcesses.Type

export class HostMonitorFailure extends Schema.TaggedError<HostMonitorFailure>()('HostMonitorFailure', {
  message: Schema.String,
  hint: Schema.String,
  accessChanged: Schema.optionalKey(Schema.Literal(true)),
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
  id: 'machine.metrics',
  kind: 'query',
  description:
    'The machine notrecode runs on, now and over the last readings: CPU, memory, load against its cores, the home volume and network rates, plus what notrecode causes there (the server, supervised processes, agent CLIs, test runs, workers) and per thread, heaviest first. `host` reads a paired installation instead, `worker` a fleet worker. Read-only.',
  input: Schema.Struct({ host: Schema.optionalKey(HostField), worker: Schema.optionalKey(WorkerField) }),
  output: HostMetrics,
  error: HostMonitorFailure,
})

/** What the status bar items and a Fleet panel row draw: the host and its CPU, load, memory and disk, without the dashboard's lists. */
export const HostStatusReading = HostMetrics.mapFields(fields => ({
  host: fields.host,
  cpuPercent: fields.cpuPercent,
  load: fields.load,
  memory: fields.memory,
  disk: fields.disk,
  /** Why a number above is null, one entry per probe that failed. Absent when all answered, and on an older worker. */
  unavailable: Schema.optionalKey(fields.unavailable),
}))
export type HostStatusReading = typeof HostStatusReading.Type

export const hostStatus = defineOperation({
  id: 'machine.status',
  kind: 'stream',
  description:
    'This machine’s CPU, load, memory and disk for a status bar: one reading at once, then one each time a value it shows reads differently (35% to 36%, 21 GB to 22 GB), sampled every few seconds while somebody follows it. `worker` follows a fleet worker instead. machine.metrics is the full reading. Read-only.',
  input: Schema.Struct({ worker: Schema.optionalKey(WorkerField) }),
  output: HostStatusReading,
  error: HostMonitorFailure,
})

export const hostProcesses = defineOperation({
  id: 'machine.processes',
  kind: 'query',
  description:
    'The processes of the machine notrecode runs on with their CPU, memory and CPU time, each naming the NOTREcode owner that started it (server, supervisor, a supervised process and its thread, an agent CLI, a test run, a worker) or none for the person’s own. Sort, filter by text, or keep only notrecode’s. `host` reads a paired installation, `worker` a fleet worker. Read-only.',
  input: HostProcessesInput,
  output: HostProcesses,
  error: HostMonitorFailure,
})

/** Which programs used this machine's processors in one stretch of about 30 seconds. */
export const HostPrograms = Schema.Struct({
  /** Epoch milliseconds of the two readings the stretch lies between. */
  from: Schema.Int,
  to: Schema.Int,
  /** Largest first, five at most, all processes of one program together: its name, never its arguments, and its share of all processors. */
  programs: Schema.Array(Schema.Struct({ name: Schema.String, percent: measured })),
  /** What else was used: smaller programs, and those that started and ended between the two readings. */
  restPercent: measured,
})
export type HostPrograms = typeof HostPrograms.Type

export const hostPrograms = defineOperation({
  id: 'machine.programs',
  kind: 'query',
  description:
    'The programs that used most of this machine’s processors between the last two readings of its processes, about 30 seconds apart: names and shares only. Answers what is kept and reads no process; null until two readings are there. Read-only.',
  input: Schema.Struct({}),
  output: Schema.NullOr(HostPrograms),
})

/** What following a machine takes: the table's own ask, the pace, and where the caller's history ends. */
export const HostWatchInput = Schema.Struct({
  ...HostProcessesInput.fields,
  everyMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 60_000 }))).annotate({
    description: 'Milliseconds between two readings. Default 2000.',
  }),
  since: Schema.optionalKey(Schema.Int).annotate({
    description:
      'The `at` of the last history point the caller holds: only newer points are sent, and the first reading comes `everyMs` after it. Omitted: a reading at once, with the whole history.',
  }),
})
export type HostWatchInput = typeof HostWatchInput.Type

/** One reading as the feed sends it: whole except its two long lists, which carry what the feed has not sent yet. */
export const HostWatchReading = Schema.Struct({
  /** `history` holds only the points newer than the last one sent. */
  metrics: HostMetrics,
  /** How many points the machine keeps: a follower drops its older ones. */
  kept: Schema.Int,
  scope: ProcessScope,
  /** How many processes matched before `limit`. */
  matched: Schema.Int,
  /** The table's rows in order, by pid. */
  pids: Schema.Array(Schema.Int),
  /** The rows of `pids` that are new or read differently since the previous reading. */
  changed: Schema.Array(HostProcess),
  /** This machine's spawn limits; empty when none are configured or another machine is followed. */
  limits: Schema.Array(HostLimitStatus),
})
export type HostWatchReading = typeof HostWatchReading.Type

export const hostWatch = defineOperation({
  id: 'machine.watch',
  kind: 'stream',
  // Admin, not `ui`: it lists the machine's processes. A client also needs the reads the feed carries (`servedItsReads`).
  exposure: ['admin'],
  description:
    'Follows one machine for the Machine panel: machine.metrics, machine.processes and machine.limits as one reading every `everyMs`, sending only the new history points and the process rows that changed. `host` follows a paired installation, `worker` a fleet worker. Read-only.',
  input: HostWatchInput,
  output: HostWatchReading,
  error: HostMonitorFailure,
})

export const hostKill = defineOperation({
  id: 'machine.kill',
  kind: 'mutation',
  description:
    'Stops one process that notrecode owns on this machine (SIGTERM), after checking it again: never the server, the supervisor or a process notrecode did not start. Only a person may run it, with `confirm: true` (`--yes` on the CLI). Runs only when the person asked.',
  input: Schema.Struct({
    pid: Schema.Int.annotate({ description: 'The process id `machine.processes` lists with `killable: true`.' }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: ending a process cannot be undone.' }),
    host: Schema.optionalKey(HostField),
  }),
  output: Schema.Struct({ pid: Schema.Int, name: Schema.String, owner: HostOwner }),
  error: KillRefused,
})

export const hostLimits = defineOperation({
  id: 'machine.limits',
  kind: 'query',
  description:
    'The configured per-command spawn limits (processes plugin `limits`) against the processes attributed to notrecode on this machine: how many run, the newer `surplus` past `max`, and the agents past it that `machine.endSurplus` leaves alone (`leftAlone`). Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ limits: Schema.Array(HostLimitStatus) }),
  error: HostMonitorFailure,
})

/** One heavy run: holding a slot, or waiting for one (`@notrecode/host`'s `HeavyRuns`). */
const HeavyRunRow = Schema.Struct({
  pid: Schema.Int,
  /** Epoch milliseconds, UTC. */
  since: Schema.Number,
  workspace: Schema.String,
  command: Schema.String,
})
type HeavyRunRow = typeof HeavyRunRow.Type

/**
 * The heavy work this machine holds and the line for it (orchestrator's decision, 2026-12-22; the owner may veto): the
 * `system` and `acceptance` vitest runs,
 * web builds and whole typechecks that took a slot, who is waiting for one, and how many slots the machine allows now
 * (two, one while the machine is short of memory). Read from the same files the queue itself reads,
 * one reader for both. Read-only.
 */
export const hostQueue = defineOperation({
  id: 'machine.queue',
  kind: 'query',
  description:
    'The heavy work this machine is hosting and the runs waiting for a slot: a vitest run of the `system` or `acceptance` project, a web build, a whole typecheck. Each slot and each place in line names its owner, its start, its workspace and its command; the machine line says how many cores it has, how many slots that leaves, and whether memory pressure brought it to one. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    /** Where the slots and the line live: one directory per user, outside every checkout. */
    directory: Schema.String,
    slots: Schema.Array(HeavyRunRow),
    waiting: Schema.Array(HeavyRunRow),
    machine: Schema.Struct({ cores: Schema.Int, pressure: Schema.Boolean, outcome: Schema.String, limit: Schema.Int }),
  }),
  error: HostMonitorFailure,
})

export const hostEndSurplus = defineOperation({
  id: 'machine.endSurplus',
  kind: 'mutation',
  description:
    'Stops every process past a configured spawn limit on this machine (SIGTERM), re-reading ownership first: never the server, the supervisor, an agent (it may be working; `machine.kill` stops one), or a process notrecode did not start. One `command` limits it to that limit; omitted, every limit with surplus. Only a person may run it, with `confirm: true` (`--yes` on the CLI). Runs only when the person asked.',
  input: Schema.Struct({
    command: Schema.optionalKey(Schema.String).annotate({
      description: 'The limit command to clean up, as `machine.limits` names it; every limit when omitted.',
    }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: ending processes cannot be undone.' }),
  }),
  output: Schema.Struct({
    ended: Schema.Array(Schema.Struct({ pid: Schema.Int, name: Schema.String })),
    skipped: Schema.Array(Schema.Struct({ pid: Schema.Int, name: Schema.String, reason: Schema.Literals(['not-owned', 'protected', 'agent', 'failed']) })),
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
  id: 'machine.targets',
  kind: 'query',
  description:
    'The machines machine.metrics and machine.processes can read: this one, each paired installation whose machine readings this installation holds a grant for (pass its `host`), and each fleet worker (pass its `worker` id), with what it last reported. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ targets: Schema.Array(HostTarget) }),
})

/** The peer halves: a paired installation answers these for its own machine; `host` is the resource its grant covers. */
export const peersHostMetrics = defineOperation({
  id: 'peers.host.metrics',
  kind: 'query',
  description: 'Internal seam: answers machine.metrics for this machine to another installation that holds a grant over it.',
  input: Schema.Struct({ host: Schema.NonEmptyString }),
  output: HostMetrics,
  error: HostMonitorFailure,
})

export const peersHostProcesses = defineOperation({
  id: 'peers.host.processes',
  kind: 'query',
  description: 'Internal seam: answers machine.processes for this machine to another installation that holds a grant over it.',
  input: HostProcessesInput,
  output: HostProcesses,
  error: HostMonitorFailure,
})
