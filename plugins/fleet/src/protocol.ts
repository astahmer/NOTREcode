import { SealedEnvelope } from '@notrecode/drop/contracts'
import { Schema } from 'effect'
import {
  CommandResult,
  CollectedFile,
  HostAnswer,
  HostAsk,
  maxRepositoryKeys,
  RepositoryKey,
  TestResult,
  ToolUpdateAnswer,
  ToolUpdateAsk,
} from './contracts.ts'
import { HostReading } from './host-reading.ts'

/** `executable` is present, and true, only for a file someone may run: a fixture CLI a test spawns, a script. */
export const FileEntry = Schema.Struct({ path: Schema.String, hash: Schema.String, size: Schema.Number, executable: Schema.optionalKey(Schema.Literal(true)) })
export type FileEntry = typeof FileEntry.Type

/** A worker lists each checkout once: the same key twice is one repository, so repeating it is a malformed advertisement. */
const listedOnce = Schema.makeFilter((keys: ReadonlyArray<string>) => (new Set(keys).size === keys.length ? undefined : 'a repository key is listed once'))

export const WorkerCapabilities = Schema.Struct({
  cpus: Schema.Number,
  slots: Schema.Number,
  tools: Schema.Array(Schema.String),
  platform: Schema.String,
  /** `arm64`, `x64`, … or `unknown` off Node. Absent on a worker from before this field. */
  arch: Schema.optionalKey(Schema.String),
  /**
   * Keys of the checkouts this machine holds (`checkout-a`), which `fleet.run` and `tests.run` may prefer. A hint, never a
   * promise that the files are the ones a caller wants, and never counted as synced bytes. Absent on a worker from before
   * this field: such a worker is placed normally, it just never wins a preference.
   */
  repositories: Schema.optionalKey(Schema.Array(RepositoryKey).check(Schema.isMaxLength(maxRepositoryKeys), listedOnce)),
  /** Free-form `key` or `key=value` tags (`gpu`, `region=eu`); `fleet.run { labels }` places only on a worker carrying all of them. Absent on older workers. */
  labels: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * This worker understands `RunStream`/`Cancel` and streams `Output` frames (`fleet.exec`). Absent on a worker running a
   * notrecode from before streamed commands; the coordinator refuses it with an upgrade hint instead of leaving it stuck.
   */
  streams: Schema.optionalKey(Schema.Boolean),
  /**
   * This session's X25519 public key, base64url, made in memory at the join and never written anywhere: what a run's
   * secrets are sealed to, so only this worker process opens them. Absent on a worker from before sealed secrets, which
   * a run with secrets refuses instead of sending them in the clear.
   */
  sealKey: Schema.optionalKey(Schema.String),
  /**
   * This worker answers `ReadHost` with its machine's CPU, memory, load and processes. Absent on a worker from before
   * host readings, which is never sent the frame: it could not decode it and would close its session.
   */
  readsHost: Schema.optionalKey(Schema.Boolean),
  /**
   * This worker also answers `ReadHost` with the light reading (`Status`), which lists no process. A worker without it is
   * asked for the full reading instead: it could not decode the ask and would close its session.
   */
  readsStatus: Schema.optionalKey(Schema.Boolean),
  /**
   * This worker also answers `ReadHost` with its tools and their versions (`Tools`), and raises one when a person approved
   * it (`UpdateTool`). One without it is never sent either.
   */
  readsTools: Schema.optionalKey(Schema.Boolean),
  /**
   * This worker runs long-lived processes under its own supervisor (`ProcessCall`), so `processes.start { placement }`
   * may pick it. Absent on a worker from before remote processes, which is never sent the frame.
   */
  processes: Schema.optionalKey(Schema.Boolean),
  /**
   * This worker opens TCP connections to its own `127.0.0.1` ports for the coordinator (`TunnelOpen`), over this same
   * outbound session. Absent on a worker from before tunnels, which is never sent the frame.
   */
  tunnels: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether this worker runs a command in a workspace folder it keeps ready between commands (`RunKept`). Absent on a
   * worker from before kept folders, which gets a new copy per command.
   */
  keepsFolders: Schema.optionalKey(Schema.Boolean),
  /**
   * This worker starts `notre serve` on its machine when a person chooses it under "Runs on" (`StartNotrecode`). Absent
   * on a worker from before it, or one with no `notre` beside it, which is never sent the frames.
   */
  startsNotrecode: Schema.optionalKey(Schema.Boolean),
})
export type WorkerCapabilities = typeof WorkerCapabilities.Type

/**
 * Who asked for a NOTREcode to be started: the invocation's own caller, passed on so the worker refuses for itself.
 * `owner` says whether the server knows them as its owner, not as someone else who signed in; `installation` is set when
 * another installation relayed the call.
 */
export const NotrecodeCaller = Schema.Struct({
  owner: Schema.Boolean,
  kind: Schema.String,
  id: Schema.String,
  onBehalfOf: Schema.optionalKey(Schema.String),
  installation: Schema.optionalKey(Schema.String),
})
export type NotrecodeCaller = typeof NotrecodeCaller.Type

const tcpPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))

/** A count of metered frames (a stream's `Output`, a tunnel's `TunnelData`) a writer may still send. */
const credits = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const Blob = Schema.Struct({ hash: Schema.String, content: Schema.Uint8Array })

/** Names a kept folder on the worker: a hash of the workspace it mirrors, so it is always one safe path segment. */
const KeptFolderId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16,64}$/u))

/** One file a program changed: the content it left, or null when it deleted the path. */
export const ChangedFile = Schema.Struct({ path: Schema.String, content: Schema.NullOr(Schema.Uint8Array) })
export type ChangedFile = typeof ChangedFile.Type

/** One file of a staged workspace upload: its `/`-separated path under the staged root, its content hash, and the bytes. */
export const StagedFile = Schema.Struct({ path: Schema.String, hash: Schema.String, content: Schema.Uint8Array })
export type StagedFile = typeof StagedFile.Type

/** Why a worker refused a staged workspace frame. Every one of them is a refusal, never a silent skip. */
export const workspaceRefusalReasons = [
  /** No staging entry for this workspace (and epoch): send `StageWorkspace` first. */
  'not-staged',
  /** The staging entry exists but its chunks were not all accepted: send the missing ones, then `StageCommit`. */
  'staging-incomplete',
  /** A chunk carried bytes that do not hash to the manifest entry it claims. Nothing was written. */
  'corrupt-chunk',
  /** The frame names an epoch older (or newer) than the one this worker holds for the workspace. */
  'stale-epoch',
  /** The staging entry was committed but never activated, so it must not execute anything yet. */
  'not-active',
  /** The workspace belongs to another assignment than the one this frame arrived on. */
  'foreign-worker',
  /** The operation is not on the workspace allowlist, so it must not run against the staged root. */
  'unsupported-operation',
  /** Nothing is staged or active under this workspace id. */
  'unknown-workspace',
  /** The worker is draining, so it starts no new work: a placement must pick a live target instead. */
  'worker-draining',
  /** The host takes work only in its allowed hours, and a placed workspace has no end. */
  'limited-hours',
] as const

export const WorkspaceRefusalReason = Schema.Literals(workspaceRefusalReasons)
export type WorkspaceRefusalReason = typeof WorkspaceRefusalReason.Type

/**
 * Wire versions of the frames a worker and a coordinator exchange: 1 is the protocol as first shipped (enrollment,
 * snapshot sync, shards, commands, streamed commands, staged workspaces); 2 adds credit flow control on streamed output
 * (`Credit`), file content as binary frames (`wire.ts`), placed processes (`ProcessCall`) and port tunnels (`TunnelOpen`,
 * `TunnelData`, `TunnelClose`), which a version 1 side cannot read; within version 2 a worker advertises the last two as
 * the `processes` and `tunnels` capabilities, and the coordinator sends neither to a worker without them. Tunnel credit
 * stays within version 2 the same way: a worker sends `Credit` only for a `TunnelOpen` whose optional `credit` asked for
 * it, and a `Credit` the coordinator sends for a tunnel is one a version 2 worker already reads (and drops when it
 * predates tunnel credit). `RunKept` goes only to a worker with the `keepsFolders` capability, and `StartNotrecode`,
 * `SettleNotrecode` and `FindNotrecode` only to one with `startsNotrecode`. A side sends every
 * version it speaks in its `Hello` or answers with the one both speak in its `Welcome`, so a pair with no common version
 * is refused at the join, with an upgrade hint, instead of failing on the first frame one side cannot read.
 */
export const fleetWireVersions = [2] as const

/** The version a side speaks when its frame names none: a worker or a coordinator from before this handshake. */
export const legacyFleetWireVersion = 1

const spokenFleetWireVersions: ReadonlySet<number> = new Set(fleetWireVersions)

/** Whether this notrecode speaks one wire version: what a worker checks the version a coordinator chose against. */
export const speaksFleetWireVersion = (version: number): boolean => spokenFleetWireVersions.has(version)

/**
 * The highest wire version both sides speak, or `undefined` when the lists do not overlap: an absent list means
 * `legacyFleetWireVersion` only, so a new side still meets one built before versions existed.
 */
export const negotiateFleetWireVersion = (theirs: ReadonlyArray<number> | undefined): number | undefined =>
  (theirs ?? [legacyFleetWireVersion]).reduce<number | undefined>(
    (highest, version) => (speaksFleetWireVersion(version) && (highest === undefined || version > highest) ? version : highest),
    undefined,
  )

/**
 * How a coordinator's refusal of a pair with no common wire version begins (`coordinator.ts` `noCommonWireVersion`).
 * `Denied` carries a reason and nothing else, so a worker reads this prefix to tell the one refusal an upgrade on either
 * side fixes from a token it must ask for again: a version mismatch never spends the enrollment, a token does.
 */
export const noCommonWireVersionPrefix = 'No common fleet protocol version'

/**
 * The close code a session ends with when the coordinator drained the worker on purpose: `4001`, in the private-use range
 * a WebSocket close may carry, never the `1001` an ordinary loss closes with. It is the difference between "this machine
 * was taken out of the fleet" and "the socket broke", which the worker cannot read any other way — a frame saying so
 * would arrive after the session it belongs to is over. A worker built before this code sees a plain close and falls back
 * to rejoining, which is why a completed drain also revokes the rejoin token: the code tells this worker to stay down,
 * the revocation makes every other worker stay down too.
 */
export const workerDrainedCloseCode = 4001

/**
 * The close code a worker ends a session with when a coordinator frame does not decode: `4002`, private-use, because the
 * WebSocket client a worker dials with refuses `1003` (it accepts only `1000` and `3000`–`4999`). The coordinator closes
 * a worker frame it cannot decode with the standard `1003`.
 */
export const unreadableFrameCloseCode = 4002

/** One snapshot directory a worker holds: its id, when it was last written, and whether a run uses it right now. */
export const CachedRun = Schema.Struct({ snapshotId: Schema.String, mtimeMs: Schema.Number, active: Schema.Boolean })
export type CachedRun = typeof CachedRun.Type

/** What a `ProcessCall` asks of the worker's supervisor: the supervisor's own requests, plus `read`, a window of a log. */
export const ProcessCallOp = Schema.Literals(['start', 'get', 'list', 'stop', 'restart', 'read'])
export type ProcessCallOp = typeof ProcessCallOp.Type

/**
 * Bytes of one tunnelled TCP connection, in order, either way. A tunnel id is the coordinator's, unique per connection.
 * The bytes make it a binary frame (`wire.ts`), never base64 text.
 */
const TunnelData = Schema.TaggedStruct('TunnelData', { tunnelId: Schema.String, data: Schema.Uint8Array })
/** Either side ended a tunnelled connection (or the worker could not open it: `reason` says why). */
const TunnelClose = Schema.TaggedStruct('TunnelClose', { tunnelId: Schema.String, reason: Schema.optionalKey(Schema.String) })
/**
 * The reader of a stream or a tunnel took `n` more of its metered frames: the writer may send that many more.
 * `requestId` is a `RunStream`'s request id or a tunnel's id; both are random UUIDs, so one names exactly one of them.
 */
const Credit = Schema.TaggedStruct('Credit', { requestId: Schema.String, n: credits })

/** Frames a worker sends. One JSON string per WebSocket frame; blobs travel base64-inline. */
export const WorkerMessage = Schema.Union([
  Schema.TaggedStruct('Hello', {
    token: Schema.String,
    workerId: Schema.String,
    capabilities: WorkerCapabilities,
    cachedBlobs: Schema.Array(Schema.String),
    /**
     * Every wire version this worker speaks, highest last. Absent on a worker from before the handshake, which speaks
     * `legacyFleetWireVersion` only: the coordinator answers the highest common one or refuses the enrollment.
     */
    wireVersions: Schema.optionalKey(Schema.Array(Schema.Int)),
    /**
     * Free disk and memory on this machine, sampled at the join. Absent on a worker from before this field, or on a
     * platform it cannot measure: such a worker is admitted, and `fleet.workers` shows a dash for what nobody measured.
     */
    reading: Schema.optionalKey(HostReading),
  }),
  /** A heartbeat carries the latest reading, so the floor follows the disk without a probe per beat. */
  Schema.TaggedStruct('Heartbeat', { reading: Schema.optionalKey(HostReading) }),
  /**
   * What one periodic cache pass removed and what is left: the blob hashes it deleted, so the coordinator forgets them,
   * and the snapshot directories still on disk, capped at the newest 200. Unsolicited: nothing answers it. This
   * coordinator closes nothing on it and never treats it as a stale reply, since it carries no request id.
   * A coordinator built before this frame cannot decode it and closes the session (`1003 invalid message`): upgrade the
   * coordinator together with its workers (`notre update`), then rejoin them.
   */
  Schema.TaggedStruct('CacheReport', { removedBlobs: Schema.Array(Schema.String), runs: Schema.Array(CachedRun) }),
  Schema.TaggedStruct('Need', { requestId: Schema.String, missing: Schema.Array(Schema.String) }),
  Schema.TaggedStruct('Ready', { requestId: Schema.String }),
  Schema.TaggedStruct('ShardDone', { requestId: Schema.String, results: Schema.Array(TestResult) }),
  Schema.TaggedStruct('CommandDone', { requestId: Schema.String, result: CommandResult }),
  /**
   * A `RunKept` that ran nothing. `unknown`: the folder does not hold the base, or a blob is missing, so send the whole
   * snapshot. `unavailable`: another command is in the folder, so run in a new copy.
   */
  Schema.TaggedStruct('KeptRefused', { requestId: Schema.String, reason: Schema.Literals(['unknown', 'unavailable']) }),
  /** One decoded text chunk of a `RunStream` program: stdout and stderr arrive interleaved as they are produced. */
  Schema.TaggedStruct('Output', { requestId: Schema.String, stream: Schema.Literals(['stdout', 'stderr']), text: Schema.String }),
  /** The program ended. `exitCode` is null when a signal killed it or the timeout fired (`timedOut`). */
  Schema.TaggedStruct('StreamDone', {
    requestId: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
    timedOut: Schema.Boolean,
  }),
  Schema.TaggedStruct('Failed', { requestId: Schema.String, message: Schema.String }),
  /**
   * The files a `RunStream` program changed in its snapshot, sent once after it exits and before its `StreamDone`: what
   * `fleet.exec` applies to the caller's workspace. `content` is null for a path the program deleted.
   */
  Schema.TaggedStruct('Changed', { requestId: Schema.String, files: Schema.Array(ChangedFile), truncated: Schema.Boolean }),
  /**
   * The files a `RunStream` program named in its `collect` list, read from the run directory after it ended: sent once,
   * before `Changed`. `content` is null for a path that is missing or past the size cap. Absent on a worker from before
   * `collect`, which then sends none: the caller reports the missing report itself.
   */
  Schema.TaggedStruct('Collected', { requestId: Schema.String, files: Schema.Array(CollectedFile) }),
  /** What this worker already holds of a staged workspace: the next chunk to send, and the files already in place. */
  Schema.TaggedStruct('StageState', { requestId: Schema.String, nextChunk: Schema.Number, files: Schema.Number }),
  /** One upload chunk of a staged workspace was verified and written. A repeated index writes nothing. */
  Schema.TaggedStruct('ChunkAccepted', { requestId: Schema.String, index: Schema.Number }),
  /** Every chunk of a staged workspace is in place: the root exists, but nothing may execute in it before activation. */
  Schema.TaggedStruct('Staged', { requestId: Schema.String, files: Schema.Number, bytes: Schema.Number }),
  /** The staged root became the workspace's active root at this epoch; `previousEpoch` is the one it fenced. */
  Schema.TaggedStruct('Activated', { requestId: Schema.String, root: Schema.String, previousEpoch: Schema.NullOr(Schema.Number) }),
  /** The encoded output of one allowlisted operation, run against the active root. */
  Schema.TaggedStruct('WorkspaceOutput', { requestId: Schema.String, output: Schema.Unknown }),
  /** The operation's own failure, encoded with its error Schema; the caller decodes it back into its typed error. */
  Schema.TaggedStruct('WorkspaceFailed', { requestId: Schema.String, error: Schema.Unknown }),
  /** The worker refused the frame (a stale epoch, an unlisted operation, a corrupt chunk): nothing ran. */
  Schema.TaggedStruct('WorkspaceRefused', { requestId: Schema.String, reason: WorkspaceRefusalReason, hint: Schema.String }),
  /** The answer to a `ReadHost`: this machine as its own host monitor reads it. */
  Schema.TaggedStruct('HostRead', { requestId: Schema.String, answer: HostAnswer }),
  /** The answer to an `UpdateTool`: whether it ran, what went wrong, and the version that answers afterwards. */
  Schema.TaggedStruct('ToolUpdated', { requestId: Schema.String, answer: ToolUpdateAnswer }),
  /** A `ProcessCall`'s output, encoded with the processes contracts' schemas. */
  Schema.TaggedStruct('ProcessAnswer', { requestId: Schema.String, output: Schema.Unknown }),
  /** A `ProcessCall`'s typed failure, encoded with `ProcessesError`; the host fails with it exactly as a local call would. */
  Schema.TaggedStruct('ProcessFailed', { requestId: Schema.String, error: Schema.Unknown }),
  /**
   * NOTREcode answers on this machine's `port`, and `code` pairs it once within a minute. `started` is false when it ran
   * before. The code is a credential: whoever reads this frame wraps it at once and never logs the frame.
   */
  Schema.TaggedStruct('NotrecodeStarted', { requestId: Schema.String, port: tcpPort, code: Schema.String, started: Schema.Boolean }),
  /** Nothing was started, or what was started is stopped again: why, and the one next step. */
  Schema.TaggedStruct('NotrecodeRefused', { requestId: Schema.String, message: Schema.String, hint: Schema.String }),
  /** The start is kept, or nothing of it is left. */
  Schema.TaggedStruct('NotrecodeSettled', { requestId: Schema.String }),
  /** Where this machine's NOTREcode answers now; null when none does. */
  Schema.TaggedStruct('NotrecodeFound', { requestId: Schema.String, port: Schema.NullOr(tcpPort) }),
  TunnelData,
  TunnelClose,
  /** The worker wrote `n` more of a tunnel's `TunnelData` to its port. Sent only for a `TunnelOpen` that carried `credit`. */
  Credit,
])
export type WorkerMessage = typeof WorkerMessage.Type
/** Frames the coordinator sends. */
export const CoordinatorMessage = Schema.Union([
  Schema.TaggedStruct('Welcome', {
    heartbeatMs: Schema.Number,
    /** The wire version this session speaks; absent on a coordinator from before the handshake, which means `1`. */
    wireVersion: Schema.optionalKey(Schema.Int),
    /**
     * Bound to this worker id, valid for 24 h, spent by the next join: what a worker presents when its connection ends.
     * Absent on a coordinator from before reconnection, which then leaves the worker ending with its session.
     */
    rejoinToken: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('Denied', { reason: Schema.String }),
  Schema.TaggedStruct('Prepare', { requestId: Schema.String, snapshotId: Schema.String, manifest: Schema.Array(FileEntry) }),
  Schema.TaggedStruct('Blobs', {
    requestId: Schema.String,
    snapshotId: Schema.String,
    blobs: Schema.Array(Blob),
    /**
     * False on every batch but the last: the worker stores the blobs and answers Ready without materializing. Absent
     * means true.
     */
    final: Schema.optionalKey(Schema.Boolean),
  }),
  /**
   * Test files to run in a synced snapshot, each through `command` when it is set: the installation's argv template
   * whose `{file}` becomes the test path. Absent (an older coordinator, or a plugin that configured none) keeps the
   * worker on `node <file>`, so the field needs no wire version bump.
   */
  Schema.TaggedStruct('RunShard', {
    requestId: Schema.String,
    snapshotId: Schema.String,
    leaseId: Schema.String,
    files: Schema.Array(Schema.String),
    command: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * The worker stops the shard after this long and answers nothing: the end of its host's allowed hours, held on the
     * host itself so it also holds when the connection is lost. Absent means no end.
     */
    timeoutMs: Schema.optionalKey(Schema.Number),
  }),
  Schema.TaggedStruct('RunCommand', {
    requestId: Schema.String,
    snapshotId: Schema.String,
    command: Schema.String,
    cwd: Schema.String,
    timeoutMs: Schema.optional(Schema.Number),
  }),
  /**
   * One shell command in the folder this worker keeps for a workspace. With `base`, the folder is brought from that
   * snapshot to `snapshotId` by `changed` and `removed`, and `blobs` carries the content the worker lacks: one round
   * trip. Without `base`, the manifest is the one a `Prepare` announced. Sent only to a worker advertising `keepsFolders`.
   */
  Schema.TaggedStruct('RunKept', {
    requestId: Schema.String,
    folder: KeptFolderId,
    snapshotId: Schema.String,
    base: Schema.optionalKey(Schema.String),
    changed: Schema.optionalKey(Schema.Array(FileEntry)),
    removed: Schema.optionalKey(Schema.Array(Schema.String)),
    blobs: Schema.Array(Blob),
    command: Schema.String,
    cwd: Schema.String,
    timeoutMs: Schema.optionalKey(Schema.Number),
  }),
  /** One program, no shell, inside a synced snapshot; its output comes back as `Output`/`StreamDone` frames. */
  Schema.TaggedStruct('RunStream', {
    requestId: Schema.String,
    /**
     * How many `Output` frames the worker may send before it waits for a `Credit`: at zero it stops reading the
     * program's pipes, so a program that writes faster than its caller reads blocks on its pipe instead of growing the
     * coordinator's memory. The one-off frames (`Collected`, `Changed`, `StreamDone`, `Failed`) take no credit.
     */
    credit: credits,
    snapshotId: Schema.String,
    binary: Schema.String,
    args: Schema.Array(Schema.String),
    /** A program run once in the same snapshot first (`fleet.exec` `setup`): its output is stderr, its failure ends the run. */
    setup: Schema.optionalKey(Schema.Array(Schema.String)),
    /** `null` removes an inherited name; a value overrides it. The rest of the environment is inherited. */
    env: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
    stdin: Schema.NullOr(Schema.String),
    keepStdinOpen: Schema.optionalKey(Schema.Boolean),
    cwd: Schema.String,
    timeoutMs: Schema.optional(Schema.Number),
    /**
     * Relative paths read from the run directory once the program ended on its own and sent back as one `Collected`
     * frame. Absent means collect nothing; a worker from before it ignores the key, which costs the caller its report
     * and nothing else.
     */
    collect: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * Values sealed to this session's `sealKey`, each opened in the worker's memory into the program's environment under
     * `env` and masked in its output. Never put in `setup`'s environment. Absent means none.
     */
    secrets: Schema.optionalKey(Schema.Array(Schema.Struct({ env: Schema.String, envelope: SealedEnvelope }))),
  }),
  /** The consumer of a `RunStream` took `n` more `Output` frames, or the host end of a tunnel `n` more `TunnelData`. */
  Credit,
  /** Interrupts a `RunStream` request; closing its scope kills the process group. */
  Schema.TaggedStruct('Cancel', { requestId: Schema.String }),
  /** Asks the worker to delete a materialized snapshot once no shard runs in it; sent when a `tests.run` ends. With
   * `keepPictures` it comes from a clean-up instead: the pictures the run made are moved aside first, and a snapshot in use stays. */
  Schema.TaggedStruct('Release', { snapshotId: Schema.String, keepPictures: Schema.optionalKey(Schema.Boolean) }),
  /**
   * Begins (or resumes) staging a workspace at one epoch: the worker answers what it already holds, so an interrupted
   * upload continues from the first chunk it does not have instead of re-sending the whole workspace.
   */
  Schema.TaggedStruct('StageWorkspace', {
    requestId: Schema.String,
    workspaceId: Schema.String,
    epoch: Schema.Number,
    manifest: Schema.Array(FileEntry),
  }),
  /** One upload chunk: the manifest entries at that index and their bytes. An index already in place writes nothing. */
  Schema.TaggedStruct('StageChunk', {
    requestId: Schema.String,
    workspaceId: Schema.String,
    epoch: Schema.Number,
    index: Schema.Number,
    files: Schema.Array(StagedFile),
  }),
  /** Every chunk sent, verify the staged root as a whole and mark it complete. Nothing executes in it yet. */
  Schema.TaggedStruct('StageCommit', { requestId: Schema.String, workspaceId: Schema.String, epoch: Schema.Number }),
  /** Make this epoch's staged root the workspace's active root, fencing the previous epoch. */
  Schema.TaggedStruct('ActivateWorkspace', { requestId: Schema.String, workspaceId: Schema.String, epoch: Schema.Number }),
  /**
   * One workspace-dependent operation against the active root, by operation id with JSON input: the worker runs the same
   * implementation with its own root and answers the encoded output. Only ids on the workspace allowlist are accepted.
   */
  Schema.TaggedStruct('WorkspaceOp', {
    requestId: Schema.String,
    workspaceId: Schema.String,
    epoch: Schema.Number,
    operation: Schema.String,
    input: Schema.Unknown,
  }),
  /** Drops a workspace's staged and active roots; fire-and-forget, like `Release`. */
  Schema.TaggedStruct('WorkspaceRelease', { workspaceId: Schema.String }),
  /** Reads the worker's machine for the Host panel; sent only to a worker advertising `readsHost`. Holds no slot. */
  Schema.TaggedStruct('ReadHost', { requestId: Schema.String, ask: HostAsk }),
  /**
   * Raises one tool with the step a person approved: the worker works its own step out again and starts nothing when
   * `command` is no longer that line. Sent only to a worker advertising `readsTools`. Counts as work it holds.
   */
  Schema.TaggedStruct('UpdateTool', { requestId: Schema.String, ...ToolUpdateAsk.fields }),
  /**
   * One request to the worker's own process supervisor (`<worker home>/processes`), which outlives this session: what
   * `processes.start { placement }` and the calls that follow it by name run. Sent only to a worker advertising
   * `processes`. Holds no slot: a dev server is not a run.
   */
  Schema.TaggedStruct('ProcessCall', { requestId: Schema.String, op: ProcessCallOp, input: Schema.Unknown }),
  /**
   * Starts NOTREcode on this machine for the person in `caller`, or finds the one that runs, and mints the one-time code
   * for `origin`, the address it will be paired at. `stopAt` is when the machine's allowed hours end next. Until a
   * `SettleNotrecode` keeps it, a start ends with the session. Sent only to a worker advertising `startsNotrecode`.
   */
  Schema.TaggedStruct('StartNotrecode', {
    requestId: Schema.String,
    caller: NotrecodeCaller,
    origin: Schema.String,
    stopAt: Schema.NullOr(Schema.Number),
  }),
  /** Ends the start named by its request id: `keep` once it is paired; otherwise a server that click started is stopped. */
  Schema.TaggedStruct('SettleNotrecode', {
    requestId: Schema.String,
    start: Schema.String,
    keep: Schema.Boolean,
    stopAt: Schema.NullOr(Schema.Number),
  }),
  /** Asks where this machine's NOTREcode answers now: its port changes with every start. */
  Schema.TaggedStruct('FindNotrecode', { requestId: Schema.String }),
  /** Opens a TCP connection to `127.0.0.1:<port>` on the worker; its bytes then travel as `TunnelData`. Sent only to a worker advertising `tunnels`. */
  Schema.TaggedStruct('TunnelOpen', {
    tunnelId: Schema.String,
    port: tcpPort,
    /**
     * The window of both directions: each side sends at most this many `TunnelData` frames the other has not read, and
     * returns `Credit` as it reads them. Absent from a coordinator that predates tunnel credit, which reads unmetered and
     * is never sent a `Credit`; a worker that predates it ignores the key and is closed the first time it overruns.
     */
    credit: Schema.optionalKey(credits),
  }),
  TunnelData,
  TunnelClose,
])
export type CoordinatorMessage = typeof CoordinatorMessage.Type

/**
 * A frame as JSON text: what every frame without file content is on the wire. A frame that carries content (`Blobs`,
 * `StageChunk`, `Changed`, `TunnelData`) is a binary frame instead, written and read by `wire.ts`; these schemas do not read it.
 */
export const WorkerMessageJson = Schema.fromJsonString(WorkerMessage)
export const CoordinatorMessageJson = Schema.fromJsonString(CoordinatorMessage)
