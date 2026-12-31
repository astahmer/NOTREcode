import { defineOperation } from '@notrecode/kernel/operation'
import { HostMetrics, HostProcesses, HostProcessesInput, HostStatusReading } from '@notrecode/host-monitor/contracts'
import { Schema, Struct } from 'effect'
import { AllowedHours } from './allowed-hours.ts'
import { HostAbsence } from './host-absence.ts'
import { SshUse } from './ssh-use.ts'
import { HostWeight } from './host-roster.ts'

/**
 * The cost of moving work between this process and a worker. Everything is in milliseconds or bytes per millisecond,
 * because the planner compares milliseconds only.
 */
export const CostModel = Schema.Struct({
  /** Process start plus module load for one `node <file>` or one shell command; added to every unit of work. */
  perFileSpawnMs: Schema.Number,
  /** Per shard: dispatch, snapshot materialization in the worker's run directory, result return. */
  workerStartupMs: Schema.Number,
  /** Per worker: the Prepare → Need → Blobs → Ready exchange. */
  syncRoundTripMs: Schema.Number,
  /** Transfer cost of the bytes a worker is missing. A constant, not measured: see the README's Open items. */
  bandwidthBytesPerMs: Schema.Number,
})
export type CostModel = typeof CostModel.Type

/** Calibrated on an Apple M4: the spawn cost of one 200 ms test file was about 70 ms (README, Calibration). */
export const defaultCostModel: CostModel = { perFileSpawnMs: 70, workerStartupMs: 40, syncRoundTripMs: 10, bandwidthBytesPerMs: 50_000 }

export const TestFile = Schema.Struct({
  path: Schema.String.annotate({ description: 'Test file path relative to the workspace root.' }),
  historicalMs: Schema.Number.annotate({ description: 'How long this file took on previous runs; the planner packs shards from it.' }),
})
export type TestFile = typeof TestFile.Type

export const TestResult = Schema.Struct({
  path: Schema.String,
  exitCode: Schema.Number,
  /** stdout, then stderr, capped; the tail is kept because a summary comes last. */
  output: Schema.String,
  durationMs: Schema.Number,
  /** `local`, or the worker id that ran the file. */
  ranOn: Schema.String,
})
export type TestResult = typeof TestResult.Type

/** One command's outcome, from the worker that ran it or from this process. */
export const CommandResult = Schema.Struct({
  command: Schema.String,
  /** Working directory relative to the workspace root (`/`-separated); `.` for the root itself. */
  cwd: Schema.String,
  status: Schema.Literals(['exited', 'timedOut']),
  /** Null when the process was killed by a signal (a timeout, or a lost worker's cleanup). */
  exitCode: Schema.NullOr(Schema.Number),
  stdout: Schema.String,
  stderr: Schema.String,
  durationMs: Schema.Number,
  ranOn: Schema.String,
})
export type CommandResult = typeof CommandResult.Type

const placementReasons = ['forced', 'no-eligible-workers', 'local-below-remote-floor', 'local-cheaper', 'remote-cheaper'] as const
export type PlacementReason = (typeof placementReasons)[number]

export const ShardEstimate = Schema.Struct({
  /** The worker the plan assigns the shard to. Advisory: at run time workers pull from a shared queue. */
  workerId: Schema.String,
  files: Schema.Array(Schema.String),
  transferBytes: Schema.Number,
  transferMs: Schema.Number,
  runtimeMs: Schema.Number,
  totalMs: Schema.Number,
})
export type ShardEstimate = typeof ShardEstimate.Type

export const RemoteEstimate = Schema.Struct({
  totalMs: Schema.Number,
  snapshotHashMs: Schema.Number,
  /** Bytes summed once per participating worker, not once per shard. */
  transferBytes: Schema.Number,
  shards: Schema.Array(ShardEstimate),
})
export type RemoteEstimate = typeof RemoteEstimate.Type

/** A placement decision, with the numbers and the reason that produced it. */
export const Placement = Schema.Struct({
  chosen: Schema.Literals(['local', 'remote']),
  reason: Schema.Literals(placementReasons),
  summary: Schema.String,
  local: Schema.Struct({ totalMs: Schema.Number, slots: Schema.Number }),
  /** Absent when the planner never needed the full remote estimate (no workers, or local beats the remote floor). */
  remote: Schema.optional(RemoteEstimate),
  /** Remote cost with nothing to transfer: checked before hashing the workspace. */
  remoteFloorMs: Schema.optional(Schema.Number),
  /** Present once the workspace was hashed; `tests.run` reuses that snapshot instead of hashing again. */
  snapshotId: Schema.optional(Schema.String),
  costModel: CostModel,
})
export type Placement = typeof Placement.Type

const commandPlacementReasons = ['forced', 'no-eligible-workers', 'chosen-worker', 'auto-picked-worker', 'provisioned-worker'] as const

export const CommandPlacement = Schema.Struct({
  chosen: Schema.Literals(['local', 'remote']),
  reason: Schema.Literals(commandPlacementReasons),
  summary: Schema.String,
  workerId: Schema.optional(Schema.String),
})
export type CommandPlacement = typeof CommandPlacement.Type

export class PlacementFailed extends Schema.TaggedError<PlacementFailed>()('PlacementFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class NoSuchWorker extends Schema.TaggedError<NoSuchWorker>()('NoSuchWorker', {
  workerId: Schema.String,
  live: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

export class FleetFailure extends Schema.TaggedError<FleetFailure>()('FleetFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const EnvName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u), Schema.isMaxLength(120))

/**
 * A run asked for secrets on a worker whose session did not join with a token bound to its id: any holder of an unbound
 * join token could claim that id, so nothing is sealed to it.
 */
export class WorkerNotBound extends Schema.TaggedError<WorkerNotBound>()('WorkerNotBound', {
  workerId: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const FleetError = Schema.Union([PlacementFailed, NoSuchWorker, FleetFailure, WorkerNotBound])
type FleetError = typeof FleetError.Type

/**
 * The most distinct repository keys a worker may advertise: one machine's checkouts, bounded so a summary stays a summary.
 */
export const maxRepositoryKeys = 32

/**
 * One checkout a worker holds, as the key a caller prefers: lower-case letters, digits, dot, dash and underscore, at most
 * 64 characters. A key is a label the worker was given, never a path this side scans for.
 */
export const RepositoryKey = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/u, {
    message: 'a repository key is lower-case letters, digits, dot, dash and underscore, at most 64 characters',
  }),
)

/**
 * An architecture a worker attests, and the one a caller may require: an exact lower-case name (`x64`, `arm64`). `unknown`
 * is refused, because a worker that cannot attest its architecture must never satisfy a hard requirement.
 */
const ArchName = Schema.String.check(
  Schema.isPattern(/^(?!unknown$)[a-z0-9][a-z0-9._-]{0,31}$/u, {
    message: 'an architecture is an exact lower-case name such as arm64 or x64',
  }),
)

const enrollHint = 'Run `notre worker join <url> --token <token>` on the other machine; the token is reusable until it expires.'

export const WorkerSummary = Schema.Struct({
  id: Schema.String,
  cpus: Schema.Number,
  slots: Schema.Number,
  tools: Schema.Array(Schema.String),
  platform: Schema.String,
  /** `arm64`, `x64`, … or `unknown` when a worker joined before it advertised one. */
  arch: Schema.String,
  /**
   * Keys of the checkouts this worker holds (`checkout-a`), at most 32 distinct ones. Absent on a worker from before this
   * field, and absent always means "nobody said": never "holds none".
   */
  repositories: Schema.optional(Schema.Array(RepositoryKey)),
  /** Content-addressed blobs the worker already holds, so the next sync can skip them. */
  cachedBlobs: Schema.Number,
  /** Labels the worker advertises (`gpu`, `region=eu`); `fleet.run { labels }` matches them. */
  labels: Schema.Array(Schema.String),
  /** Requests the worker has not answered yet. */
  outstanding: Schema.Number,
  /** A draining worker finishes what it holds and receives nothing new (a machine being released). */
  draining: Schema.Boolean,
  /**
   * Free bytes on the volume the worker's runs land on, as it last reported. Null when it reported no reading: an older
   * worker, a platform it cannot measure, or a probe that did not answer. Such a worker is admitted, not refused.
   */
  freeDiskBytes: Schema.NullOr(Schema.Number),
  /** Free memory the worker could hand out, as it last reported; null for the same reasons as `freeDiskBytes`. */
  freeMemoryBytes: Schema.NullOr(Schema.Number),
})
export type WorkerSummary = typeof WorkerSummary.Type

export const fleetWorkers = defineOperation({
  id: 'fleet.workers',
  kind: 'query',
  description:
    'Connected workers with the capabilities they advertise (cpus, slots, tools, platform, arch), how much free disk and memory each last reported, and how many workspace blobs each has cached. A null reading means the worker measured nothing; a worker under the free-disk floor (fleet.minFreeDiskMb) still appears here and takes no new work. Empty until a worker joins with a fleet.enroll token.',
  input: Schema.Struct({}),
  output: Schema.Array(WorkerSummary),
})

export const fleetEnroll = defineOperation({
  id: 'fleet.enroll',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Issues a short-lived enrollment token for this coordinator, plus the URL workers dial out to. The worker opens the connection, so no port forwarding, VPN or SSH is needed. ${enrollHint} Runs only when the person asked.`,
  input: Schema.Struct({
    ttlMs: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'How long the token stays valid. Default: the plugin option `tokenTtlMs`.' }),
    ),
    workerId: Schema.optional(
      Schema.String.annotate({
        description:
          'Bind the token to this worker id and spend it on its first join (one-time); a provisioned machine gets one. Default: reusable until it expires.',
      }),
    ),
  }),
  output: Schema.Struct({ url: Schema.String, token: Schema.String, expiresInMs: Schema.Number }),
})

/**
 * One host of the roster: what it is, whether it is connected, what it holds, and what a person decided about it.
 * `status` is the one word a list shows first: `online` (connected, idle), `busy` (holding work), `paused`, `draining`,
 * `offline` (known, not connected).
 */
export const FleetHost = Schema.Struct({
  id: Schema.String,
  /** What people call it, set with fleet.hostSet; '' reads as the id. */
  name: Schema.String,
  connected: Schema.Boolean,
  status: Schema.Literals(['online', 'busy', 'paused', 'draining', 'offline']),
  firstSeenAt: Schema.Number,
  /** The last time it was connected (now while it is); 0 for a host named before it ever joined. */
  lastSeenAt: Schema.Number,
  platform: Schema.String,
  arch: Schema.String,
  cpus: Schema.Number,
  slots: Schema.Number,
  /** Requests and streams it holds now; 0 when offline. */
  outstanding: Schema.Number,
  /** The threads whose work it holds now, once each. */
  threads: Schema.Array(Schema.String),
  freeDiskBytes: Schema.NullOr(Schema.Number),
  freeMemoryBytes: Schema.NullOr(Schema.Number),
  weight: HostWeight,
  paused: Schema.Boolean,
  /** When a pause ends on its own; null while it holds until resumed, or when not paused. */
  pausedUntil: Schema.NullOr(Schema.Number),
  /** When it may run fleet work; null is any time. */
  hours: Schema.NullOr(
    Schema.Struct({
      allowed: AllowedHours,
      /** The hours as a list shows them: `Allowed 00:00–08:00`, with its days when they are not every day. */
      words: Schema.String,
      /** Whether they are open now; closed, it takes no new work. */
      open: Schema.Boolean,
      /** When the open hours started; null while closed. */
      since: Schema.NullOr(Schema.Number),
      /** When they end, or while closed when they start next; null for hours that never end. */
      changesAt: Schema.NullOr(Schema.Number),
    }),
  ),
  note: Schema.String,
  /** False when a person marked it "Not for threads": the Runs on menu offers it no thread and nothing starts NOTREcode on it. */
  takesThreads: Schema.Boolean,
  /** Why no worker is connected from it, with the next step and its command; null while one is. */
  absence: Schema.NullOr(HostAbsence),
  /** The landing gates it runs now (the landing queue's running rows that name it as lander), worker or not. */
  landing: Schema.Array(Schema.Struct({ lane: Schema.Int, bookmark: Schema.String })),
  /** The last work it got over ssh (a test run, a landing gate), which needs no worker; null when none is known. */
  usedOverSsh: Schema.NullOr(SshUse),
  /** The last CPU, memory, load and disk it answered and when, kept while it is away; absent when it never answered. */
  lastReading: Schema.optionalKey(Schema.Struct({ at: Schema.Number, status: HostStatusReading })),
})
export type FleetHost = typeof FleetHost.Type

export const fleetHosts = defineOperation({
  id: 'fleet.machines',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Every machine this coordinator knows: the connected workers and every machine that joined before or was named by fleet.hostSet, with its status (online, busy, paused, draining, offline), last seen time, cpus, slots, free disk and memory, the threads whose work it holds, its placement weight, pause, allowed hours and note.',
  input: Schema.Struct({}),
  output: Schema.Struct({ hosts: Schema.Array(FleetHost) }),
})

/**
 * What a click on a machine under "Runs on" is doing there, as `fleet.hostConnect` really does it, in this order: it
 * reaches the machine to see what answers on it, starts NOTREcode there (or finds the one that runs), then pairs it. A
 * step that does not happen is never reported. The machine's own wait for its server to answer is inside the start it is
 * asked for, so it is not a step here.
 */
export const HostStartStep = Schema.Literals(['reaching', 'starting', 'pairing'])
export type HostStartStep = typeof HostStartStep.Type

/** Each step's words, present tense, for the line under a new thread's bar. */
export const hostStartStepWords = {
  reaching: 'Reaching the machine…',
  starting: 'Starting NOTREcode…',
  pairing: 'Pairing…',
} satisfies Record<HostStartStep, string>

/** What of a host `fleet.watch` says: what a list of machines draws, and nothing the landing queue has to be asked for. */
export const WatchedHost = Schema.Struct({
  ...Struct.pick(FleetHost.fields, ['id', 'name', 'connected', 'status', 'paused', 'hours', 'note', 'takesThreads']),
  /** When it was last connected; null while it is, and for a host that never joined. */
  offlineSince: Schema.NullOr(Schema.Number),
  /** The step a person's click on it is on there, `null` when nothing is being started or paired on it. */
  connecting: Schema.NullOr(HostStartStep),
})
export type WatchedHost = typeof WatchedHost.Type

export const fleetWatch = defineOperation({
  id: 'fleet.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'Every machine with its name, connection, status, pause, allowed hours, note, whether it takes threads and since when it is offline: now, then again each time one of them moved (a machine joined, left, was paused, resumed, renamed, marked or removed, its hours began or ended, it turned busy or idle). fleet.machines has the rest: capacity, landing gates.',
  input: Schema.Struct({}),
  output: Schema.Struct({ hosts: Schema.Array(WatchedHost) }),
})

/** One tool as a machine answered: `unreadable` is there but printed no version, or could not be asked, which is never reported as missing. */
export const ToolReading = Schema.Struct({
  tool: Schema.String,
  state: Schema.Literals(['installed', 'missing', 'unreadable']),
  /** What it printed; null when it is missing, unreadable, or a tool whose version nothing compares. */
  version: Schema.NullOr(Schema.String),
})
export type ToolReading = typeof ToolReading.Type

/** How one tool that is behind is raised on its machine, as that machine worked it out from the way the tool got there. */
export const HostToolStep = Schema.Struct({
  tool: Schema.String,
  /** The line to run or to copy; null when nobody can say one. */
  command: Schema.NullOr(Schema.String),
  /** `notrecode` runs it when a person approved it; `person` is everything that needs a password, a choice or a configuration. */
  by: Schema.Literals(['notrecode', 'person']),
  /** The package manager that owns the copy which answers; null when none is known. */
  manager: Schema.NullOr(Schema.String),
  /** The version the step brings; null when only running it tells. */
  to: Schema.NullOr(Schema.String),
  /** The line that puts the version before it back; null when that manager keeps no older one. */
  undo: Schema.NullOr(Schema.String),
  /** The free disk the step needs. */
  needsBytes: Schema.Number,
  /** Why it is the person's, in one sentence that leads to the command; empty when NOTREcode can run it. */
  note: Schema.String,
})
export type HostToolStep = typeof HostToolStep.Type

/** What a machine says about its tools: `busy` when a test run, a landing gate or an update has it, and then nothing was started there. */
export const HostToolsAnswer = Schema.Struct({
  busy: Schema.NullOr(Schema.Literals(['tests', 'landing', 'update'])),
  tools: Schema.Array(ToolReading),
  /** One for each tool that is behind or missing and has a step. */
  steps: Schema.Array(HostToolStep),
})
export type HostToolsAnswer = typeof HostToolsAnswer.Type

/** One tool to raise: `command` is the approved line, `here` what the asking machine has. */
export const ToolUpdateAsk = Schema.Struct({
  tool: Schema.String,
  command: Schema.String,
  here: Schema.Array(Schema.Struct({ tool: Schema.String, version: Schema.String })),
})
export type ToolUpdateAsk = typeof ToolUpdateAsk.Type

/** What a machine says after it was asked to raise one tool. */
export const ToolUpdateAnswer = Schema.Struct({
  /** False when it started nothing, because it was busy or its step was no longer the approved one. */
  ran: Schema.Boolean,
  /** What went wrong, with the last lines the package manager printed; null when every command ended well. */
  problem: Schema.NullOr(Schema.String),
  /** The tool as it answers now, read again afterwards; null when nothing ran. */
  reading: Schema.NullOr(ToolReading),
})
export type ToolUpdateAnswer = typeof ToolUpdateAnswer.Type

/** What a `ReadHost` asks a worker for: the machine's readings, the light one that lists no process, its processes cut the way `machine.processes` cuts them, or its tools. */
export const HostAsk = Schema.Union([
  Schema.TaggedStruct('Metrics', {}),
  Schema.TaggedStruct('Status', {}),
  Schema.TaggedStruct('Processes', { input: Schema.Struct(Struct.pick(HostProcessesInput.fields, ['scope', 'sort', 'query', 'limit'])) }),
  /** `here` is what the asking machine has, so a step raises a tool to at least that. */
  Schema.TaggedStruct('Tools', { here: Schema.Array(Schema.Struct({ tool: Schema.String, version: Schema.String })) }),
])
export type HostAsk = typeof HostAsk.Type

export const HostAnswer = Schema.Union([
  Schema.TaggedStruct('Metrics', { metrics: HostMetrics }),
  Schema.TaggedStruct('Status', { status: HostStatusReading }),
  Schema.TaggedStruct('Processes', { processes: HostProcesses }),
  Schema.TaggedStruct('Tools', HostToolsAnswer.fields),
])
export type HostAnswer = typeof HostAnswer.Type

export const fleetReadHost = defineOperation({
  id: 'fleet.readHost',
  kind: 'query',
  description:
    'Internal seam: one connected worker read for the Machine and Fleet panels, as the host-monitor plugin samples it (the machine, its light status reading, its processes cut like machine.processes, or its tools). Takes no slot. Read-only.',
  input: Schema.Struct({ worker: Schema.String, ask: HostAsk }),
  output: HostAnswer,
  error: FleetFailure,
})

/** One tool of a fleet machine, judged against the oldest release that works and against this machine's own. */
export const HostTool = Schema.Struct({
  tool: Schema.String,
  /**
   * `not-needed` is absent and optional; `older-than-here` works by itself but is behind this machine; `newer-than-here`
   * is said only of a tool that must be the same on both; `low` is too little free disk; `unknown` was not readable.
   */
  finding: Schema.Literals(['ok', 'missing', 'not-needed', 'below-minimum', 'older-than-here', 'newer-than-here', 'low', 'unknown']),
  /** Whether the finding keeps work from running there, is only worth knowing, or neither. */
  severity: Schema.Literals(['none', 'warning', 'blocking']),
  version: Schema.NullOr(Schema.String),
  /** The oldest that works; null when any release does. */
  minimum: Schema.NullOr(Schema.String),
  /** What this machine has; null when it could not be read or is not compared. */
  here: Schema.NullOr(Schema.String),
  required: Schema.Boolean,
  /** What it is needed for. */
  why: Schema.String,
  /** What is wrong, in one sentence; empty when nothing is. */
  sentence: Schema.String,
  /** The one next step for a problem, naming the machine it is done on; null without one. */
  next: Schema.NullOr(Schema.String),
  /** The command of that step, when it has one. */
  command: Schema.NullOr(Schema.String),
  /** Whether NOTREcode can run it when a person asks (fleet.toolsUpdate). */
  updates: Schema.Boolean,
})
export type HostTool = typeof HostTool.Type

/** Why a machine's tools were not read when they were due, with what helps when something does. */
const HostToolsWaiting = Schema.Struct({
  cause: Schema.Literals(['offline', 'tests', 'landing', 'update', 'fleet-work', 'hours', 'paused', 'outdated', 'failed']),
  sentence: Schema.String,
  next: Schema.NullOr(Schema.String),
  command: Schema.NullOr(Schema.String),
})
export type HostToolsWaiting = typeof HostToolsWaiting.Type

/** One tool of an update, as far as it got. */
export const ToolUpdateStep = Schema.Struct({
  tool: Schema.String,
  /** The version that answered when it was approved. */
  from: Schema.NullOr(Schema.String),
  to: Schema.NullOr(Schema.String),
  command: Schema.String,
  /** The line that puts `from` back; null when nothing does. */
  undo: Schema.NullOr(Schema.String),
  /** `unknown` is a step whose machine went away while it ran: it is read again, and never called failed before that. */
  state: Schema.Literals(['waiting', 'running', 'done', 'failed', 'unknown', 'not-run']),
  /** The version read again afterwards; null before that. */
  found: Schema.NullOr(Schema.String),
  /** What went wrong, with the last lines the package manager printed. */
  problem: Schema.NullOr(Schema.String),
})
export type ToolUpdateStep = typeof ToolUpdateStep.Type

/** An approved update of one machine: waiting for its turn, running, or ended and not dismissed yet. */
export const HostToolsUpdate = Schema.Struct({
  host: Schema.String,
  /** The same for every machine one press of "every machine" took in; null for one machine by itself. */
  group: Schema.NullOr(Schema.String),
  askedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
  /** `skipped` is a machine that was busy when its turn came, in an update of every machine. */
  state: Schema.Literals(['waiting', 'running', 'done', 'failed', 'stopped', 'skipped']),
  /** Why it waits, was skipped, or stopped before its first step; null otherwise. */
  sentence: Schema.NullOr(Schema.String),
  /** A person asked it to stop: the step that runs ends first. */
  stopping: Schema.Boolean,
  steps: Schema.Array(ToolUpdateStep),
})
export type HostToolsUpdate = typeof HostToolsUpdate.Type

export const HostToolsReport = Schema.Struct({
  host: Schema.String,
  name: Schema.String,
  /** When these tools were read; null when they never were, and then `tools` is empty. */
  checkedAt: Schema.NullOr(Schema.Number),
  /** A check of it runs now. */
  checking: Schema.Boolean,
  waiting: Schema.NullOr(HostToolsWaiting),
  tools: Schema.Array(HostTool),
  /** Its last approved update; absent when it has none, or a person dismissed the result. */
  update: Schema.optionalKey(HostToolsUpdate),
})
export type HostToolsReport = typeof HostToolsReport.Type

export const fleetHostTools = defineOperation({
  id: 'fleet.hostTools',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The tools each fleet machine needs to run work sent from here (node, pnpm, git, jj, flock, perl, the browser the browser tests use, free disk; bun when a test asks for it): installed or not, the version, the oldest that works, whether it is older than this machine's, and one next step per problem. Answers the last known reading with its age; `check` reads again. A machine is never asked while a landing or a test run uses it. Also says how far an update started with fleet.toolsUpdate is. Installs and updates nothing. Reads only.",
  input: Schema.Struct({
    host: Schema.optionalKey(Schema.String).annotate({ description: 'One machine by its id, as fleet.machines lists it; every machine when absent.' }),
    check: Schema.optionalKey(Schema.Literals(['stale', 'now'])).annotate({
      description:
        '`now` reads the tools again and waits for the answer; `stale` answers at once and starts a reading when the last one is over ten minutes old. Absent answers what is known.',
    }),
  }),
  output: Schema.Struct({
    hosts: Schema.Array(HostToolsReport),
    /** The machine this server runs on, which the others are held against; absent when one host was asked for, or it cannot read itself. */
    here: Schema.optionalKey(HostToolsReport),
  }),
  error: FleetFailure,
})

/** What an update would do to one tool: NOTREcode runs it, or the person does, with the line to copy. */
const ToolPlanStep = Schema.Struct({
  ...HostToolStep.fields,
  /** The version that answers now; null when it is missing. */
  from: Schema.NullOr(Schema.String),
  /** Which rule decides the version, in words. */
  rule: Schema.String,
})
export type ToolPlanStep = typeof ToolPlanStep.Type

export const HostToolsPlan = Schema.Struct({
  host: Schema.String,
  name: Schema.String,
  /** When its tools were read; null when they never were. */
  checkedAt: Schema.NullOr(Schema.Number),
  steps: Schema.Array(ToolPlanStep),
  /** What keeps the update from starting there at all, with what helps: too little free disk, offline, never read. Null when nothing does. */
  blocked: Schema.NullOr(Schema.String),
  /** Why its turn is not now: a landing, a test run, fleet work, closed hours. Null when it is free. */
  busy: Schema.NullOr(Schema.String),
})
export type HostToolsPlan = typeof HostToolsPlan.Type

const ToolsUpdateOutput = Schema.Struct({
  /** Names exactly these steps: `approve` takes it, and a plan that changed since is refused with the new one. */
  planId: Schema.String,
  /** True once the approved plan was accepted; the update goes on by itself, and fleet.hostTools says how far it is. */
  started: Schema.Boolean,
  machines: Schema.Array(HostToolsPlan),
  summary: Schema.String,
})
export type ToolsUpdateOutput = typeof ToolsUpdateOutput.Type

const approveField = Schema.optionalKey(
  Schema.String.annotate({
    description: 'The planId a call without it answered. Starts exactly those steps; when the plan changed since, nothing starts and the new plan comes back.',
  }),
)

export const fleetToolsUpdate = defineOperation({
  id: 'fleet.toolsUpdate',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Updates the tools of one fleet machine that are behind, each with the package manager that installed it there, up to what NOTREcode needs and never past a pin. Without `approve` it changes nothing and answers the plan: tool, from, to, command, whether it can be reverted, and the steps a person has to do (Nix, sudo, an unknown origin). With `approve` it waits until no landing, test run or fleet work uses the machine, takes no new work there meanwhile, runs one tool at a time, stops at the first failure and reads each tool again. Never uses sudo and installs nothing that is missing. Runs only when the person asked.',
  input: Schema.Struct({
    host: Schema.String.annotate({ description: 'The machine by its id, as fleet.machines lists it.' }),
    approve: approveField,
  }),
  output: ToolsUpdateOutput,
  error: FleetFailure,
})

export const fleetToolsUpdateAll = defineOperation({
  id: 'fleet.toolsUpdateAll',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Updates the tools of every fleet machine, one machine after the other, as fleet.toolsUpdate does for one. Without `approve` it changes nothing and answers the plan for each machine. A machine that a landing, a test run or fleet work uses when its turn comes is skipped and says so; a failure ends that machine only. Runs only when the person asked.',
  input: Schema.Struct({ approve: approveField }),
  output: ToolsUpdateOutput,
  error: FleetFailure,
})

export const fleetToolsUpdateStop = defineOperation({
  id: 'fleet.toolsUpdateStop',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Stops an update of tools: one that waits is stopped, one that runs stops after the tool it is on, and the result of one that ended is dismissed. Reverts nothing. Runs only when the person asked.',
  input: Schema.Struct({
    host: Schema.optionalKey(Schema.String).annotate({ description: 'One machine by its id; every machine with an update when absent.' }),
  }),
  output: Schema.Struct({ summary: Schema.String }),
  error: FleetFailure,
})

export const fleetTunnel = defineOperation({
  id: 'fleet.tunnel',
  kind: 'mutation',
  description:
    "Internal seam: a loopback port on this machine that reaches `127.0.0.1:<port>` on a connected worker, carried over the worker's own outbound fleet connection (the worker listens on nothing public). Idempotent per worker and port; the listener lives as long as the fleet plugin. Runs only when a portal opens on a placed process.",
  input: Schema.Struct({ worker: Schema.String, port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })) }),
  output: Schema.Struct({ worker: Schema.String, port: Schema.Int, localPort: Schema.Int }),
  error: FleetFailure,
})

/** A machine that could join: a plugin found it (a tailnet device, a configured ssh host) and the fleet does not know it. */
const FleetCandidate = Schema.Struct({
  /** The name it would join as (`--id`): the machine's own short name. */
  name: Schema.String,
  /** Where it is reached: a MagicDNS name or an address. */
  address: Schema.String,
  /** What the machine reports: `macOS`, `linux`, `windows`; `''` when unknown. */
  os: Schema.String,
  online: Schema.Boolean,
  /** The plugin that found it, e.g. `tailscale`. */
  source: Schema.String,
})

export const fleetCandidates = defineOperation({
  id: 'fleet.candidates',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Machines that could join this fleet, as plugins find them (the tailscale plugin adds the machines of this tailnet), with the machines the fleet already knows left out, plus one note per source that could not answer and how to fix it. Empty when no plugin contributes. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    candidates: Schema.Array(FleetCandidate),
    notes: Schema.Array(Schema.Struct({ source: Schema.String, message: Schema.String })),
    /**
     * This machine on the network a plugin found (the tailscale plugin: its name and 100.x address), when one is known:
     * the address the coordinator can listen on so the candidates reach it. Absent without such a plugin.
     */
    self: Schema.optionalKey(Schema.Struct({ name: Schema.String, address: Schema.String })),
  }),
})

export const fleetHostSet = defineOperation({
  id: 'fleet.hostSet',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Changes one machine of the fleet: the name people read (the id it joins as stays), its placement weight, a note people and agents read before using it, a pause that keeps new work off it (work it holds finishes) for some minutes or until resumed, whether threads may run on it, or the daily hours it may run work: outside them it takes none, and work that could still run when they end is not started there. Naming a machine that never joined adds it to the roster. Runs only when the person asked.',
  input: Schema.Struct({
    host: Schema.String.annotate({ description: 'The worker id, as fleet.machines lists it.' }),
    name: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(80)).annotate({
        description: 'What people call the machine, for example `WSL Windows box`. Empty shows its id again.',
      }),
    ),
    weight: Schema.optionalKey(HostWeight),
    note: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(500)).annotate({
        description: 'Free text shown with the machine, for example `Windows; at most one suite`. Empty clears it.',
      }),
    ),
    pauseMinutes: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 * 24 * 60 })).annotate({
        description: 'Pause new work on this machine for this many minutes (at most 7 days); 0 pauses it until resumed.',
      }),
    ),
    resume: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Lift a pause now, so the machine takes new work again.' })),
    hours: Schema.optionalKey(
      Schema.NullOr(AllowedHours).annotate({
        description:
          'The only hours the machine may run work, in its own time zone, for example `{"from":"00:00","to":"08:00","timeZone":"Europe/Paris"}` (every day unless `days` names some). Null lets it work at any time again.',
      }),
    ),
    takesThreads: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'False marks the machine "Not for threads": it still takes fleet work such as test runs, but nobody can pick it for a new thread and NOTREcode is not started on it. True lifts that.',
      }),
    ),
  }),
  output: FleetHost,
})

export const fleetHostConnect = defineOperation({
  id: 'fleet.hostConnect',
  kind: 'mutation',
  personOnly: 'choose that machine under “Runs on” in a new thread',
  exposure: ['admin'],
  description:
    "Makes a connected machine ready for threads, when a person chooses it under Runs on: starts NOTREcode there over the machine's own fleet connection (or finds the one that runs), pairs it with a one-time code nobody sees, and answers the paired server's name. Ending the call before it answers stops what it started and leaves no pairing. A machine marked not for threads or paused is refused. Allowed hours keep agents off a machine, not the person who chooses it: started outside them, it runs until they end next. Runs only when the person asked.",
  input: Schema.Struct({ host: Schema.String.annotate({ description: 'The worker id, as fleet.machines lists it.' }) }),
  output: Schema.Struct({
    /** The paired server's name, as `web.servers` lists it. */
    server: Schema.String,
    /** Whether this call started NOTREcode there, rather than found it running. */
    started: Schema.Boolean,
  }),
  error: FleetFailure,
})

export const fleetHostForget = defineOperation({
  id: 'fleet.hostForget',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Removes one machine that is not connected: its name, weight, pause and note leave the roster and the join tokens bound to its id are revoked, so the machine comes back only with a fresh `notre fleet enroll` token. Without `confirm: true` it changes nothing and answers what it would remove. A connected machine is refused: drain it first. Runs only when the person asked.',
  input: Schema.Struct({
    host: Schema.String.annotate({ description: 'The worker id, as fleet.machines lists it.' }),
    confirm: Schema.optionalKey(Schema.Literal(true).annotate({ description: 'True removes it; absent previews what it would remove.' })),
  }),
  output: Schema.Struct({
    host: FleetHost,
    /** False for a preview: nothing changed. */
    forgotten: Schema.Boolean,
    /** Unexpired join tokens bound to the id: revoked once confirmed. */
    tokens: Schema.Int,
    summary: Schema.String,
  }),
  error: FleetFailure,
})

export const TestsInput = Schema.Struct({
  workspace: Schema.optional(Schema.String.annotate({ description: "Workspace root to snapshot and run in. Default: the calling thread's `workspace.root`." })),
  files: Schema.Array(TestFile),
  /** Concurrent test processes this machine may run when the run stays local. */
  localSlots: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  placement: Schema.optional(Schema.Literals(['auto', 'local', 'remote'])),
  arch: Schema.optional(
    ArchName.annotate({
      description:
        'Run only on a worker that attests this architecture (`arm64`, `x64`). A requirement, like the labels of fleet.run: it never runs here and never falls back to another architecture.',
    }),
  ),
  preferRepository: Schema.optional(
    RepositoryKey.annotate({
      description:
        'Prefer a worker advertising this checkout (`fleet.workers` lists the keys a worker holds). A hint, not a requirement: among equally cheap choices a worker holding it goes first.',
    }),
  ),
})
export type TestsInput = typeof TestsInput.Type

export const testsPlan = defineOperation({
  id: 'tests.plan',
  kind: 'query',
  description:
    'Estimates local versus worker-sharded execution of a test list and explains which wins: local estimate, remote floor, transfer bytes and per-shard assignment. Hashes the workspace only when the full estimate is needed.',
  input: TestsInput,
  output: Placement,
  error: PlacementFailed,
})

const SyncStats = Schema.Struct({ workerId: Schema.String, blobs: Schema.Number, bytes: Schema.Number })

export const TestsRunOutput = Schema.Struct({
  placement: Placement,
  results: Schema.Array(TestResult),
  wallMs: Schema.Number,
  synced: Schema.Array(SyncStats),
  /** Shards whose worker was lost mid-run and that another worker (or this process) ran again. */
  rescheduledShards: Schema.Number,
  /** Files that ran here because every worker holding them was lost. */
  ranLocallyAfterLoss: Schema.Number,
})
export type TestsRunOutput = typeof TestsRunOutput.Type

export const testsRun = defineOperation({
  id: 'tests.run',
  kind: 'mutation',
  asksAs: 'runs test files, here or on other machines',
  exposure: ['admin'],
  description:
    "Runs each test file as its own process, locally or sharded across workers, whichever tests.plan estimates is faster. A lost worker's lease expires and its shard is rescheduled; leftovers run here. Runs only when the person asked.",
  input: TestsInput,
  output: TestsRunOutput,
  error: PlacementFailed,
})

export const FleetRunInput = Schema.Struct({
  command: Schema.String.annotate({ description: 'Shell command, run through the shell of the target (/bin/sh, or cmd.exe on Windows).' }),
  cwd: Schema.optional(Schema.String.annotate({ description: 'Working folder inside the workspace snapshot; `.` by default.' })),
  workerId: Schema.optional(Schema.String.annotate({ description: 'Run on this worker. Unknown or disconnected ids fail instead of falling back.' })),
  labels: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description:
        'Run only on a worker advertising every label (`gpu`, `region=eu`). A requirement: never falls back here; with on-demand provisioning on (compute plugin) a matching worker is provisioned.',
    }),
  ),
  placement: Schema.optional(
    Schema.Literals(['auto', 'local', 'remote']).annotate({
      description: 'auto (default): a worker when one is eligible, here otherwise. remote: require a worker. local: run here.',
    }),
  ),
  arch: Schema.optional(
    ArchName.annotate({
      description:
        'Run only on a worker that attests this architecture (`arm64`, `x64`). A requirement: it never runs here and never falls back to another architecture.',
    }),
  ),
  preferRepository: Schema.optional(
    RepositoryKey.annotate({
      description:
        'Prefer a worker advertising this checkout key (`fleet.workers` lists the keys a worker holds). A hint, not a requirement: among equally cheap choices a worker holding it goes first.',
    }),
  ),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: 'Stop the process group after this long. Default: the plugin option `commandTimeoutMs`.',
    }),
  ),
  workspace: Schema.optional(Schema.String.annotate({ description: "Workspace root to snapshot. Default: the calling thread's `workspace.root`." })),
  fresh: Schema.optional(
    Schema.Boolean.annotate({
      description:
        'Run on the worker in a new, empty copy of the workspace, deleted afterwards. By default the worker keeps the folder ready: between runs its files are set back to the workspace, and `node_modules` stays.',
    }),
  ),
  thread: Schema.optional(
    Schema.String.annotate({
      description:
        "The thread this command works for, shown on the machine that runs it (the Fleet panel's Working on). A label only, it grants nothing; a call made inside a thread keeps that thread. The CLI fills it from $NOTRE_THREAD_ID.",
    }),
  ),
})
export type FleetRunInput = typeof FleetRunInput.Type

export const fleetAwaitWorker = defineOperation({
  id: 'fleet.awaitWorker',
  kind: 'query',
  description: 'Waits until the worker with this id has joined (it may already have) and returns it; fails with FleetFailure after timeoutMs.',
  input: Schema.Struct({ workerId: Schema.String, timeoutMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
  output: WorkerSummary,
  error: FleetFailure,
})

/** How long a drain waits for the work a worker holds when the caller names no timeout: ten minutes. */
export const defaultDrainTimeoutMs = 600_000

export const fleetDrain = defineOperation({
  id: 'fleet.drain',
  kind: 'mutation',
  description:
    'Stops placing work on a worker, waits up to timeoutMs for what it holds, then disconnects it. Answers how many requests were still outstanding. Runs only when the person asked, and needs confirm: `notre worker join` on that machine is what brings it back.',
  input: Schema.Struct({
    workerId: Schema.String,
    timeoutMs: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: `Wait this long for the work it holds, in ms. Default: ${defaultDrainTimeoutMs}.`,
      }),
    ),
    confirm: Schema.Literal(true).annotate({
      description: 'Required: draining stops new work on the worker and disconnects it once idle.',
    }),
  }),
  output: Schema.Struct({ workerId: Schema.String, outstanding: Schema.Number }),
})

export const fleetHandover = defineOperation({
  id: 'fleet.handover',
  kind: 'mutation',
  description:
    'Internal: releases the coordinator port so the successor `notre serve` binds it, stops placing work here, and closes each worker once the work it holds finishes (or after timeoutMs), with a close that makes it rejoin the successor. Runs only when a draining `notre serve` hands over.',
  input: Schema.Struct({ timeoutMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  output: Schema.Struct({ workers: Schema.Number }),
})

/**
 * The on-demand seam: `fleet.run` asks it for a worker carrying `labels` when none is connected. Fleet's own impl
 * answers `null` (nothing provisions); the compute plugin replaces it when its on-demand policy is on.
 */
export const fleetAcquire = defineOperation({
  id: 'fleet.acquire',
  kind: 'mutation',
  description:
    'Finds or provisions a worker advertising every label and the required tool when none is connected. Answers the worker id, or null with the reason. May spend money, so it is called only from fleet.run that a person requested. Runs only when the person asked.',
  input: Schema.Struct({ labels: Schema.Array(Schema.String), tool: Schema.String, reason: Schema.String }),
  output: Schema.Struct({ workerId: Schema.NullOr(Schema.String), summary: Schema.String }),
  error: FleetFailure,
})

export const fleetRun = defineOperation({
  id: 'fleet.run',
  kind: 'mutation',
  asksAs: 'runs a command on another machine',
  exposure: ['admin'],
  description:
    'Runs one shell command on a chosen or auto-picked worker: the workspace is snapshotted, only the bytes the worker lacks are sent, and the command runs inside the materialized snapshot. Falls back to this machine when no worker is eligible and placement is auto. Runs only when the person asked.',
  input: FleetRunInput,
  output: Schema.Struct({ placement: CommandPlacement, result: CommandResult }),
  error: FleetError,
})

/** One file a program left behind for its caller to keep, or null when it wrote nothing there. */
export const CollectedFile = Schema.Struct({ path: Schema.String, content: Schema.NullOr(Schema.String) })
export type CollectedFile = typeof CollectedFile.Type

/** One frame of `fleet.exec`: the program's live output, the files it changed here, then exactly one `Exited` with the worker it ran on. */
export const FleetExecEvent = Schema.Union([
  Schema.TaggedStruct('Stdout', { text: Schema.String }),
  Schema.TaggedStruct('Stderr', { text: Schema.String }),
  /**
   * The `collect` paths, read on the worker once the program ended on its own: `content` is null for a path that is
   * missing or past the size cap. Sent before `Applied`, and never part of the patch.
   */
  Schema.TaggedStruct('Collected', { files: Schema.Array(CollectedFile) }),
  /**
   * The files the program changed, applied into the workspace it was snapshotted from before this event: `changed` counts
   * the paths written or deleted, and `conflicts` names the paths left exactly as they were because the workspace changed
   * them meanwhile. `truncated` says the patch was cut at its size cap, so the apply is partial.
   */
  Schema.TaggedStruct('Applied', {
    changed: Schema.Number,
    conflicts: Schema.Array(Schema.String),
    truncated: Schema.Boolean,
  }),
  Schema.TaggedStruct('Exited', {
    /** Null when a signal killed the program (an interrupt or the timeout killing its process group). */
    exitCode: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
    timedOut: Schema.Boolean,
    ranOn: Schema.String,
  }),
])
export type FleetExecEvent = typeof FleetExecEvent.Type

export const FleetExecInput = Schema.Struct({
  workerId: Schema.String.annotate({ description: 'The connected worker to run on. Unknown or disconnected ids fail instead of falling back here.' }),
  binary: Schema.String.annotate({ description: 'The program to run, resolved by the worker (no shell).' }),
  args: Schema.Array(Schema.String).annotate({ description: 'Arguments passed verbatim; the program sees them without shell interpretation.' }),
  setup: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)).annotate({
    description:
      'A program and its arguments run once in the snapshot before binary, under the same timeout (pnpm install --frozen-lockfile --prefer-offline). Its output arrives as Stderr; a non-zero exit fails the stream and the program never starts.',
  }),
  env: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NullOr(Schema.String)).annotate({
      description: 'Environment to add or override, on top of the worker process environment; `null` removes an inherited name.',
    }),
  ),
  stdin: Schema.optionalKey(Schema.String.annotate({ description: 'Text written to the program stdin. Omit for no input at all (stdin is closed).' })),
  keepStdinOpen: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Keep stdin open after writing the provided text, for a CLI that needs to reply before EOF. The timeout and stream cancellation still close it.',
  }),
  cwd: Schema.optionalKey(Schema.String.annotate({ description: 'Working folder inside the workspace snapshot; `.` by default.' })),
  workspace: Schema.optionalKey(Schema.String.annotate({ description: "Workspace root to snapshot. Default: the calling thread's `workspace.root`." })),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description:
        'Stop the process group after this long; the stream then ends with `Exited { timedOut: true }`. Default: the plugin option `commandTimeoutMs`.',
    }),
  ),
  returnEdits: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Apply the files the program changed back into the workspace, as one `Applied` event before the exit. Default true: an edit that never comes back is the bug this fixes. False returns the transcript only.',
    }),
  ),
  collect: Schema.optionalKey(
    Schema.Array(Schema.String).check(Schema.isMaxLength(4)).annotate({
      description:
        'Relative paths read from the run folder after the program ends on its own, each up to 1 MiB, sent back as one Collected event before Applied and never part of the patch.',
    }),
  ),
  secrets: Schema.optionalKey(
    Schema.Array(Schema.Struct({ secret: EnvName, env: Schema.optionalKey(EnvName) }))
      .check(Schema.isMinLength(1), Schema.isMaxLength(20))
      .annotate({
        description:
          'Secrets this installation shares with the worker (an approved grant for `fleet:<workerId>` and `scope`), sealed to the worker and put in the program environment under `env` (default: the secret name), masked in its output. The run stops when the grant is revoked. The worker must have joined with a token bound to its id.',
      }),
  ),
  scope: Schema.optionalKey(Schema.String.annotate({ description: 'The run kind the grants name. Default `fleet`.' })),
})
export type FleetExecInput = typeof FleetExecInput.Type

export const fleetExec = defineOperation({
  id: 'fleet.exec',
  kind: 'subscription',
  description:
    'Streams one program (no shell) on a named worker inside the synced workspace snapshot, with extra environment and stdin: stdout and stderr as they are produced, then the files it changed applied back here, then the exit. Stopping the stream stops its process group. Runs only when the person asked or an agent turn runs on that worker.',
  input: FleetExecInput,
  output: FleetExecEvent,
  error: FleetError,
})

/** The fleet operations a CLI may call, in one list: what `notre ops list` shows for this plugin. */
export const operations = [
  fleetEnroll,
  fleetWorkers,
  fleetHosts,
  fleetHostSet,
  fleetHostConnect,
  fleetHostForget,
  fleetHostTools,
  fleetToolsUpdate,
  fleetToolsUpdateAll,
  fleetToolsUpdateStop,
  fleetCandidates,
  testsPlan,
  testsRun,
  fleetRun,
  fleetDrain,
] as const
