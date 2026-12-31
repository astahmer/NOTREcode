import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { type SharingFailure, secretsShareLease, secretsShareResolve } from '@notrecode/secret-sharing/contracts'
import { principalOf } from '@notrecode/kernel/delegation'
import { invoke, Kernel, KernelHandle, type KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { Host } from '@notrecode/host'
import { SshUseNotes } from '@notrecode/host/ssh-use-notes'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processState } from '@notrecode/kernel/process-state'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { type Exposure, exposeTools } from '@notrecode/runtime-contracts/exposure'
import { activity, type RunScope, runKind } from '@notrecode/runs/authoring'
import { runsGet, runsStart } from '@notrecode/runs/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { StartedKind } from '@notrecode/runtime-contracts/started-kind'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { RuntimeServerAddress } from '@notrecode/runtime-contracts/services'
import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import { Context, Duration, Effect, Exit, FileSystem, Layer, Option, Path, PubSub, Schedule, Schema, Scope, Semaphore, Stream } from 'effect'
import { Digest, type SecureRandom } from 'effect/crypto'
import type { ChildProcessSpawner } from 'effect/process'
import {
  type CommandPlacement,
  type CommandResult,
  type CostModel,
  fleetAcquire,
  fleetAwaitWorker,
  fleetDrain,
  fleetEnroll,
  fleetExec,
  fleetHandover,
  type FleetExecEvent,
  type FleetHost,
  fleetCandidates,
  fleetHostForget,
  fleetHosts,
  fleetHostConnect,
  fleetHostSet,
  fleetHostTools,
  fleetToolsUpdate,
  fleetToolsUpdateAll,
  fleetToolsUpdateStop,
  fleetWatch,
  type FleetExecInput,
  fleetReadHost,
  fleetTunnel,
  FleetFailure,
  fleetRun,
  type FleetRunInput,
  fleetWorkers,
  NoSuchWorker,
  Placement,
  PlacementFailed,
  TestResult,
  type WorkerNotBound,
  TestsInput,
  TestsRunOutput,
  testsPlan,
  testsRun,
} from './contracts.ts'
import { defaultCostModel, defaultDrainTimeoutMs } from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { hostToolsRender, toolsUpdateRender, toolsUpdateStopRender } from './tools-render.ts'
import { remoteProcesses } from './remote-processes.ts'
import { fleetChip, fleetHostsPanel } from './ui-metadata.ts'
import {
  type Admission,
  type AdmissionRefusal,
  type Coordinator,
  defaultBlobBatchBytes,
  DiskFloor,
  type LeaseExpired,
  makeCoordinator,
  streamsUnsupported,
  type WorkerInfo,
  type WorkerUnavailable,
} from './coordinator.ts'
import { type AppliedEdits, applyEdits } from './apply-edits.ts'
import { hostAbsence } from './host-absence.ts'
import { HostAway } from './host-away.ts'
import { hostConnect } from './host-connect.ts'
import { HostHours } from './allowed-hours.ts'
import { HostReadings } from './host-readings.ts'
import { type HostRecord, HostRoster } from './host-roster.ts'
import { HostToolChecks } from './host-tool-checks.ts'
import { HostToolUpdates } from './host-tool-updates.ts'
import { HostToolsRead } from './host-tools-read.ts'
import { workerRunLeftovers } from './leftovers.ts'
import { PlacementCapabilities } from './placement-capabilities.ts'
import { PlacementPlanner } from './planner.ts'
import { reachableUrl } from './reachable-url.ts'
import { SshUses } from './ssh-use.ts'
import { commandOutputLimit, runProcess, runTestFile } from './run-process.ts'
import { runSharded, type ShardStep } from './run-sharded.ts'
import { emptySnapshot, type Snapshot, SnapshotFailed, SnapshotMemo, type SnapshotOptions, takeSnapshot } from './snapshot.ts'
import { workspaceMounts, WorkspacePlacements } from './workspace-operations.ts'
import { fleetWorkerSource } from './worker-source.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

type PlatformServices = FileSystem.FileSystem | Path.Path | Digest.Digest | ChildProcessSpawner.ChildProcessSpawner

export interface FleetOptions {
  /** The longest `processes.list` waits for the machines that run placed processes, all together; the last known ones stand in after it. 250 by default. */
  readonly processListWaitMs?: number | undefined
  /** How long a machine may take over that read before its running processes count as unknown. 30,000 by default. */
  readonly processReadTimeoutMs?: number | undefined
  /** The coordinator this plugin serves. Build it in the runtime's scope with `makeCoordinator`. */
  readonly coordinator: Coordinator
  /** Overrides the calibrated cost model (`defaultCostModel`). */
  readonly costModel?: CostModel | undefined
  /** Tool a worker must advertise to receive shards and commands. Default `node`. */
  readonly requiredTool?: string | undefined
  /**
   * Default lifetime of a `fleet.enroll` token: long enough to open a terminal on the other machine and paste the command.
   * The Fleet panel asks for this default too, so the countdown it shows is the lifetime the coordinator enforces. Default
   * ten minutes.
   */
  readonly tokenTtlMs?: number | undefined
  /** Default timeout of a `fleet.run` command. Default two minutes. */
  readonly commandTimeoutMs?: number | undefined
  /**
   * How `tests.run` starts each test file: an argv template whose `{file}` is the test path relative to the snapshot
   * root, `["pnpm", "exec", "vitest", "run", "{file}"]` for a vitest workspace. The first element is the program and the
   * rest its arguments, with no shell. Unset runs `node <file>`.
   */
  readonly testCommand?: ReadonlyArray<string> | undefined
  /** Refuse a workspace snapshot above this many MB before any upload, naming its largest files. Unset carries no cap. */
  readonly maxSnapshotMb?: number | undefined
  /** Refuse one file above this many MB the same way. Unset carries no cap. */
  readonly maxFileMb?: number | undefined
  /** How often a `fleet.exec` run with secrets checks that its grant still stands, and stops if it was revoked. Default 30 seconds. */
  readonly secretLeaseCheckMs?: number | undefined
  /** How long a host may be away before the owner gets a notice (`fleet.awayNoticeMs`). Default five minutes; 0 sends none. */
  readonly awayNoticeMs?: number | undefined
  /** How often each connected machine's tools are read again (`fleet.toolCheckMinutes`). Default six hours; 0 reads them only when somebody looks. */
  readonly toolCheckMinutes?: number | undefined
  /** How often a machine an approved tool update waits for is asked whether it is free. Default five seconds; a test shortens it. */
  readonly toolUpdatePollMs?: number | undefined
  /** Run a `fleet.run` command in the workspace folder its worker keeps ready (`fleet.keepFolders`). Default true. */
  readonly keepFolders?: boolean | undefined
  /**
   * Where the fleet keeps what it has to remember across a restart, under `<stateDirectory>/fleet/`: the rejoin tokens
   * it handed out, as SHA-256 hashes (`rejoin-tokens.json`), the host list, the processes running on workers and the notes of test runs over ssh. Unset
   * keeps them in memory, so every worker needs a fresh enrollment token after a restart. The runtime passes the
   * installation's `dataDir`.
   */
  readonly stateDirectory?: string | undefined
}

export interface HostedFleetOptions extends Omit<FleetOptions, 'coordinator'> {
  /** Where the coordinator listens for workers. Default `127.0.0.1` and a free port (`fleet.enroll` reports the url). */
  readonly listen?: { readonly host?: string; readonly port?: number } | undefined
  /** A worker silent this long loses its lease and its work is rescheduled. Default 10 s. */
  readonly leaseTtlMs?: number | undefined
  /** How often a worker heartbeats. Default 1 s; keep it at least 4x under the lease. */
  readonly heartbeatMs?: number | undefined
  /** WebSocket frame cap for snapshot blobs. Default 256 MiB. */
  readonly maxPayloadBytes?: number | undefined
  /**
   * Most blob bytes one sync frame carries: a cold workspace travels in several acknowledged batches, so a heartbeat and
   * a lease check still run while it uploads. Default 8 MiB.
   */
  readonly blobBatchBytes?: number | undefined
  /**
   * A worker reporting less free disk than this takes no new work (`fleet.minFreeDiskMb`, default 8192). Converted to
   * bytes for the coordinator, so one number describes the floor on every channel.
   */
  readonly minFreeDiskMb?: number | undefined
  /**
   * Where installations of this user record which one owns a pinned fleet port (`port-claim.ts`). The installation that
   * claims a port first keeps it: a coordinator with another `stateDirectory` does not listen there. Unset skips the claim.
   */
  readonly portClaimDirectory?: string | undefined
}

/** The run kind `tests.run` becomes when the runs plugin is loaded: plan and every shard are journaled activities. */
const testsRunKind = 'tests.run'
/** The panel's words for a share of work. */
const shareWords = new Map([
  [2, 'double'],
  [4, 'four times'],
])
/** Workspaces whose file hashes stay in memory between commands. */
const rememberedWorkspaces = 8

const encodeTestsInput = Schema.encodeUnknownEffect(Schema.toCodecJson(TestsInput))
const decodeTestsRunOutput = Schema.decodeUnknownEffect(Schema.toCodecJson(TestsRunOutput))

/** Secret sharing refused, or is not loaded here: the run never starts, and the hint says which. */
const sharingFailure = <E>(effect: Effect.Effect<E, SharingFailure | InvokeError, Kernel>) =>
  effect.pipe(
    Effect.catchTags({
      SharingFailure: error => Effect.fail(new FleetFailure({ message: `secrets: ${error.message}`, hint: error.hint })),
      ResolutionError: error =>
        Effect.fail(
          new FleetFailure({
            message: `secrets: ${error.message}`,
            hint: 'Enable the secret-sharing plugin on this installation, then approve a grant for the worker.',
          }),
        ),
    }),
  )

const workerFailure = (error: LeaseExpired | WorkerUnavailable | SnapshotFailed) =>
  new FleetFailure({
    message:
      error._tag === 'LeaseExpired'
        ? `${error.workerId} stopped heartbeating; its lease expired`
        : error._tag === 'SnapshotFailed'
          ? `${error.path}: ${error.message}`
          : `${error.workerId}: ${error.message}`,
    hint:
      error._tag === 'SnapshotFailed'
        ? error.hint
        : error._tag === 'WorkerUnavailable'
          ? error.hint
          : 'Check `fleet.workers`; the worker may have left. Enroll a new one with `fleet.enroll`, or pass `placement: "local"` to run here.',
  })

const summaryOf = (worker: WorkerInfo) => {
  const summary = {
    id: worker.id,
    cpus: worker.capabilities.cpus,
    slots: worker.capabilities.slots,
    tools: worker.capabilities.tools,
    platform: worker.capabilities.platform,
    arch: worker.capabilities.arch ?? 'unknown',
    cachedBlobs: worker.cachedBlobs.size,
    labels: worker.capabilities.labels ?? [],
    outstanding: worker.outstanding,
    draining: worker.draining,
    // What the worker last reported, or null when it reported nothing: a dash in the table, never a zero it did not say.
    freeDiskBytes: worker.reading?.freeDiskBytes ?? null,
    freeMemoryBytes: worker.reading?.freeMemoryBytes ?? null,
  }
  // Only the keys, each once: a worker that never sent them says nothing, which is not the same as holding none.
  const repositories = worker.capabilities.repositories
  return repositories === undefined ? summary : { ...summary, repositories: [...new Set(repositories)] }
}

/** One roster record joined with the live session holding its id, if any. */
const hostOf = (record: HostRecord, worker: WorkerInfo | undefined, join: { readonly mayRejoin: boolean; readonly url: string }, now: number): FleetHost => {
  const pausedUntil = record.pause?.until ?? null
  const paused = record.pause !== null && (pausedUntil === null || now < pausedUntil)
  const status = (): FleetHost['status'] => {
    if (worker === undefined) return 'offline'
    if (worker.draining) return 'draining'
    if (paused) return 'paused'
    return worker.outstanding > 0 ? 'busy' : 'online'
  }
  return {
    id: record.id,
    name: record.name,
    connected: worker !== undefined,
    status: status(),
    firstSeenAt: record.firstSeenAt,
    lastSeenAt: worker === undefined ? record.lastSeenAt : now,
    platform: worker?.capabilities.platform ?? record.platform,
    arch: worker?.capabilities.arch ?? record.arch,
    cpus: worker?.capabilities.cpus ?? record.cpus,
    slots: worker?.capabilities.slots ?? record.slots,
    outstanding: worker?.outstanding ?? 0,
    threads: worker?.threads ?? [],
    freeDiskBytes: worker?.reading?.freeDiskBytes ?? null,
    freeMemoryBytes: worker?.reading?.freeMemoryBytes ?? null,
    weight: record.weight,
    paused,
    pausedUntil: paused ? pausedUntil : null,
    hours: record.hours === null ? null : { allowed: record.hours, words: HostHours.words(record.hours), ...HostHours.at(record.hours, now) },
    note: record.note,
    takesThreads: record.takesThreads,
    absence: worker === undefined ? hostAbsence({ id: record.id, lastSeenAt: record.lastSeenAt, refused: record.refused, ...join }) : null,
    landing: [],
    usedOverSsh: null,
  }
}

/** The landing queue's running rows (integration-queue's `landing.queue`), read by id so the fleet needs no dependency on it. */
const decodeLandingRows = Schema.decodeUnknownOption(
  Schema.Struct({
    entries: Schema.Array(Schema.Struct({ bookmark: Schema.String, lane: Schema.NullOr(Schema.Int), lander: Schema.NullOr(Schema.String) })),
  }),
)

/** Each lane the landing queue runs now, by the lander it names; none when no landing queue is installed or it fails. */
const landingLanes = Effect.gen(function* () {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('landing.queue')))) return []
  const rows = Option.flatMap(yield* Effect.option(kernel.invokeEncoded('landing.queue', {})), decodeLandingRows)

  return Option.match(rows, {
    onNone: () => [],
    onSome: each =>
      each.entries.flatMap(row => (row.lane === null || row.lander === null ? [] : [{ lander: row.lander, lane: row.lane, bookmark: row.bookmark }])),
  })
})

const decodeLandingGates = Schema.decodeUnknownOption(
  Schema.Struct({ rows: Schema.Array(Schema.Struct({ at: Schema.String, lander: Schema.NullOr(Schema.String) })) }),
)

/** The landing queue's latest verdicts with the lander each ran on; none when no landing queue is installed or it fails. */
const landingGates = Effect.gen(function* () {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('landing.history')))) return []
  const history = Option.flatMap(yield* Effect.option(kernel.invokeEncoded('landing.history', { limit: 50 })), decodeLandingGates)

  return Option.match(history, { onNone: () => [], onSome: each => each.rows })
})

/** A byte count as a placement refusal reads it: whole GB with one decimal, which is what a person compares to a floor. */
const gigabytes = (bytes: number) => (bytes / 1024 ** 3).toFixed(1)

/**
 * A worker that reported less free disk than the floor takes no work: the snapshot would fill its volume and the program
 * would fail somewhere inside itself. The refusal names that machine and the setting, because `fleet.enroll` would look
 * like the answer.
 */
const diskFloorRefusal = (worker: WorkerInfo, floorBytes: number) =>
  new PlacementFailed({
    message: `${worker.id} has ${gigabytes(worker.reading?.freeDiskBytes ?? 0)} GB free disk, under the ${gigabytes(floorBytes)} GB floor (fleet.minFreeDiskMb)`,
    hint: `Free space on ${worker.id} (notre leftovers list shows worker run folders), or lower fleet.minFreeDiskMb.`,
  })

/** A placement that already holds its slot, or a local run that needs none: decided before any workspace is hashed. */
type CommandDecision =
  | { readonly _tag: 'local'; readonly reason: CommandPlacement['reason']; readonly summary: string }
  | { readonly _tag: 'remote'; readonly admission: Admission; readonly reason: CommandPlacement['reason']; readonly summary: string }

const localDecision = (reason: CommandPlacement['reason'], summary: string): CommandDecision => ({ _tag: 'local', reason, summary })

const remoteDecision = (admission: Admission, reason: CommandPlacement['reason'], summary: string): CommandDecision => ({
  _tag: 'remote',
  admission,
  reason,
  summary,
})

/**
 * How an admission refusal reads on the channel that asked for a worker. A missing id stays `NoSuchWorker` (the caller
 * proved it absent); a full, draining, tool-less, label-less or disk-short worker is a placement failure, never a signal
 * that a dispatched turn may be replayed elsewhere.
 */
const admissionError = (
  refusal: AdmissionRefusal,
  input: { readonly floorBytes: number; readonly wanted: string; readonly live: ReadonlyArray<string>; readonly acquired?: string | undefined },
): NoSuchWorker | PlacementFailed => {
  const suffix = input.acquired === undefined ? '' : `; ${input.acquired}`
  if (refusal._tag === 'not-connected')
    return new NoSuchWorker({
      workerId: refusal.workerId,
      live: [...input.live],
      hint: 'List connected workers with fleet.workers, then pass a connected id or omit workerId to auto-pick one.',
    })
  if (refusal._tag === 'draining')
    return new PlacementFailed({
      message: `worker ${refusal.worker.id} is draining, so it takes no new work${suffix}`,
      hint: "Pick a worker that is not draining (`notre fleet machines` shows each one's state), wait for the drain to finish, or omit workerId to pick another.",
    })
  if (refusal._tag === 'paused' && refusal.updating)
    return new PlacementFailed({
      message: `the tools of worker ${refusal.worker.id} are being updated, so it takes no new work${suffix}`,
      hint: `Omit workerId to pick another, wait for the update (\`notre fleet tools ${refusal.worker.id}\` shows it), or end it: \`notre fleet tools-update-stop --host ${refusal.worker.id}\`.`,
    })
  if (refusal._tag === 'paused')
    return new PlacementFailed({
      message: `worker ${refusal.worker.id} is paused, so it takes no new work${suffix}`,
      hint: `Omit workerId to pick another, or resume it: \`notre fleet host-set ${refusal.worker.id} --resume\` (the Fleet panel's Resume does the same).`,
    })
  if (refusal._tag === 'hours') {
    const { id } = refusal.worker
    const left = Math.floor(refusal.leftMs / 60_000)
    const why = refusal.maxMs === undefined ? 'this work has no known end' : `this work may take ${Math.ceil(refusal.maxMs / 60_000)} min`
    return new PlacementFailed({
      message:
        refusal.leftMs === 0
          ? `worker ${id} is outside its allowed hours, so it takes no new work${suffix}`
          : `worker ${id} may run work for ${left} more min, and ${why}${suffix}`,
      hint: `Omit workerId to pick another${refusal.leftMs === 0 ? '' : ', pass a shorter timeoutMs'}, or lift its hours: \`notre fleet hours ${id} --always\` (\`notre fleet machines\` shows them).`,
    })
  }
  if (refusal._tag === 'full')
    return new PlacementFailed({
      message: `worker ${refusal.worker.id} is at its slot cap (${refusal.worker.outstanding}/${refusal.worker.capabilities.slots} in flight)${suffix}`,
      hint: 'Wait for one to finish (`notre fleet workers` shows busy), join another worker, or start this worker with more --slots.',
    })
  if (refusal._tag === 'disk') return diskFloorRefusal(refusal.worker, input.floorBytes)
  if (refusal._tag === 'arch')
    return new PlacementFailed({
      message: `worker ${refusal.worker.id} runs ${refusal.worker.capabilities.arch ?? 'an unattested architecture'}, and this call needs ${refusal.arch}${suffix}`,
      hint: `Join a ${refusal.arch} machine (\`notre worker join <url> --token <token>\` on it), or drop arch to run on any architecture.`,
    })
  if (refusal._tag === 'tool')
    return new PlacementFailed({
      message: `worker ${refusal.worker.id} does not advertise ${refusal.tool}${suffix}`,
      hint: `Start it with --tools ${refusal.tool}, or join a worker that advertises it.`,
    })
  if (refusal._tag === 'labels')
    return new PlacementFailed({
      message: `worker ${refusal.worker.id} does not advertise labels ${refusal.labels.join(', ')}${suffix}`,
      hint: 'Omit workerId to pick a worker carrying the labels, or drop the labels you do not need.',
    })
  if (refusal.reason === 'arch')
    return new PlacementFailed({
      message: `no connected worker advertising ${input.wanted} runs ${refusal.arch ?? 'the required architecture'}${suffix}`,
      hint: `Join a machine of that architecture (\`notre worker join <url> --token <token>\` on it), or drop arch to run on any architecture.`,
    })
  if (refusal.reason === 'disk') {
    const short = refusal.blocked.find(worker => worker.reading !== undefined && worker.reading.freeDiskBytes < input.floorBytes)
    if (short !== undefined) return diskFloorRefusal(short, input.floorBytes)
  }
  if (refusal.reason === 'full') {
    const full = refusal.blocked
      .filter(worker => worker.outstanding >= worker.capabilities.slots)
      .map(worker => `${worker.id} ${worker.outstanding}/${worker.capabilities.slots}`)
      .join(', ')
    return new PlacementFailed({
      message: `every worker advertising ${input.wanted} is at its slot cap (${full})${suffix}`,
      hint: 'Wait for one to finish (`notre fleet workers` shows busy), join another worker, or start this worker with more --slots.',
    })
  }
  if (refusal.reason === 'paused')
    return new PlacementFailed({
      message: `every worker advertising ${input.wanted} is paused, or its tools are being updated${suffix}`,
      hint: 'Resume one (`notre fleet machines` lists them, `notre fleet host-set <host> --resume`) or join another worker.',
    })
  if (refusal.reason === 'hours')
    return new PlacementFailed({
      message: `every worker advertising ${input.wanted} is outside its allowed hours, or they end before this work could${suffix}`,
      hint: 'Wait for its hours (`notre fleet machines` shows them), pass a shorter timeoutMs, lift them (`notre fleet hours <host> --always`), or join another worker.',
    })
  if (refusal.reason === 'draining')
    return new PlacementFailed({
      message: `every worker advertising ${input.wanted} is draining${suffix}`,
      hint: 'Wait for the drain to finish or join another worker; a draining worker takes no new work.',
    })
  return new PlacementFailed({
    message: `no connected worker advertises ${input.wanted}${suffix}`,
    hint: 'Join a worker with those labels (`notre worker join <url> --token <token> --labels …`), enable on-demand provisioning (compute.onDemand.enabled), or drop the labels.',
  })
}

/** What an ordinary generic call says when it runs here instead of waiting: the denied placement's own reason. */
const localSummary = (refusal: AdmissionRefusal, wanted: string): string => {
  if (refusal._tag === 'no-worker' && refusal.reason === 'full') {
    const full = refusal.blocked
      .filter(worker => worker.outstanding >= worker.capabilities.slots)
      .map(worker => `${worker.id} ${worker.outstanding}/${worker.capabilities.slots}`)
      .join(', ')
    if (full !== '') return `every worker advertising ${wanted} is at its slot cap (${full}); running here`
  }
  if (refusal._tag === 'no-worker' && refusal.reason === 'hours')
    return `every worker advertising ${wanted} is outside its allowed hours, or they end before this work could; running here`
  return `no connected worker advertises ${wanted}; running here`
}

/**
 * Every channel: agent tool, MCP tool, `notre` command and palette action, each with a text rendering. The await/drain/
 * acquire seams stay internal: they exist for plugins (compute) that manage worker lifetimes.
 */
const fleetExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: fleetWorkers.id,
    render: {
      _tag: 'Table',
      columns: [
        { label: 'worker', value: '{id}' },
        { label: 'slots', value: '{slots}' },
        { label: 'tools', value: '{tools|join:,}' },
        { label: 'labels', value: '{labels|join:,|default:-}' },
        { label: 'busy', value: '{outstanding}/{slots}{draining|yes: draining}' },
      ],
      empty: 'no workers connected; `notre fleet enroll` prints the join command for another machine',
    },
  },
  {
    _tag: 'Tool',
    operation: fleetEnroll.id,
    render: { _tag: 'Text', lines: ['notre worker join {url} --token {token}', { status: 'valid for {expiresInMs} ms' }] },
  },
  {
    _tag: 'Tool',
    operation: fleetRun.id,
    render: {
      _tag: 'Text',
      lines: [
        { status: '{placement.chosen} ({placement.reason}): {placement.summary}' },
        '{result.stdout|chomp}',
        { status: 'exit {result.exitCode|default:signal} on {result.ranOn} in {result.durationMs|fixed:0} ms' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: fleetHosts.id,
    cli: { path: ['fleet', 'machines'], positional: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'hosts',
          lines: ['{id}[[ ({name})]] · {status} · {platform} {arch} · {outstanding}/{slots} busy · ×{weight}[[ · {note}]]'],
          empty: 'no machines yet; `notre fleet enroll` prints the join command for another machine',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: fleetHostSet.id,
    cli: { path: ['fleet', 'host-set'], positional: ['host'] },
    render: { _tag: 'Text', lines: ['{id}[[ ({name})]] · {status} · ×{weight}{takesThreads|map:true=,false= · not for threads}[[ · {note}]]'] },
  },
  {
    _tag: 'View',
    operation: fleetHostConnect.id,
    reason: 'a person choosing a machine under Runs on is the only way to start NOTREcode on it; no agent tool or command offers it',
  },
  {
    _tag: 'Tool',
    operation: fleetHostForget.id,
    destructive: true,
    cli: { path: ['fleet', 'host-forget'], positional: ['host'] },
    render: { _tag: 'Text', lines: ['{summary}'] },
  },
  {
    _tag: 'Tool',
    operation: fleetHostTools.id,
    cli: { path: ['fleet', 'tools'], positional: ['host'] },
    render: hostToolsRender,
  },
  {
    _tag: 'Tool',
    operation: fleetToolsUpdate.id,
    cli: { path: ['fleet', 'tools-update'], positional: ['host'] },
    render: toolsUpdateRender,
  },
  {
    _tag: 'Tool',
    operation: fleetToolsUpdateAll.id,
    cli: { path: ['fleet', 'tools-update-all'], positional: [] },
    render: toolsUpdateRender,
  },
  {
    _tag: 'Tool',
    operation: fleetToolsUpdateStop.id,
    cli: { path: ['fleet', 'tools-update-stop'], positional: [] },
    render: toolsUpdateStopRender,
  },
  {
    _tag: 'Tool',
    operation: fleetCandidates.id,
    cli: { path: ['fleet', 'candidates'], positional: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'candidates',
          lines: ['{name} · {os} · {address} · {source}'],
          empty: 'no machine to suggest; enable the tailscale plugin to list this tailnet, or run `notre fleet enroll` and join one by hand',
        },
        { each: 'notes', lines: [{ status: '{source}: {message}' }] },
      ],
    },
  },
  { _tag: 'Tool', operation: testsPlan.id },
  { _tag: 'Tool', operation: testsRun.id },
  { _tag: 'Internal', operation: fleetAwaitWorker.id, reason: 'seam for plugins that start workers (compute waits for its machine to join)' },
  {
    _tag: 'Tool',
    operation: fleetDrain.id,
    destructive: true,
    render: { _tag: 'Text', lines: ['drained {workerId}: {outstanding} still running when it closed'] },
  },
  { _tag: 'Internal', operation: fleetHandover.id, reason: 'the draining `notre serve` hands its coordinator port and workers to its successor' },
  { _tag: 'Internal', operation: fleetAcquire.id, reason: 'on-demand seam fleet.run calls; compute.provision is the person-facing path' },
  {
    _tag: 'Internal',
    operation: fleetWatch.id,
    reason: 'subscription: the status bar draws the machines it pushes; fleet.machines is the exposed read',
  },
  {
    _tag: 'Internal',
    operation: fleetReadHost.id,
    reason: 'the Machine panel reads one connected worker through it; machine.metrics and machine.processes are the exposed reads',
  },
  {
    _tag: 'Internal',
    operation: fleetTunnel.id,
    reason: 'a portal on a process placed on a worker opens it; the loopback listener it answers is only useful on this machine',
  },
  {
    _tag: 'Internal',
    operation: fleetExec.id,
    reason: 'the agent-runtimes plugin streams a remote turn through it; arbitrary programs are not exposed to clients',
  },
]

/** Declared as data, so a home that disables the fleet has neither the panel nor the count and the shell knows nothing about them. */
const fleetUi = contributeUi({ plugin: 'fleet', entries: [fleetHostsPanel, fleetChip] })

/** A relative command working directory; `undefined` when it could escape the workspace. */
const normalizeCwd = (cwd: string) => {
  if (cwd.startsWith('/')) return undefined
  const parts = cwd.split('/').filter(part => part !== '' && part !== '.')
  if (parts.some(part => part === '..')) return undefined
  return parts.length === 0 ? '.' : parts.join('/')
}

/** The operations this plugin provides; a runtime exposes these ids when it hosts the coordinator. */
export const fleetOperations = [
  fleetEnroll,
  fleetWorkers,
  fleetHosts,
  fleetWatch,
  fleetReadHost,
  fleetTunnel,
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
  fleetAwaitWorker,
  fleetDrain,
  fleetHandover,
  fleetAcquire,
  fleetExec,
] as const

/** What a runtime serves to clients: the await/acquire seams stay in-process (they start and pay for workers), and `fleet.exec` is the in-process seam `agent-runtimes` streams a remote turn through. Draining disconnects a machine, so it is served — with its own confirm — to every client. */
export const fleetOperationIds: ReadonlyArray<string> = [
  fleetEnroll,
  fleetWorkers,
  fleetHosts,
  fleetWatch,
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
].map(operation => operation.id)

/** How soon a timed pause that ended on its own reaches `fleet.watch`. */
const pauseExpiryCheck = Duration.seconds(30)

/** How often the roster is read for hosts that went away or came back, at most: a shorter notice delay looks as often as it is long. */
const awayCheckMs = 30_000

/** How often the clock looks for a machine whose tools are due: one that was busy is asked at the next look. */
const toolCheckLookMs = 5 * 60_000

/**
 * Remote work: workers dial out and enroll with a short-lived token, advertise capabilities, receive content-addressed
 * workspace snapshots and run test files or commands under a lease. `tests.plan`, `tests.run` and `fleet.run` get their
 * placement through operations, so another plugin can replace the cost model or observe placement without touching the runner.
 */
export const fleetPlugin = (options: FleetOptions) =>
  definePlugin({
    id: 'fleet',
    version: '1.0.0',
    operations: fleetOperations,
    setup: Effect.gen(function* () {
      const services = yield* Effect.context<PlatformServices>()
      // No home places a workspace into a worker unless it loads the placements service; its default routes nothing.
      const placements = yield* WorkspacePlacements
      const platformPath = yield* Path.Path
      const coordinator = options.coordinator
      const model = options.costModel ?? defaultCostModel
      const requiredTool = options.requiredTool ?? 'node'
      const tokenTtlMs = options.tokenTtlMs ?? 10 * 60_000
      const commandTimeoutMs = options.commandTimeoutMs ?? 120_000
      const secretLeaseCheckMs = options.secretLeaseCheckMs ?? 30_000
      const awayNoticeMs = options.awayNoticeMs ?? 5 * 60_000
      const keepFolders = options.keepFolders ?? true
      const digest = yield* Digest.Digest
      const megabytes = 1024 * 1024
      // Transfer caps: unset means no cap, so a workspace that ships today keeps shipping.
      const snapshotCapBytes = options.maxSnapshotMb === undefined ? undefined : Math.round(options.maxSnapshotMb * megabytes)
      const fileCapBytes = options.maxFileMb === undefined ? undefined : Math.round(options.maxFileMb * megabytes)
      // Planning hashes the workspace; tests.run reuses that snapshot instead of hashing twice.
      const snapshots = new Map<string, Snapshot>()
      const remember = (snapshot: Snapshot) => {
        if (snapshots.size >= 4) snapshots.clear()
        snapshots.set(snapshot.id, snapshot)
      }
      const rootOf = (input: { readonly workspace?: string | undefined }) =>
        input.workspace === undefined ? Effect.map(invoke(workspaceRoot, {}), result => result.root) : Effect.succeed(input.workspace)
      // Each workspace's last read, most recently used last: a command sent again reads only the files that changed.
      const memos = new Map<string, SnapshotMemo>()
      const memoOf = (root: string) => {
        const memo = memos.get(root) ?? new SnapshotMemo()
        memos.delete(root)
        memos.set(root, memo)
        const [oldest] = memos.keys()
        if (memos.size > rememberedWorkspaces && oldest !== undefined) memos.delete(oldest)
        return memo
      }
      const snapshotOf = (root: string, transfer?: SnapshotOptions['transfer']) =>
        takeSnapshot(root, { transfer, maxBytes: snapshotCapBytes, maxFileBytes: fileCapBytes, memo: memoOf(root) }).pipe(
          Effect.provide(services),
          Effect.mapError(error => new PlacementFailed({ message: `${error.path}: ${error.message}`, hint: error.hint })),
          Effect.map(snapshot => {
            remember(snapshot)
            return snapshot
          }),
        )
      /** A command ships a snapshot only when it names a workspace: the coordinator's cwd may hold the installation. */
      const commandSnapshot = (input: { readonly workspace?: string | undefined }, transfer?: SnapshotOptions['transfer']) =>
        input.workspace === undefined ? Effect.succeed(emptySnapshot) : snapshotOf(input.workspace, transfer)
      /**
       * The live workers that could take test work: the required tool, a free slot, room on the disk, and the architecture
       * the call requires. A host whose allowed hours end sooner than one command may take is left out: a shard cut there
       * would only run again elsewhere. The architecture is a requirement here too, so a fleet of another architecture is an empty
       * fleet rather than a fallback.
       */
      const eligibleWorkers = (arch: string | undefined) =>
        Effect.map(coordinator.liveWorkers, live =>
          live.filter(worker => {
            const policy = coordinator.hosts.policy(worker.id, WallClock.currentTimeMillis())
            return (
              worker.capabilities.tools.includes(requiredTool) &&
              worker.capabilities.slots > 0 &&
              !policy.paused &&
              HostRoster.fits(policy, commandTimeoutMs) &&
              DiskFloor.clears(worker, coordinator.minFreeDiskBytes) &&
              PlacementCapabilities.attests(worker.capabilities, { arch })
            )
          }),
        )

      /**
       * The workers a lost shard may be rescheduled onto. A checkout preference only reorders them: the machine holding the
       * code goes first, and a fleet holding none keeps the order it had.
       */
      const replacementsFor = (input: { readonly arch?: string | undefined; readonly preferRepository?: string | undefined }) =>
        Effect.map(eligibleWorkers(input.arch), workers =>
          [...workers]
            .sort(
              (left, right) =>
                PlacementCapabilities.repositoryRank(left.capabilities, input.preferRepository) -
                PlacementCapabilities.repositoryRank(right.capabilities, input.preferRepository),
            )
            .map(worker => worker.id),
        )

      const plan = Effect.fn('fleet tests-plan')(function* (input: TestsInput) {
        const asked = input.placement ?? 'auto'
        // A hard architecture cannot be satisfied here, so a run that asks for both is refused before anything is hashed.
        if (input.arch !== undefined && asked === 'local')
          return yield* new PlacementFailed({
            message: `this run needs ${input.arch} and asked for local placement, which cannot satisfy it`,
            hint: `Drop placement local to run on a ${input.arch} worker, or drop arch to run here.`,
          })
        // With an architecture the placement is remote whatever was asked for: the requirement decides, as labels do.
        const mode = input.arch === undefined ? asked : 'remote'
        const live = yield* eligibleWorkers(input.arch)
        const workers = live.map(worker => ({
          id: worker.id,
          slots: worker.capabilities.slots,
          tools: worker.capabilities.tools,
          repositories: worker.capabilities.repositories,
        }))
        const localMs = PlacementPlanner.estimateLocalMs({ files: input.files, slots: input.localSlots, model })
        const remoteFloorMs = workers.length === 0 ? undefined : PlacementPlanner.estimateRemoteFloorMs({ files: input.files, workers, model })
        const local = { totalMs: localMs, slots: input.localSlots }
        const early = PlacementPlanner.earlyDecision({ mode, localMs, workerCount: workers.length, requiredTool, remoteFloorMs })
        if (early !== undefined) return { local, costModel: model, chosen: early.chosen, reason: early.reason, summary: early.summary, remoteFloorMs }
        if (workers.length === 0)
          return yield* new PlacementFailed({
            message:
              input.arch === undefined
                ? `caller asked for worker placement, but no connected worker advertises ${requiredTool}`
                : `no connected worker advertises ${requiredTool} and attests ${input.arch}`,
            hint:
              input.arch === undefined
                ? 'Enroll one with fleet.enroll, then run `notre worker join <url> --token <token>` on the other machine; or ask for local placement.'
                : `Join a ${input.arch} machine (\`notre worker join <url> --token <token>\` on it), or drop arch to run on any architecture.`,
          })

        const snapshot = yield* snapshotOf(yield* rootOf(input))

        /**
         * The order shards are handed out in. A checkout preference sorts machines holding it first, but only after the
         * bytes each one is missing: preferring a checkout never costs a transfer, and never counts as one.
         */
        const ordered =
          input.preferRepository === undefined
            ? workers
            : [...workers].sort(
                (left, right) =>
                  coordinator.missingBytes(left.id, snapshot) - coordinator.missingBytes(right.id, snapshot) ||
                  PlacementCapabilities.repositoryRank(left, input.preferRepository) - PlacementCapabilities.repositoryRank(right, input.preferRepository),
              )
        const remote = PlacementPlanner.estimateRemote({
          files: input.files,
          workers: ordered,
          missingBytes: workerId => coordinator.missingBytes(workerId, snapshot),
          snapshotHashMs: snapshot.hashMs,
          model,
        })
        const decision = PlacementPlanner.compare({ mode, localMs, remote })
        return {
          local,
          costModel: model,
          remote,
          remoteFloorMs,
          snapshotId: snapshot.id,
          chosen: decision.chosen,
          reason: decision.reason,
          summary: decision.summary,
        }
      })

      const runLocally = (root: string, input: TestsInput) => (paths: ReadonlyArray<string>) =>
        Effect.forEach(paths, file => runTestFile({ directory: root, path: file, ranOn: 'local', command: options.testCommand }), {
          concurrency: input.localSlots,
        }).pipe(Effect.provide(services))

      /**
       * The snapshot `execute` runs against. A plan made in another invocation, or before a restart, leaves nothing in the
       * in-memory cache, so the snapshot is taken again from the same inventory.
       *
       * A durable run is the case that matters: it resumes on another machine, minutes or days after it planned, and a
       * shard it did not finish must still test the workspace it planned. So its journaled placement has to name a
       * snapshot, and the recomputed one has to hash back to that id before anything syncs, starts or runs. A workspace
       * that moved on is a different task, refused rather than quietly tested. Blobs are still verified one at a time as
       * they materialize, which catches a file that changes between this check and the sync.
       */
      const snapshotFor = (root: string, placement: Placement, durable: boolean) =>
        Effect.gen(function* () {
          const journaled = placement.snapshotId
          const cached = journaled === undefined ? undefined : snapshots.get(journaled)
          if (cached !== undefined) return cached
          if (!durable) return yield* snapshotOf(root)
          if (journaled === undefined)
            return yield* new PlacementFailed({
              message: 'this run resumed with a remote placement that names no snapshot, so the workspace it planned cannot be checked',
              hint: 'Start a fresh run: this journal predates snapshot pinning, so resuming it would execute whatever the workspace holds now.',
            })
          const recomputed = yield* snapshotOf(root)
          if (recomputed.id === journaled) return recomputed
          return yield* new PlacementFailed({
            message: `the workspace changed since this run planned snapshot ${journaled}: it is ${recomputed.id} now`,
            hint: 'Restore the workspace to the files this run planned (the same files, unchanged), then retry it; or start a fresh run to test the workspace as it is now.',
          })
        })

      /** Runs a planned test list; `step` journals each shard when a durable run drives it. */
      const execute = Effect.fn('fleet tests-execute')(function* <E = never, R = never>(input: TestsInput, placement: Placement, step?: ShardStep<E, R>) {
        const startedAt = performance.now()
        yield* Effect.annotateCurrentSpan({ files: input.files.length, chosen: placement.chosen, reason: placement.reason })
        const root = yield* rootOf(input)
        const snapshot = placement.remote === undefined ? undefined : yield* snapshotFor(root, placement, step !== undefined)
        const runLocallyFor = runLocally(root, input)
        const outcome =
          placement.chosen === 'remote' && placement.remote !== undefined && snapshot !== undefined
            ? yield* runSharded({
                coordinator,
                snapshot,
                shards: placement.remote.shards,
                runLocally: runLocallyFor,
                replacements: replacementsFor(input),
                testCommand: options.testCommand,
                arch: input.arch,
                ...(step === undefined ? {} : { step }),
              })
            : {
                results:
                  step === undefined
                    ? yield* runLocallyFor(input.files.map(file => file.path))
                    : yield* step(0, runLocallyFor(input.files.map(file => file.path))),
                syncs: [],
                rescheduled: 0,
                ranLocallyAfterLoss: 0,
              }

        return {
          placement,
          results: [...outcome.results].sort((left, right) => left.path.localeCompare(right.path)),
          wallMs: performance.now() - startedAt,
          synced: outcome.syncs,
          rescheduledShards: outcome.rescheduled,
          ranLocallyAfterLoss: outcome.ranLocallyAfterLoss,
        }
      })

      /** The durable body: a resumed run reuses the journaled placement and every shard that already committed. */
      const durableBody = (input: TestsInput) =>
        Effect.gen(function* () {
          const placement = yield* activity('plan', invoke(testsPlan, input), { output: Placement })
          const step: ShardStep<unknown, RunScope> = (index, shard) => activity(`shard:${index}`, shard, { output: Schema.Array(TestResult) })
          return yield* execute(input, placement, step)
        })

      /** With the runs plugin, a sharded run survives a coordinator restart (runs.recover resumes it); without it, runs in memory. */
      const run = Effect.fn('fleet tests-run')(function* (input: TestsInput) {
        const kernel = yield* Kernel
        if (Option.isNone(yield* Effect.option(kernel.operation(runsStart.id)))) return yield* execute(input, yield* kernel.invoke(testsPlan, input))
        const failed = (message: string, runId?: string) =>
          new PlacementFailed({
            message,
            hint:
              runId === undefined
                ? 'Check that the runs plugin is enabled and its database writable (notre plugins list), then retry.'
                : `\`notre runs timeline ${runId}\` shows the failing step; \`notre runs retry ${runId}\` resumes it without rerunning finished shards.`,
          })
        const encoded = yield* Effect.orDie(encodeTestsInput(input))
        // A run a thread's agent started belongs to that thread, so its Working row can show the remote test run.
        const thread = (yield* CurrentInvocation).scope.thread
        const summary = yield* kernel.invoke(runsStart, { kind: testsRunKind, input: encoded, ...(thread === undefined ? {} : { threadId: thread }) }).pipe(
          StartedKind.startedBy(testsRun.id),
          Effect.mapError(error => failed(`the durable tests.run could not start: ${error.message}`)),
        )
        if (summary.state !== 'completed') return yield* failed(`run ${summary.runId} is ${summary.state}: ${summary.reason ?? 'not finished'}`, summary.runId)
        const detail = yield* kernel.invoke(runsGet, { runId: summary.runId }).pipe(Effect.mapError(error => failed(error.message, summary.runId)))
        return yield* decodeTestsRunOutput(detail.output).pipe(
          Effect.mapError(error => failed(`run ${summary.runId} returned ${error.message}`, summary.runId)),
        )
      })

      const runCommand = Effect.fn('fleet run')(function* (input: FleetRunInput) {
        const kernel = yield* Kernel
        const mode = input.placement ?? 'auto'
        const cwd = normalizeCwd(input.cwd ?? '.')
        if (cwd === undefined)
          return yield* new FleetFailure({
            message: `cwd ${String(input.cwd)} must be a relative path inside the workspace`,
            hint: 'Pass a path like `packages/app`, or omit `cwd` to run at the workspace root.',
          })
        const timeoutMs = input.timeoutMs ?? commandTimeoutMs
        const labels = input.labels ?? []
        const arch = input.arch
        const preferRepository = input.preferRepository
        const wanted = labels.length === 0 ? requiredTool : `${requiredTool} and labels ${labels.join(', ')}`
        // An architecture is a requirement, so it cannot be satisfied here: asking for local as well is a refusal, never a
        // quiet run on a machine nobody asked for.
        if (arch !== undefined && mode === 'local')
          return yield* new PlacementFailed({
            message: `this command needs ${arch} and asked for local placement, which cannot satisfy it`,
            hint: `Drop placement local to run on a ${arch} worker, or drop arch to run here.`,
          })
        // Placement and the slot it needs are decided together, synchronously on the coordinator before this call hashes
        // any workspace: two calls cannot both take the last free slot while neither has dispatched a frame yet.
        // A call made inside a thread keeps that thread; a CLI call carries none, so the thread it names is the label.
        const thread = (yield* CurrentInvocation).scope.thread ?? input.thread
        const decided: CommandDecision = yield* Effect.gen(function* () {
          if (mode === 'local') return localDecision('forced', 'caller asked for local placement')
          if (input.workerId !== undefined) {
            const admitted = yield* Effect.result(
              coordinator.admit({ workerId: input.workerId, tool: requiredTool, labels, arch, preferRepository, thread, maxMs: timeoutMs }),
            )
            if (admitted._tag === 'Success') return remoteDecision(admitted.success, 'chosen-worker', `caller asked for worker ${input.workerId}`)
            const live = yield* coordinator.liveWorkers
            return yield* admissionError(admitted.failure, {
              floorBytes: coordinator.minFreeDiskBytes,
              wanted,
              live: live.map(worker => worker.id),
            })
          }
          const admitted = yield* Effect.result(coordinator.admit({ tool: requiredTool, labels, arch, preferRepository, thread, maxMs: timeoutMs }))
          if (admitted._tag === 'Success') {
            const live = yield* coordinator.liveWorkers
            return remoteDecision(
              admitted.success,
              'auto-picked-worker',
              `picked ${admitted.success.workerId} of ${live.length} connected workers (fewest requests in flight first)`,
            )
          }
          // Labels and remote placement never fall back: ask the on-demand seam once, then fail with its reason.
          if (mode === 'remote' || labels.length > 0 || arch !== undefined) {
            const acquired = yield* kernel.invoke(fleetAcquire, { labels, tool: requiredTool, reason: input.command })
            if (acquired.workerId !== null) {
              const provisioned = yield* Effect.result(
                coordinator.admit({ workerId: acquired.workerId, tool: requiredTool, labels, arch, preferRepository, thread, maxMs: timeoutMs }),
              )
              if (provisioned._tag === 'Success')
                return remoteDecision(provisioned.success, 'provisioned-worker', `no connected worker advertised ${wanted}; ${acquired.summary}`)
              return yield* admissionError(provisioned.failure, {
                floorBytes: coordinator.minFreeDiskBytes,
                wanted,
                live: [],
                acquired: acquired.summary,
              })
            }
            return yield* admissionError(admitted.failure, { floorBytes: coordinator.minFreeDiskBytes, wanted, live: [], acquired: acquired.summary })
          }

          return localDecision('no-eligible-workers', localSummary(admitted.failure, wanted))
        })

        if (decided._tag === 'local') {
          const placement: CommandPlacement = { chosen: 'local', reason: decided.reason, summary: decided.summary }
          const root = yield* rootOf(input)
          const outcome = yield* runProcess({
            command: input.command,
            directory: platformPath.join(root, cwd),
            shell: true,
            timeoutMs,
            outputLimit: commandOutputLimit,
          }).pipe(Effect.provide(services))
          const result: CommandResult = {
            command: input.command,
            cwd,
            status: outcome.status,
            exitCode: outcome.exitCode,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
            durationMs: outcome.durationMs,
            ranOn: 'local',
          }
          return { placement, result }
        }
        const { admission } = decided
        const workerId = admission.workerId
        const placement: CommandPlacement = { chosen: 'remote', reason: decided.reason, summary: decided.summary, workerId }
        const transfer: NonNullable<SnapshotOptions['transfer']> = new Map()
        return yield* Effect.gen(function* () {
          const snapshot = yield* commandSnapshot(input, transfer)
          const request = { workerId, command: input.command, cwd, timeoutMs, admission, arch }
          if (keepFolders && input.fresh !== true && snapshot.root !== '') {
            // The same root on this machine is the same folder there; its path itself stays here.
            const folder = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(snapshot.root)).pipe(Effect.orDie)
            const kept = yield* coordinator.runInKeptFolder({ ...request, folder, snapshot }).pipe(Effect.mapError(workerFailure))
            if (Option.isSome(kept)) return { placement, result: kept.value }
          }
          yield* coordinator.syncSnapshot(workerId, snapshot, admission).pipe(Effect.mapError(workerFailure))
          const result = yield* coordinator.runCommand({ ...request, snapshotId: snapshot.id }).pipe(Effect.mapError(workerFailure))

          return { placement, result }
        }).pipe(
          Effect.ensuring(Effect.sync(() => transfer.clear())),
          // Every terminal path gives the slot back: a settled command, a failed sync, an interrupted call. The ticket the
          // command itself used is already covered by this one, so it is never counted twice.
          Effect.ensuring(coordinator.releaseAdmission(admission.ticket)),
        )
      })

      /**
       * The run's secrets, resolved from this installation's grants as the machine `fleet:<workerId>` and sealed to the key
       * its bound session joined with: the coordinator only ever holds envelopes. Answers the lease that a revoke ends.
       */
      const sealSecrets = Effect.fn('fleet exec secrets seal')(function* (request: {
        readonly admission: Admission
        readonly secrets: NonNullable<FleetExecInput['secrets']>
        readonly scope: string
      }) {
        const unavailable = (error: WorkerUnavailable) => Effect.fail(workerFailure(error))
        const sealKey = yield* coordinator.sealKeyOf(request.admission.workerId).pipe(Effect.catchTag('WorkerUnavailable', unavailable))
        const invocation = yield* CurrentInvocation
        const asWorker = withInvocation({
          ...invocation,
          participant: { id: `fleet:${request.admission.workerId}`, kind: 'automation', onBehalfOf: invocation.participant },
        })
        const answer = yield* invoke(secretsShareResolve, {
          secrets: [...new Set(request.secrets.map(each => each.secret))],
          scope: request.scope,
          run: {
            id: `exec_${request.admission.workerId}_${request.admission.epoch}_${request.admission.ticket}`,
            owner: principalOf(invocation.participant).id,
          },
          key: sealKey,
        }).pipe(asWorker, sharingFailure)
        const envelopes = new Map(answer.sealed.map(each => [each.secret, each.envelope]))
        const sealed = request.secrets.flatMap(each => {
          const envelope = envelopes.get(each.secret)
          return envelope === undefined ? [] : [{ env: each.env ?? each.secret, envelope }]
        })
        const leaseEnded = invoke(secretsShareLease, { lease: answer.lease }).pipe(
          asWorker,
          sharingFailure,
          Effect.repeat({ schedule: Schedule.spaced(Duration.millis(secretLeaseCheckMs)), while: checked => checked.live }),
          Effect.andThen(
            Effect.fail(
              new FleetFailure({
                message: `the grant behind ${[...envelopes.keys()].join(', ')} on fleet:${request.admission.workerId} was revoked; the run stopped`,
                hint: 'Approve a new grant on the Secrets page, then run it again.',
              }),
            ),
          ),
        )

        return { sealed, leaseEnded }
      })

      /**
       * One program on a named worker, streamed: the same snapshot and cwd rules as `fleet.run`, no shell. The worker is
       * admitted before anything is snapshotted, and the ticket is held until the stream ends, fails or is interrupted,
       * so a second turn cannot borrow the slot of one still preparing.
       */
      const runExec = (
        input: FleetExecInput,
      ): Stream.Stream<FleetExecEvent, FleetFailure | NoSuchWorker | PlacementFailed | WorkerNotBound | InvokeError, Kernel> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const cwd = normalizeCwd(input.cwd ?? '.')
            if (cwd === undefined)
              return yield* new FleetFailure({
                message: `cwd ${String(input.cwd)} must be a relative path inside the workspace`,
                hint: 'Pass a path like `packages/app`, or omit `cwd` to run at the workspace root.',
              })
            const thread = (yield* CurrentInvocation).scope.thread
            const timeoutMs = input.timeoutMs ?? commandTimeoutMs
            // The setup and the program get the whole timeout each.
            const admitted = yield* Effect.result(
              coordinator.admit({ workerId: input.workerId, tool: requiredTool, thread, maxMs: timeoutMs * (input.setup === undefined ? 1 : 2) }),
            )
            if (admitted._tag === 'Failure') {
              const live = yield* coordinator.liveWorkers
              return yield* admissionError(admitted.failure, {
                floorBytes: coordinator.minFreeDiskBytes,
                wanted: requiredTool,
                live: live.map(worker => worker.id),
              })
            }
            const admission = admitted.success
            // Before the sync: an old worker would drop `Prepare`/`RunStream` silently and the stream would hang.
            const unsupported = streamsUnsupported(input.workerId, admission.capabilities)
            if (unsupported !== undefined) {
              yield* coordinator.releaseAdmission(admission.ticket)
              return yield* Effect.fail(workerFailure(unsupported))
            }
            const secrets =
              input.secrets === undefined
                ? undefined
                : yield* sealSecrets({ admission, secrets: input.secrets, scope: input.scope ?? 'fleet' }).pipe(
                    Effect.onError(() => coordinator.releaseAdmission(admission.ticket)),
                  )
            const snapshot = yield* Effect.gen(function* () {
              const current = yield* commandSnapshot(input)
              yield* coordinator.syncSnapshot(input.workerId, current, admission).pipe(Effect.mapError(workerFailure))

              return current
            }).pipe(
              // A snapshot or a sync that fails before the stream exists gives the slot back here: once the stream is
              // returned, its own finalizer owns the release.
              Effect.onExit(exit => (Exit.isSuccess(exit) ? Effect.void : coordinator.releaseAdmission(admission.ticket))),
            )

            return coordinator
              .runStream({
                workerId: input.workerId,
                snapshotId: snapshot.id,
                admission,
                binary: input.binary,
                args: input.args,
                // Absent stays absent: a worker from before `setup` would ignore it, and a null array is not a program.
                setup: input.setup,
                env: input.env ?? {},
                stdin: input.stdin ?? null,
                keepStdinOpen: input.keepStdinOpen,
                cwd,
                timeoutMs,
                // Absent stays absent: no caller but a turn that needs a report file collects anything.
                collect: input.collect,
                secrets: secrets?.sealed,
              })
              .pipe(
                Stream.mapEffect((frame): Effect.Effect<FleetExecEvent, FleetFailure> => {
                  if (frame._tag === 'Output')
                    return Effect.succeed<FleetExecEvent>(
                      frame.stream === 'stdout' ? { _tag: 'Stdout', text: frame.text } : { _tag: 'Stderr', text: frame.text },
                    )
                  if (frame._tag === 'Failed')
                    return Effect.fail(
                      new FleetFailure({
                        message: `${input.workerId}: ${frame.message}`,
                        hint: 'Fix what the program needs on the worker (its cwd, binary, arguments); `fleet.workers` shows who is connected.',
                      }),
                    )
                  if (frame._tag === 'Collected') return Effect.succeed<FleetExecEvent>({ _tag: 'Collected', files: frame.files })
                  if (frame._tag === 'Changed')
                    return Effect.map(
                      // The patch goes into the workspace it was snapshotted from, never into a caller-chosen directory:
                      // an empty snapshot has no root here, so there is nothing to apply it to.
                      input.returnEdits === false || snapshot.root === ''
                        ? Effect.succeed<AppliedEdits>({ changed: 0, conflicts: [], truncated: frame.truncated })
                        : applyEdits({ root: snapshot.root, manifest: snapshot.manifest, files: frame.files, truncated: frame.truncated }).pipe(
                            Effect.provide(services),
                          ),
                      (applied): FleetExecEvent => ({ _tag: 'Applied', ...applied }),
                    )
                  return Effect.succeed<FleetExecEvent>({
                    _tag: 'Exited',
                    exitCode: frame.exitCode,
                    signal: frame.signal,
                    timedOut: frame.timedOut,
                    ranOn: input.workerId,
                  })
                }),
                Stream.mapError((error): FleetFailure => (error._tag === 'FleetFailure' ? error : workerFailure(error))),
                // A revoked grant ends the stream, and its finalizer cancels the program on the worker.
                stream => (secrets === undefined ? stream : Stream.interruptWhen(stream, secrets.leaseEnded)),
                // The stream's finalizer owns the ticket: ended by itself, failed, or cancelled by the caller.
                Stream.ensuring(coordinator.releaseAdmission(admission.ticket)),
              )
          }),
        )

      const machine = yield* Effect.serviceOption(Host)
      /** The coordinator's address for a command another machine runs; read each time, because a laptop changes networks. */
      const joinUrl = Option.match(machine, {
        onNone: () => Effect.succeed(coordinator.url),
        onSome: found => Effect.map(found.networkAddresses, addresses => reachableUrl(coordinator.url, addresses)),
      })

      const readings = yield* HostReadings.make({
        file: options.stateDirectory === undefined ? undefined : platformPath.join(options.stateDirectory, 'fleet', 'host-readings.json'),
      })

      /** Every known host, connected first, then most recently seen: what `fleet.machines` answers. */
      const hostList = Effect.gen(function* () {
        const now = WallClock.currentTimeMillis()
        const live = yield* coordinator.liveWorkers
        const records = yield* coordinator.hosts.list
        const url = yield* joinUrl

        return records
          .map(record => {
            const host = hostOf(
              record,
              live.find(worker => worker.id === record.id),
              { mayRejoin: coordinator.boundTokens(record.id) > 0, url },
              now,
            )
            const lastReading = readings.of(record.id)
            return lastReading === undefined ? host : { ...host, lastReading }
          })
          .sort((left, right) => Number(right.connected) - Number(left.connected) || right.lastSeenAt - left.lastSeenAt || left.id.localeCompare(right.id))
      })

      const rosterWritten = yield* PubSub.unbounded<void>()
      const announced = <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.tap(write, () => PubSub.publish(rosterWritten, undefined))
      /**
       * The hosts `fleet.watch` says, at once and on each change: workers come and go and take work through the
       * coordinator's events, people edit the roster, and a timed pause ends and allowed hours open and close on their own
       * (the 30 s tick, whose first beat is the first answer). It never asks the landing queue, which a status bar would
       * pay for each time a host turned busy or idle.
       */
      const hostChanges = Stream.mergeAll(
        [Stream.fromPubSub(coordinator.events).pipe(Stream.as(undefined)), Stream.fromPubSub(rosterWritten), Stream.tick(pauseExpiryCheck)],
        {
          concurrency: 'unbounded',
        },
      ).pipe(
        // The step a click is on, read beside the hosts: a start moving to its next step is a change a row draws.
        Stream.mapEffect(() => Effect.all([hostList, coordinator.startingSteps], { concurrency: 2 })),
        Stream.map(([hosts, starting]) => ({
          hosts: hosts.map(({ id, name, connected, status, paused, hours, note, takesThreads, lastSeenAt }) => ({
            id,
            name,
            connected,
            status,
            paused,
            hours,
            note,
            takesThreads,
            // A connected host is seen at every read: only the time it left stays the same between two of them.
            offlineSince: connected || lastSeenAt === 0 ? null : lastSeenAt,
            connecting: starting.get(id) ?? null,
          })),
        })),
        Stream.changesWith((before, after) => JSON.stringify(before) === JSON.stringify(after)),
      )

      // The away notice looks on its own clock: a host leaves whether or not anyone has the Fleet page open.
      if (awayNoticeMs > 0) {
        const handle = yield* KernelHandle
        const watchedSince = WallClock.currentTimeMillis()
        const lookForAway = Effect.gen(function* () {
          const hosts = yield* hostList
          const away = new Map((yield* coordinator.hosts.list).map(record => [record.id, record.away]))
          const news = HostAway.news({ hosts, awayOf: id => away.get(id) ?? null, watchedSince, afterMs: awayNoticeMs, now: WallClock.currentTimeMillis() })
          for (const { id, told } of news.settled) {
            if (told) yield* HostAway.settle(id)
            yield* coordinator.hosts.away(id, null)
          }
          for (const host of news.gone) if (yield* HostAway.tell(host)) yield* coordinator.hosts.away(host.id, 'told')
        })
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel =>
            lookForAway.pipe(Effect.provideService(Kernel, kernel), repeatWhileCurrent(handle, Math.min(awayCheckMs, awayNoticeMs))),
          ),
        )
      }

      const setupScope = yield* Effect.scope
      const toolCheckMs = (options.toolCheckMinutes ?? 360) * 60_000
      const hereName = yield* Option.match(machine, {
        onNone: () => Effect.succeed('this machine'),
        onSome: host => Effect.map(host.hostname, name => name?.replace(/\.local$/u, '') ?? 'this machine'),
      })
      const toolChecks = yield* HostToolChecks.make({
        file: options.stateDirectory === undefined ? undefined : platformPath.join(options.stateDirectory, 'fleet', 'host-tools.json'),
        coordinator,
        here: Option.match(machine, {
          onNone: () => Effect.succeed({ busy: null, tools: [], steps: [] }),
          onSome: host =>
            Effect.flatMap(host.env, env => HostToolsRead.read({ host, places: HostToolsRead.places(env, 'own'), here: [] })).pipe(Effect.provide(services)),
        }),
        hereName,
        landingOn: Effect.map(landingLanes, lanes => new Set(lanes.map(lane => lane.lander))),
      })
      const toolUpdates = yield* HostToolUpdates.make({
        file: options.stateDirectory === undefined ? undefined : platformPath.join(options.stateDirectory, 'fleet', 'tool-updates.json'),
        coordinator,
        checks: toolChecks,
        hereName,
        pollMs: options.toolUpdatePollMs ?? 5_000,
      })
      const updatesHandle = yield* KernelHandle
      yield* Effect.forkScoped(Effect.flatMap(updatesHandle.ready, kernel => toolUpdates.drive(updatesHandle).pipe(Effect.provideService(Kernel, kernel))))
      const machineOf = (host: FleetHost) => ({ id: host.id, name: host.name === '' ? host.id : host.name })
      const knownHost = Effect.fnUntraced(function* (id: string) {
        const host = (yield* hostList).find(each => each.id === id)
        if (host !== undefined) return host
        return yield* new FleetFailure({ message: `the fleet knows no machine ${id}`, hint: '`notre fleet machines` lists the machines it knows, by id.' })
      })
      /** Each connected machine's load, and what the pages read since: written once per look, and once more when one leaves. */
      const readLoads = Effect.gen(function* () {
        yield* Effect.forEach(
          yield* coordinator.liveWorkers,
          worker =>
            worker.capabilities.readsHost === true
              ? coordinator.readHost({ workerId: worker.id, ask: { _tag: 'Status' } }).pipe(
                  Effect.timeoutOption('20 seconds'),
                  Effect.tap(answer => Effect.sync(() => Option.map(answer, each => readings.note(worker.id, each)))),
                  Effect.ignore,
                )
              : Effect.void,
          { discard: true },
        )
        yield* readings.save
      })
      if (toolCheckMs > 0) {
        const handle = yield* KernelHandle
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel =>
            Effect.all(
              [
                Stream.fromPubSub(coordinator.events).pipe(
                  Stream.filter(event => event._tag === 'WorkerJoined'),
                  Stream.runForEach(event => toolChecks.joined(event.workerId)),
                  Effect.raceFirst(handle.retired),
                ),
                Stream.fromPubSub(coordinator.events).pipe(
                  Stream.filter(event => event._tag === 'WorkerLost'),
                  Stream.runForEach(() => readings.save),
                  Effect.raceFirst(handle.retired),
                ),
                readLoads.pipe(repeatWhileCurrent(handle, toolCheckLookMs)),
                toolChecks.pass(toolCheckMs).pipe(repeatWhileCurrent(handle, Math.min(toolCheckLookMs, toolCheckMs))),
              ],
              { concurrency: 'unbounded', discard: true },
            ).pipe(Effect.provideService(Kernel, kernel)),
          ),
        )
      }

      // A process placed on a worker (processes.start { placement }) and the tunnel a portal reaches its port through.
      const placedProcesses = yield* remoteProcesses(coordinator, {
        listWaitMs: options.processListWaitMs ?? 250,
        readTimeoutMs: options.processReadTimeoutMs ?? 30_000,
      })

      const connect = hostConnect(coordinator, hostList)

      return [
        whenLoaded(exposeTools({ name: 'fleet-catalog', defaults: true, entries: catalogRows })),
        contribute(fleetEnroll).impl({
          name: 'coordinator',
          strength: 'default',
          run: input =>
            Effect.zipWith(joinUrl, coordinator.issueEnrollmentToken(input.ttlMs ?? tokenTtlMs, { workerId: input.workerId }), (url, token) => ({
              url,
              token,
              expiresInMs: input.ttlMs ?? tokenTtlMs,
            })),
        }),
        contribute(fleetWorkers).impl({
          name: 'coordinator',
          strength: 'default',
          run: () => Effect.map(coordinator.liveWorkers, workers => workers.map(summaryOf)),
        }),
        contribute(fleetHosts).impl({
          name: 'coordinator',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const hosts = yield* hostList
              const lanes = yield* landingLanes
              const gates = yield* landingGates
              const tests = options.stateDirectory === undefined ? [] : yield* SshUseNotes.notes(options.stateDirectory).pipe(Effect.provide(services))

              return {
                hosts: hosts.map(host => ({
                  ...host,
                  landing: lanes
                    .filter(lane => lane.lander === host.id || lane.lander === host.name)
                    .map(lane => ({ lane: lane.lane, bookmark: lane.bookmark })),
                  usedOverSsh: SshUses.latest({ host, tests, gates }),
                })),
              }
            }),
        }),
        contribute(fleetWatch).impl({ name: 'coordinator', strength: 'default', run: () => hostChanges }),
        contribute(fleetReadHost).impl({
          name: 'coordinator',
          run: input =>
            coordinator.readHost({ workerId: input.worker, ask: input.ask }).pipe(
              Effect.tap(answer => Effect.sync(() => readings.note(input.worker, answer))),
              Effect.mapError(
                error =>
                  new FleetFailure({
                    message: `${input.worker} did not answer: ${error._tag === 'LeaseExpired' ? `silent for ${error.silentForMs} ms` : error.message}`,
                    hint: error.hint,
                  }),
              ),
            ),
        }),
        // Secret sharing's machine picker, selected by id so the fleet never depends on it. A worker joins without its
        // installation key (plans/31), so the picker names it and asks for the key.
        contributeEach({
          select: operation => operation.id === 'secrets.machines',
          build: () => ({
            phase: 'finalize',
            name: 'fleet-hosts',
            map: (machines: ReadonlyArray<unknown>) =>
              Effect.map(hostList, hosts => [
                ...machines,
                ...hosts.map(host => ({ id: `fleet:${host.id}`, name: host.id, kind: 'worker', online: host.connected })),
              ]),
          }),
        }),
        // Plugins add the machines they find around this; the fleet answers none of its own and leaves out every machine it
        // already knows, whatever its contributors found, so a joined machine never reappears as one to add.
        contribute(fleetCandidates).impl({ name: 'coordinator', strength: 'default', run: () => Effect.succeed({ candidates: [], notes: [] }) }),
        contribute(fleetCandidates).finalize({
          name: 'known-hosts',
          map: found =>
            Effect.map(hostList, hosts => {
              const known = new Set(hosts.map(host => host.id.toLowerCase()))
              return { ...found, candidates: found.candidates.filter(candidate => !known.has(candidate.name.toLowerCase())) }
            }),
        }),
        contribute(fleetHostSet).impl({
          name: 'coordinator',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const now = WallClock.currentTimeMillis()
              const record = yield* announced(
                coordinator.hosts.set(
                  input.host,
                  {
                    name: input.name?.trim(),
                    weight: input.weight,
                    note: input.note,
                    pauseMinutes: input.pauseMinutes,
                    resume: input.resume,
                    hours: input.hours,
                    takesThreads: input.takesThreads,
                  },
                  now,
                ),
              )
              const live = yield* coordinator.liveWorkers

              return hostOf(
                record,
                live.find(worker => worker.id === input.host),
                { mayRejoin: coordinator.boundTokens(input.host) > 0, url: yield* joinUrl },
                now,
              )
            }),
        }),
        contribute(fleetHostConnect).impl({ name: 'coordinator', strength: 'default', run: connect.run }),
        connect.guard,
        contribute(fleetHostTools).impl({
          name: 'coordinator',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const hosts = input.host === undefined ? yield* hostList : [yield* knownHost(input.host)]
              if (input.check === 'now') {
                if (input.host === undefined) yield* toolChecks.checkHere
                yield* Effect.forEach(hosts, host => toolChecks.check(host.id, 'person'), { discard: true })
              }
              if (input.check === 'stale') {
                const kernel = yield* Kernel
                const stale = hosts.filter(host => toolChecks.isStale(host.id))
                yield* (input.host === undefined ? toolChecks.checkHere : Effect.void).pipe(
                  Effect.andThen(Effect.forEach(stale, host => toolChecks.check(host.id, 'look'), { discard: true })),
                  Effect.provideService(Kernel, kernel),
                  Effect.forkIn(setupScope, { startImmediately: true }),
                )
              }

              const updates = yield* toolUpdates.current
              const reports = (yield* toolChecks.report(hosts)).map(report => {
                const update = updates.get(report.host)
                return update === undefined ? report : { ...report, update }
              })
              const own = input.host === undefined ? toolChecks.reportHere() : undefined

              return own === undefined ? { hosts: reports } : { hosts: reports, here: own }
            }),
        }),
        contribute(fleetToolsUpdate).impl({
          name: 'coordinator',
          strength: 'default',
          run: input =>
            Effect.flatMap(knownHost(input.host), host => toolUpdates.request({ machines: [machineOf(host)], every: false, approve: input.approve })),
        }),
        contribute(fleetToolsUpdateAll).impl({
          name: 'coordinator',
          strength: 'default',
          run: input => Effect.flatMap(hostList, hosts => toolUpdates.request({ machines: hosts.map(machineOf), every: true, approve: input.approve })),
        }),
        contribute(fleetToolsUpdateStop).impl({
          name: 'coordinator',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              if (input.host !== undefined) yield* knownHost(input.host)

              return { summary: yield* toolUpdates.stop(input.host) }
            }),
        }),
        contribute(fleetHostForget).impl({
          name: 'coordinator',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const host = (yield* hostList).find(candidate => candidate.id === input.host)
              if (host === undefined)
                return yield* new FleetFailure({
                  message: `the fleet knows no machine ${input.host}`,
                  hint: '`notre fleet machines` lists the machines it knows, by id.',
                })
              const label = host.name === '' ? host.id : `${host.name} (${host.id})`
              if (coordinator.isLive(host.id))
                return yield* new FleetFailure({
                  message: `${label} is connected, so removing it would drop the record of a machine still serving work`,
                  hint: `Drain it first: \`notre fleet drain ${host.id} --confirm\`, then remove it.`,
                })
              const tokens = coordinator.boundTokens(host.id)
              const kept = [
                host.note === '' ? '' : `note “${host.note}”`,
                host.weight === 1 ? '' : `share of work (${shareWords.get(host.weight) ?? `×${host.weight}`})`,
                host.paused ? 'pause' : '',
                host.hours === null ? '' : `hours (${host.hours.words})`,
                host.takesThreads ? '' : 'mark “Not for threads”',
                tokens === 0 ? '' : `${tokens} join token${tokens === 1 ? '' : 's'}`,
              ].filter(Boolean)
              const last = kept.at(-1) ?? ''
              const also = kept.length < 2 ? last : `${kept.slice(0, -1).join(', ')} and ${last}`
              if (input.confirm !== true)
                return {
                  host,
                  forgotten: false,
                  tokens,
                  summary: `Remove ${label}?${also === '' ? '' : ` Its ${also} ${kept.length === 1 ? 'goes' : 'go'} too.`} It can come back only with a new token from notre fleet enroll.`,
                }
              const told = (yield* coordinator.hosts.list).some(record => record.id === host.id && record.away === 'told')
              yield* announced(coordinator.forget(host.id))
              yield* toolChecks.forget(host.id)
              yield* toolUpdates.forget(host.id)
              readings.forget(host.id)
              yield* readings.save
              if (told) yield* HostAway.settle(host.id)

              return { host, forgotten: true, tokens, summary: `Forgot ${label}` }
            }),
        }),
        contribute(fleetAwaitWorker).impl({
          name: 'coordinator',
          strength: 'default',
          run: input =>
            coordinator.awaitWorker(input.workerId).pipe(
              Effect.timeoutOrElse({
                duration: input.timeoutMs,
                orElse: () =>
                  Effect.fail(
                    new FleetFailure({
                      message: `worker ${input.workerId} did not join within ${input.timeoutMs} ms`,
                      hint: 'Read the worker log on the machine (its home folder holds worker.log for provisioned machines), check it can reach the coordinator URL, then retry.',
                    }),
                  ),
              }),
              Effect.map(summaryOf),
            ),
        }),
        contribute(fleetDrain).impl({
          name: 'coordinator',
          strength: 'default',
          run: input =>
            Effect.map(coordinator.drain(input.workerId, input.timeoutMs ?? defaultDrainTimeoutMs), outstanding => ({ workerId: input.workerId, outstanding })),
        }),
        contribute(fleetHandover).impl({
          name: 'coordinator',
          strength: 'default',
          run: input => Effect.map(coordinator.handOver(input.timeoutMs), workers => ({ workers })),
        }),
        contribute(fleetAcquire).impl({
          name: 'none',
          strength: 'default',
          run: () =>
            Effect.succeed({
              workerId: null,
              summary: 'nothing provisions workers on demand here (load the compute plugin and set compute.onDemand.enabled)',
            }),
        }),
        contribute(testsPlan).impl({ name: 'cost-model', strength: 'default', run: plan }),
        contribute(testsRun).impl({ name: 'placement', strength: 'default', run }),
        contribute(fleetRun).impl({ name: 'placement', strength: 'default', run: runCommand }),
        contribute(fleetExec).impl({ name: 'coordinator', strength: 'default', run: runExec }),
        // A placed workspace's file and shell tools run on the worker holding its staged root; unplaced calls take the
        // local implementation untouched, which is every call until a home moves one.
        ...workspaceMounts(placements),
        // A run directory a worker kept idle is a leftover only where the leftovers plugin asks for that kind.
        ...workerRunLeftovers(coordinator),
        ...placedProcesses,
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded; the run kind only with the runs plugin;
        // the worker source only when the triggers plugin registers its source operation.
        fleetUi,
        ...[
          exposeTools({ name: 'fleet', entries: fleetExposures }),
          ...fleetWorkerSource,
          ...runKind({
            kind: testsRunKind,
            description: 'A tests.run whose plan and shards are journaled, so a coordinator restart resumes it without rerunning finished shards.',
            // The operation a user calls to run tests; a paired device granted only `runs.start` must not pay for workers.
            startOperation: testsRun.id,
            input: TestsInput,
            output: TestsRunOutput,
            run: durableBody,
          }),
        ].map(whenLoaded),
      ]
    }),
  })

/** The coordinator one hosted plugin value shares across its generations, with the crypto it was built on. */
interface HostedCoordinator {
  readonly scope: Scope.Closeable
  readonly crypto: Context.Context<Digest.Digest | SecureRandom.SecureRandom>
  readonly coordinator: Coordinator
}

/** The listener a hosted plugin asks for, after defaults: two values with one shape serve one coordinator. */
interface HostedShape {
  readonly host: string
  readonly port: number
  readonly leaseTtlMs: number
  readonly heartbeatMs: number
  readonly maxPayloadBytes: number | undefined
  readonly blobBatchBytes: number
  readonly minFreeDiskBytes: number | undefined
  /** Where the rejoin tokens are kept between processes; `undefined` keeps them in memory. */
  readonly stateDirectory: string | undefined
  readonly portClaimDirectory: string | undefined
  /** `server.port`, where a browser opening the coordinator's address is sent; not part of the listener's identity. */
  readonly webPort: number | undefined
}

/** A listening coordinator and the generations of one kernel holding it. */
interface HostedEntry {
  /**
   * `KernelHandle.current` of the kernel that built it, which is one value per `makeKernel`. A reload of that kernel is a
   * new plugin value and must find this entry; a second kernel in the same process must not, or it would adopt a listener
   * whose workers belong to the first (`worker id <id> is already connected`).
   */
  readonly kernel: KernelHandleShape['current']
  readonly shape: HostedShape
  /** The port the coordinator bound, which a later plugin value may pin as `listen.port` instead of the requested one. */
  readonly boundPort: number
  readonly held: HostedCoordinator
  holders: number
}

/**
 * Module-level, because a config change is a new plugin value: `profiles.ts` builds one per reload, and a coordinator
 * belonging to the value would bind a second listener on a pinned port (EADDRINUSE) or move to a new port and leave the
 * joined workers behind. Entries are keyed by kernel and shape, so two values that want the same listener find one another.
 */
const hosted = processState({ key: '@notrecode/fleet/plugin#hosted', make: (): Array<HostedEntry> => [] })
/** Serialized, so make-before-break (the next generation's setup runs before the retired one closes) never closes an entry another generation is about to hold. */
const hostedLock = processState({ key: '@notrecode/fleet/plugin#hostedLock', make: () => Semaphore.makeUnsafe(1) })

/** The port a coordinator url names: the one its listener bound. */
const boundPortOf = (url: string) => Number(url.slice(url.lastIndexOf(':') + 1))

const hostedShape = (options: HostedFleetOptions): HostedShape => ({
  host: options.listen?.host ?? '127.0.0.1',
  port: options.listen?.port ?? 0,
  leaseTtlMs: options.leaseTtlMs ?? 10_000,
  heartbeatMs: options.heartbeatMs ?? 1_000,
  maxPayloadBytes: options.maxPayloadBytes,
  blobBatchBytes: options.blobBatchBytes ?? defaultBlobBatchBytes,
  minFreeDiskBytes: options.minFreeDiskMb === undefined ? undefined : Math.round(options.minFreeDiskMb * 1024 * 1024),
  stateDirectory: options.stateDirectory,
  portClaimDirectory: options.portClaimDirectory,
  webPort: undefined,
})

/**
 * Whether `shape` is served by `entry`: every listener setting but the port is equal, and the port asked for is the one
 * that entry requested (both `0`, or the same pinned port) or the one it bound (the port a live coordinator reports).
 */
const sharesListener = (entry: HostedEntry, shape: HostedShape) =>
  entry.shape.host === shape.host &&
  entry.shape.leaseTtlMs === shape.leaseTtlMs &&
  entry.shape.heartbeatMs === shape.heartbeatMs &&
  entry.shape.maxPayloadBytes === shape.maxPayloadBytes &&
  entry.shape.blobBatchBytes === shape.blobBatchBytes &&
  entry.shape.minFreeDiskBytes === shape.minFreeDiskBytes &&
  entry.shape.stateDirectory === shape.stateDirectory &&
  (shape.port === entry.shape.port || shape.port === entry.boundPort)

/** A coordinator of this shape in a scope of its own, so it outlives every generation holding it. */
const buildHosted = Effect.fn('hosted build')(function* (shape: HostedShape) {
  const scope = yield* Scope.make()
  return yield* Effect.gen(function* () {
    const path = yield* Path.Path
    // The coordinator's tokens and request ids come from Node's crypto; both layers live as long as the coordinator.
    const crypto = yield* Layer.buildWithScope(Layer.mergeAll(NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom), scope)
    const coordinator = yield* Effect.provideContext(
      makeCoordinator({
        host: shape.host,
        port: shape.port,
        leaseTtlMs: shape.leaseTtlMs,
        heartbeatMs: shape.heartbeatMs,
        ...(shape.maxPayloadBytes === undefined ? {} : { maxPayloadBytes: shape.maxPayloadBytes }),
        blobBatchBytes: shape.blobBatchBytes,
        ...(shape.minFreeDiskBytes === undefined ? {} : { minFreeDiskBytes: shape.minFreeDiskBytes }),
        webPort: shape.webPort,
        rejoinFile: shape.stateDirectory === undefined ? undefined : path.join(shape.stateDirectory, 'fleet', 'rejoin-tokens.json'),
        hostsFile: shape.stateDirectory === undefined ? undefined : path.join(shape.stateDirectory, 'fleet', 'hosts.json'),
        placedFile: shape.stateDirectory === undefined ? undefined : path.join(shape.stateDirectory, 'fleet', 'placed-processes.json'),
        notrecodePortsFile: shape.stateDirectory === undefined ? undefined : path.join(shape.stateDirectory, 'fleet', 'notrecode-ports.json'),
        portClaim:
          shape.stateDirectory === undefined || shape.portClaimDirectory === undefined
            ? undefined
            : { directory: shape.portClaimDirectory, owner: shape.stateDirectory },
      }),
      crypto,
    ).pipe(Scope.provide(scope))

    return { scope, crypto, coordinator }
  }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)))
})

/** The entry serving this shape in this kernel, built for the first holder; the caller holds the lock. */
const holdHosted = Effect.fn('hold hosted')(function* (kernel: KernelHandleShape['current'], shape: HostedShape) {
  const found = hosted.find(entry => entry.kernel === kernel && sharesListener(entry, shape))
  const held = yield* found === undefined ? buildHosted(shape) : Effect.succeed(found.held)
  const entry = found ?? { kernel, shape, boundPort: boundPortOf(held.coordinator.url), held, holders: 0 }
  if (found === undefined) hosted.push(entry)
  entry.holders += 1
  yield* Effect.addFinalizer(() =>
    hostedLock.withPermit(
      Effect.suspend(() => {
        entry.holders -= 1
        if (entry.holders > 0) return Effect.void
        // Drop before closing, so the setup of a later generation builds a fresh coordinator instead of holding a dead one.
        hosted.splice(hosted.indexOf(entry), 1)
        return Scope.close(entry.held.scope, Exit.void)
      }),
    ),
  )

  return entry
})

/**
 * The same plugin, owning its coordinator: the built-in a runtime server profile hosts when `fleet.enabled` is set.
 * The runtime provides `SecureRandom`, `Digest` and the platform services it needs.
 *
 * The kernel re-runs every setup when it swaps in a new generation, so a coordinator built per setup would bind another
 * port and see no joined worker, while the retired generation's own keeps listening until it drains. The coordinator
 * therefore belongs to its kernel and listener shape, not to the plugin value or the generation: the first holder builds
 * it in a scope of its own, every later generation and every plugin value asking that kernel for the same listener shares
 * it, and the last one to release closes it.
 */
export const hostedFleetPlugin = (options: HostedFleetOptions) => {
  const shape = hostedShape(options)
  return definePlugin({
    id: 'fleet',
    version: '1.0.0',
    operations: fleetOperations,
    setup: Effect.gen(function* () {
      const handle = yield* KernelHandle
      const server = yield* Effect.serviceOption(RuntimeServerAddress)
      const webPort = Option.getOrUndefined(
        Option.filter(
          Option.map(server, address => address.port),
          port => port !== 0,
        ),
      )
      const entry = yield* hostedLock.withPermit(holdHosted(handle.current, { ...shape, webPort }))
      return yield* Effect.provideContext(fleetPlugin({ ...options, coordinator: entry.held.coordinator }).setup, entry.held.crypto)
    }),
  })
}
