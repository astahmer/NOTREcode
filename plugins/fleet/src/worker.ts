import { DropCryptoLayer, openEnvelope } from '@notrecode/drop/seal'
import { Host } from '@notrecode/host'
import { listProcesses } from '@notrecode/host-monitor/process-list'
import { makeSampler } from '@notrecode/host-monitor/sampler'
import { makeStatusSampler } from '@notrecode/host-monitor/status-sampler'
import type { SleepInhibitorShape } from '@notrecode/keep-awake'
import { WorkerHold } from '@notrecode/keep-awake/worker-hold'
import { makeMasker } from '@notrecode/secret-sharing/mask'
import {
  Duration,
  Effect,
  FileSystem,
  Fiber,
  Match,
  Option,
  Path,
  Queue,
  Record,
  Redacted,
  Ref,
  Result,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from 'effect'
import { Digest, KeyAgreement, SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Socket } from 'effect/socket'
import type { CollectedFile, CommandResult, HostAnswer, HostAsk, ToolUpdateAsk } from './contracts.ts'
import {
  type ChangedFile,
  CoordinatorMessage,
  type FileEntry,
  fleetWireVersions,
  legacyFleetWireVersion,
  noCommonWireVersionPrefix,
  speaksFleetWireVersion,
  unreadableFrameCloseCode,
  WorkerMessage,
  workerDrainedCloseCode,
} from './protocol.ts'
import { HostReadings, type HostReading } from './host-reading.ts'
import { type HostToolPlaces, HostToolsRead } from './host-tools-read.ts'
import { KeptPictures } from './kept-pictures.ts'
import { type CleanupReport, makeMoveCleanup } from './move-cleanup.ts'
import { commandOutputLimit, runProcess, runTestFile } from './run-process.ts'
import { deniedDirectory, deniedFile } from './snapshot.ts'
import { makeFrameDecoder, makeFrameEncoder, type UnreadableFrame } from './wire.ts'
import { WorkerClaudeProfile } from './worker-claude-profile.ts'
import { KeptFolders, type KeptFoldersShape, type KeptTarget } from './kept-folder.ts'
import { defaultWorkerCacheGcIntervalMs, defaultWorkerCacheLimits, pruneWorkerCache } from './worker-cache.ts'
import { WorkspaceRefusal } from './workspace-transport.ts'
import { makeWorkerNotrecode, NotrecodeRefusal, type NotrecodeCommand } from './worker-notrecode.ts'
import { makeWorkerProcesses } from './worker-processes.ts'
import { makeWorkerTunnels } from './worker-tunnels.ts'
import { type CreditGate, makeCreditGate } from './credit.ts'
import { makeWorkspaceWorker } from './workspace-worker.ts'

export class WorkerError extends Schema.TaggedError<WorkerError>()('WorkerError', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Read the worker log for the failing step, fix its environment (checkout, toolchain, coordinator URL), then restart the worker.'),
    ),
  ),
}) {}

const defaultPorts: Readonly<Record<string, string>> = { 'ws:': '80', 'wss:': '443' }

/**
 * A dial that never reached the coordinator. On a tailnet that is usually an access rule, not a stopped server: the rule
 * drops the packets, so the dial looks like an outbound network fault (a Linux worker, 2026-12-19, reached only the one port
 * its rule named). The hint names the host and port the rule needs.
 */
const dialFailed = (url: string, detail: string) => {
  const parsed = URL.parse(url)
  const target = parsed === null ? url : `${parsed.hostname}:${parsed.port || (defaultPorts[parsed.protocol] ?? '')}`
  return new CoordinatorUnreachable({
    message: `cannot reach coordinator at ${url}: ${detail}`,
    hint: `Check that the coordinator runs (notre serve prints its URL). If it does, something between the machines drops the connection: on a tailnet, an access rule must let this machine reach ${target} over TCP.`,
  })
}

/**
 * The coordinator is not answering: the connection ended before it greeted this worker, or the URL it was told carries
 * nothing. The session is gone, not this machine's environment, so `notre worker join` reconnects on it.
 */
export class CoordinatorUnreachable extends Schema.TaggedError<CoordinatorUnreachable>()('CoordinatorUnreachable', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Start the coordinator again (notre serve), then run notre worker join with the URL it prints.')),
  ),
}) {}

/**
 * The coordinator refused the token this worker presented: an enrollment token is spent by its first join, so coming
 * back takes the fresh one `notre fleet enroll --worker-id <id>` issues.
 */
export class EnrollmentDenied extends Schema.TaggedError<EnrollmentDenied>()('EnrollmentDenied', {
  reason: Schema.String,
  hint: Schema.String,
}) {
  /** The coordinator's reason, read as the sentence a log line or a caller prints. */
  override get message(): string {
    return `enrollment denied: ${this.reason}`
  }
}

/**
 * How a session ended: `drained` when the coordinator closed it on `workerDrainedCloseCode` — it took this machine out of
 * the fleet on purpose — and `disconnected` for every other end (a lost socket, a restarted coordinator, a lease that
 * expired, a drain that gave up on work in flight), which the daemon rejoins from.
 */
export type WorkerSessionEnd = 'drained' | 'disconnected'

/** One program a `RunStream` frame starts: what to run, and the environment it runs in. */
interface StreamProgram {
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly stdin: string | null
  readonly keepStdinOpen?: boolean | undefined
  readonly stdoutAs: 'stdout' | 'stderr'
  readonly env: Record.ReadonlyRecord<string, string | Redacted.Redacted<string> | undefined>
  /** True for an ordinary run, whose environment is merged under the worker's; false for a bound launch, which gets exactly `env`. */
  readonly extendEnv: boolean
}

export interface WorkerOptions {
  readonly url: string
  readonly token: string
  readonly workerId: string
  /** Blob cache and per-snapshot run directories live here; never shared with the coordinator. */
  readonly homeDirectory: string
  /**
   * Content-addressed blobs kept across sessions, when the caller owns a shared cache (test:remote's per-host cache).
   * Unset keeps them in `<homeDirectory>/blobs` and prunes them with the run directories. A shared cache is not pruned
   * here: another session on this machine may be materializing from it.
   */
  readonly blobCacheDirectory?: string | undefined
  readonly slots?: number | undefined
  /** Tools this worker advertises; the planner only assigns shards to a worker advertising the required tool. */
  readonly tools?: ReadonlyArray<string> | undefined
  /** Tags `fleet.run { labels }` matches (`gpu`, `region=eu`); a provisioned machine carries its spec's labels. */
  readonly labels?: ReadonlyArray<string> | undefined
  /** Node executable for test files; defaults to this process's. */
  readonly execPath?: string | undefined
  /**
   * Runs once the coordinator accepted the worker and this epoch's cleanup pass answered `drained`: a caller's ready
   * signal (`notre worker join` prints it). A home still holding what the epoch before it left ends the session before
   * this runs, because a ready worker is a worker someone can send work to.
   */
  readonly onJoined?: Effect.Effect<void> | undefined
  /**
   * Receives the `Welcome` that opened this session, before any frame is served: `notre worker join` keeps the rejoin
   * token in it, so a connection that ends can be opened again without a person issuing a new enrollment token.
   */
  readonly onWelcome?: ((welcome: Extract<CoordinatorMessage, { _tag: 'Welcome' }>) => Effect.Effect<void>) | undefined
  /** Observes each frame the coordinator sends, for progress lines and tests; never changes the work. */
  readonly onMessage?: ((message: CoordinatorMessage) => Effect.Effect<void>) | undefined
  /** Sees the cleanup pass that greets this epoch: what an earlier daemon left, and what could not be reaped. */
  readonly onReconcile?: ((report: CleanupReport) => Effect.Effect<void>) | undefined
  /**
   * Bounds the blob cache and snapshot directories, applied at start and again on every gc tick (defaults: 2 GiB, 20
   * snapshots). `gcIntervalMs` is how often that tick runs while this session is up; `0` prunes at start only.
   */
  readonly cache?: { readonly maxBytes?: number | undefined; readonly maxRuns?: number | undefined; readonly gcIntervalMs?: number | undefined } | undefined
  /** Keep each run's materialized snapshot after it ends, for debugging. Default false: the run directory is deleted. */
  readonly keepRunDirectories?: boolean | undefined
  /**
   * The workspace folders this worker keeps ready between commands. `notre worker join` owns them, so they outlive a lost
   * connection; a session without them opens its own, which end with it.
   */
  readonly keptFolders?: KeptFoldersShape | undefined
  /**
   * Keep this machine awake while a shard, a command or a remote turn runs here. Default true: work does not die with a
   * laptop's lid. `false` is `notre worker join --no-keep-awake`.
   */
  readonly keepAwake?: boolean | undefined
  /** Where the tools a run needs are looked up, and where a run or a landing leaves its marks. Default: `HostToolsRead.places`. */
  readonly toolPlaces?: HostToolPlaces | undefined
  /** The sleep inhibitor this daemon holds through. Default: this machine's own tool. */
  readonly inhibitor?: SleepInhibitorShape | undefined
  /**
   * What this worker reports about its machine (free disk and memory). Default: `HostReadings.live(homeDirectory)`, read
   * at the join and every `probeEveryMs`. A test hands in a fixed reading, so placement is decided, never measured.
   */
  readonly probe?: Effect.Effect<Option.Option<HostReading>> | undefined
  /** How often the reading is sampled again. Default 30 s: a `df` per second would cost more than the floor is worth. */
  readonly probeEveryMs?: number | undefined
  /** How this worker starts NOTREcode when a person chooses its machine under "Runs on". Unset, it does not offer it. */
  readonly notrecode?: NotrecodeCommand | undefined
}

const noNotrecode = new NotrecodeRefusal({
  message: 'this machine joined the fleet without a NOTREcode it could start',
  hint: 'On that machine, join with the installed command: `notre worker join`.',
})

const encodeOutbound = makeFrameEncoder(WorkerMessage)
const decodeInbound = makeFrameDecoder(CoordinatorMessage)

const toWorkerError = (error: { readonly message: string }) => new WorkerError({ message: error.message })

/** The close code a socket error carries; a read, write, open or upgrade failure carries none. */
const closeCodeOf = (error: Socket.SocketError) => (error.reason._tag === 'SocketCloseError' ? error.reason.code : undefined)

/**
 * One worker session: dials out to the coordinator, enrolls, then serves snapshot syncs, shard runs and commands until the
 * socket closes, and answers how it ended — `drained`, which a caller must not rejoin from, or `disconnected`.
 */
export const runWorker = Effect.fn('fleet worker serve')(function* (options: WorkerOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const host = yield* Host
  const blobCacheDirectory = options.blobCacheDirectory
  const sharedBlobCache = blobCacheDirectory !== undefined
  const blobDirectory = blobCacheDirectory === undefined ? path.join(options.homeDirectory, 'blobs') : path.resolve(blobCacheDirectory)
  const runDirectory = path.join(options.homeDirectory, 'runs')
  /** Manifest entries and `cwd` are caller-controlled: resolve them and refuse anything that lands outside the root. */
  const resolveInside = (root: string, relative: string) => {
    const joined = path.join(root, relative)
    const back = path.relative(root, joined)
    return back === '' || (!back.startsWith('..') && !path.isAbsolute(back)) ? joined : undefined
  }
  yield* fs.makeDirectory(blobDirectory, { recursive: true }).pipe(Effect.mapError(toWorkerError))
  /**
   * This daemon's epoch and the ledger the last one left: a worker that died mid-turn left snapshot roots, a move spool
   * and the processes it started behind, and the new epoch reaps them before it serves a frame.
   */
  const cleanup = yield* makeMoveCleanup({ fs, path, homeDirectory: options.homeDirectory, blobDirectory, worker: options.workerId }).pipe(
    Effect.mapError(toWorkerError),
  )
  /** One keep-awake reference for this daemon: the machine stays awake while a shard, a command or a turn runs here. */
  const keepAwake = yield* WorkerHold.make({
    enabled: options.keepAwake ?? true,
    ...(options.inhibitor === undefined ? {} : { inhibitor: options.inhibitor }),
  })
  /**
   * This machine as the Host panel reads it, sampled only when the coordinator asks (`ReadHost`). A worker boots no
   * kernel, so nothing here is attributed to a supervised process or an agent CLI; the worker's own runs still are.
   */
  const hostSpawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const hostSampler = yield* makeSampler({
    spawner: hostSpawner,
    fs,
    platform: host.platform,
    hostname: host.hostname,
    selfPid: host.pid,
    home: Effect.succeed(null),
    diskPath: options.homeDirectory,
    intervalMs: 1000,
    historySize: 120,
    supervised: Effect.succeed([]),
    harnesses: Effect.succeed([]),
  })
  /** The light reading an open Fleet panel asks for every few seconds: it lists no process. */
  const hostStatusReading = yield* makeStatusSampler({ host, spawner: hostSpawner, fs, diskPath: options.homeDirectory, intervalMs: 1000 })
  const onTools = <A, E>(
    use: (places: HostToolPlaces) => Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>,
  ): Effect.Effect<A, E> =>
    host.env.pipe(
      Effect.flatMap(env => use(options.toolPlaces ?? HostToolsRead.places(env, 'system'))),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, hostSpawner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    )
  const updateTool = (ask: ToolUpdateAsk) => onTools(places => HostToolsRead.update({ host, places, tool: ask.tool, command: ask.command, here: ask.here }))
  const answerHost = (ask: HostAsk): Effect.Effect<HostAnswer> => {
    if (ask._tag === 'Status') return Effect.map(hostStatusReading, status => ({ _tag: 'Status', status }))
    if (ask._tag === 'Tools')
      return Effect.map(
        onTools(places => HostToolsRead.read({ host, places, here: ask.here })),
        answer => ({ _tag: 'Tools' as const, ...answer }),
      )

    return Effect.map(hostSampler.current, reading =>
      ask._tag === 'Metrics' ? { _tag: 'Metrics', metrics: reading.metrics } : { _tag: 'Processes', processes: listProcesses(reading, ask.input, 'notrecode') },
    )
  }
  const cacheLimits = {
    maxBytes: options.cache?.maxBytes ?? defaultWorkerCacheLimits.maxBytes,
    maxRuns: options.cache?.maxRuns ?? defaultWorkerCacheLimits.maxRuns,
  }
  yield* pruneWorkerCache({ blobDirectory, runDirectory, limits: cacheLimits, pruneBlobs: !sharedBlobCache }).pipe(Effect.mapError(toWorkerError))
  const cached = new Set((yield* fs.readDirectory(blobDirectory).pipe(Effect.mapError(toWorkerError))).filter(name => !name.startsWith('.')))
  const manifests = new Map<string, ReadonlyArray<FileEntry>>()
  /** Snapshots between `Prepare` and the final `Blobs`: a cache pass must not delete a blob one of them is about to need. */
  const syncing = new Set<string>()
  /**
   * Absent when every run directory is kept for debugging (a folder that is reset would hide what a run left), and when
   * the old folders cannot be removed: such a worker does not advertise `keepsFolders` and gets a new copy per command.
   */
  const kept =
    options.keepRunDirectories === true
      ? undefined
      : (options.keptFolders ??
        Option.getOrUndefined(yield* Effect.option(KeptFolders.make({ homeDirectory: options.homeDirectory, blobDirectory, probe: options.probe }))))
  /** Snapshots whose run directory is materialized but no run has started in it yet: only this record keeps it on disk. */
  const materialized = new Set<string>()

  /** Long-lived processes the host places here, under this machine's own detached supervisor. */
  const processes = yield* makeWorkerProcesses({ homeDirectory: options.homeDirectory }).pipe(Effect.mapError(toWorkerError))
  // Before the dial: what an earlier session left unsettled is stopped even while the coordinator is away.
  const notrecode =
    options.notrecode === undefined
      ? undefined
      : yield* makeWorkerNotrecode({ homeDirectory: options.homeDirectory, command: options.notrecode, processes }).pipe(Effect.mapError(toWorkerError))

  const socket = yield* Socket.makeWebSocket(options.url)
  const { pull } = yield* socket.reader.pipe(Effect.mapError(error => dialFailed(options.url, error.message)))
  const writer = yield* socket.writer
  // audit-justified unbounded-queue: the coordinator waits for each reply (Ready, ShardDone, CommandDone), so few frames are in flight; the socket reader must not drop one
  const inbox = yield* Queue.unbounded<CoordinatorMessage>()
  /**
   * A frame this worker cannot decode ends the session: skipping it would leave whoever waits for it (a sync waiting on
   * its `Blobs`) waiting forever. The connection closes with `unreadableFrameCloseCode` and the error names the frame's tag and size, never its
   * content, which may be a file or a secret.
   */
  const unreadable = (unread: UnreadableFrame) =>
    Effect.andThen(
      writer.write(new Socket.CloseEvent(unreadableFrameCloseCode, `unreadable ${unread.frame}`)).pipe(Effect.ignore),
      new WorkerError({
        message: `${unread.message} from the coordinator at ${options.url}`,
        hint: 'This worker and the coordinator disagree on a fleet frame: update NOTREcode on both (notre upgrade) to the same build, then run notre worker join again.',
      }),
    )
  /**
   * Reads coordinator frames into `inbox` until the socket ends; a close fails this with the `SocketError` that carries it,
   * a frame that does not decode with a `WorkerError`.
   */
  const pump = pull.pipe(
    // In order, one at a time: a content frame inflates off the event loop, and the frames after it must not overtake it.
    Effect.flatMap(frames =>
      Effect.forEach(
        frames,
        frame =>
          Effect.flatMap(decodeInbound(frame), decoded =>
            Result.isSuccess(decoded) ? Effect.sync(() => Queue.offerUnsafe(inbox, decoded.success)) : unreadable(decoded.failure),
          ),
        { discard: true },
      ),
    ),
    Effect.forever,
  )
  /**
   * Before `Welcome` every socket end is the same thing: nothing greeted this worker, so `joinWorker` may dial again. A
   * frame it cannot decode is not an end of that kind, and fails the join.
   */
  // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- the caller reports this end as CoordinatorUnreachable, as before
  const receive = pump.pipe(Effect.catchTag('SocketError', () => Effect.void))
  // One frame at a time: a content frame deflates off the event loop, and a frame sent after it must not overtake it.
  const sending = yield* Semaphore.make(1)
  const send = (message: WorkerMessage) =>
    sending.withPermit(Effect.flatMap(encodeOutbound(message), frame => writer.write(frame))).pipe(Effect.mapError(toWorkerError))

  /**
   * The latest reading of this machine: sampled before the join, so the coordinator can refuse work from the first
   * frame, then every `probeEveryMs` and carried on each heartbeat. A probe that answers nothing leaves `None`, which
   * the coordinator admits: refusing a machine it cannot measure would take the fleet down with the measurement.
   */
  const reading = yield* Ref.make(Option.none<HostReading>())
  const sample = (options.probe ?? HostReadings.live(options.homeDirectory)).pipe(
    Effect.flatMap(next => Ref.set(reading, next)),
    Effect.withSpan('fleet worker host reading'),
  )
  yield* sample
  const reported = Effect.map(Ref.get(reading), Option.getOrUndefined)
  const joined = yield* reported
  /**
   * This session's sealing key: made here, kept only in this process's memory, and gone with the session. A run's
   * secrets are sealed to its public half, so neither the wire nor the coordinator ever carries a value it can read.
   */
  const sealing = yield* Effect.gen(function* () {
    const privateRaw = yield* (yield* SecureRandom.SecureRandom).randomBytes(32)
    const privateKey = yield* KeyAgreement.privateKey(KeyAgreement.x25519, privateRaw)
    const publicKey = yield* (yield* KeyAgreement.KeyAgreement).publicKeyOf(privateKey)
    const publicRaw = yield* KeyAgreement.toBytes(publicKey)

    return { privateKey: Base64Url.encode(privateRaw), publicKey: Base64Url.encode(publicRaw) }
  }).pipe(Effect.provide(DropCryptoLayer), Effect.orDie)
  yield* send({
    _tag: 'Hello',
    token: options.token,
    workerId: options.workerId,
    capabilities: {
      cpus: navigator.hardwareConcurrency,
      slots: options.slots ?? 1,
      tools: [...(options.tools ?? ['node'])],
      platform: host.platform,
      arch: host.arch,
      streams: true,
      readsHost: true,
      readsStatus: true,
      readsTools: true,
      processes: true,
      tunnels: true,
      ...(kept === undefined ? {} : { keepsFolders: true }),
      ...(notrecode === undefined ? {} : { startsNotrecode: true }),
      sealKey: sealing.publicKey,
      ...(options.labels === undefined || options.labels.length === 0 ? {} : { labels: [...options.labels] }),
    },
    cachedBlobs: [...cached],
    wireVersions: [...fleetWireVersions],
    ...(joined === undefined ? undefined : { reading: joined }),
  })
  const welcome = yield* Effect.raceFirst(
    Queue.take(inbox),
    Effect.andThen(receive, Effect.fail(new CoordinatorUnreachable({ message: `coordinator at ${options.url} closed the connection before Welcome` }))),
  )
  if (welcome._tag === 'Denied')
    return yield* new EnrollmentDenied({
      reason: welcome.reason,
      /*
       * Two refusals, two next steps. No common wire version is fixed by upgrading one side, and the coordinator settles the
       * version before it spends the token, so the same enrollment still works: sending the operator after a fresh token
       * would have them re-enroll a machine whose only problem is an older build. Every other denial — an unknown, expired
       * or already spent token, an id a live worker holds — needs the fresh one `fleet.enroll` issues.
       */
      hint: welcome.reason.startsWith(noCommonWireVersionPrefix)
        ? `Update NOTREcode on this machine (notre upgrade), or on the coordinator, so both speak a common fleet protocol version, then run notre worker join ${options.url} again with the same token: a version refusal does not spend an enrollment.`
        : `Ask the coordinator for a fresh token (notre fleet enroll --worker-id ${options.workerId}), then run notre worker join ${options.url} --token <token> --id ${options.workerId}.`,
    })
  if (welcome._tag !== 'Welcome') return yield* new WorkerError({ message: `expected Welcome, got ${welcome._tag}` })
  /*
   * The coordinator names the wire version this session speaks; a coordinator from before the handshake names none, and
   * speaks version 1. A version this worker cannot read is a refusal before `onJoined`: a caller waiting for the ready
   * signal never hears of a session that would then misread every frame.
   */
  const wireVersion = welcome.wireVersion ?? legacyFleetWireVersion
  if (!speaksFleetWireVersion(wireVersion))
    return yield* new WorkerError({
      message: `the coordinator chose fleet protocol version ${wireVersion}, which this worker does not speak (it speaks ${fleetWireVersions.join(', ')})`,
      hint: 'Update NOTREcode on this machine (notre upgrade), or on the coordinator, so both speak a common version, then run notre worker join again.',
    })
  if (options.onWelcome !== undefined) yield* options.onWelcome(welcome)
  /**
   * The reap runs once enrollment answered and before this session is ready for work: what the last epoch left on this
   * machine is gone before this one executes anything. The pass is bounded (50 records) and holds the machine awake for
   * its length, because stopping processes and deleting roots is real work. A pass that could not finish says so and
   * leaves the record; it never reports a machine clean that a person still has to look at.
   */
  const report = yield* WorkerHold.hold(keepAwake, WorkerHold.reapWork(options.workerId))(cleanup.reconcile()).pipe(Effect.mapError(toWorkerError))
  if (options.onReconcile !== undefined) yield* options.onReconcile(report)
  /**
   * Only a drained pass admits a frame. `pending` means visits are left or an unreachable source never acknowledged,
   * and `blocked` means a record could not be proven: either way this machine still holds something the epoch before it
   * acquired, so the session ends here — before `onJoined`, before the heartbeat and dispatch fibers, before the first
   * frame is served — with the report and the step that clears it. A coordinator that queued a request on this
   * connection finds it closed, which fails it; executing it would run work on a machine nobody proved clean.
   */
  if (report.state !== 'drained') {
    const unresolved = report.receipts.filter(receipt => receipt.state === 'pending' || receipt.state === 'refused')
    return yield* new WorkerError({
      message: `the clean-up pass that opens epoch ${report.epoch} on ${options.homeDirectory} is ${report.state}, so this worker serves nothing until what the last epoch left is proven gone: ${unresolved.map(receipt => `${receipt.id} (${receipt.message})`).join(' ')}`,
      hint: `Clear what the report names in ${options.homeDirectory}/cleanup/ledger.json (stop the pid it names, or move the path it could not prove aside), then run notre worker join again: a worker only serves a home it proved drained.`,
    })
  }
  if (options.onJoined !== undefined) yield* options.onJoined
  yield* Effect.forkScoped(
    Effect.flatMap(reported, current => send({ _tag: 'Heartbeat', ...(current === undefined ? undefined : { reading: current }) })).pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced(welcome.heartbeatMs)),
    ),
  )
  // The reading is re-sampled on its own slower clock: a `df` on every heartbeat is a probe per second for one number.
  yield* Effect.forkScoped(sample.pipe(Effect.ignore, Effect.repeat(Schedule.spaced(options.probeEveryMs ?? 30_000))))

  const materialize = Effect.fn('worker materialize')(function* (input: {
    readonly snapshotId: string
    readonly manifest: ReadonlyArray<FileEntry>
    /** The run directory to fill: `runs/<snapshotId>` for a synced snapshot, `runs/<snapshotId>.<requestId>` for a stream. */
    readonly directory: string
  }) {
    // The name to record is the run directory's own: a stream's private copy is one more run directory of the same kind.
    const name = path.basename(input.directory)
    // An empty workspace is a valid snapshot: its run directory still has to exist, or a command in it fails to start.
    yield* fs.makeDirectory(input.directory, { recursive: true }).pipe(Effect.mapError(toWorkerError))
    // Recorded under this epoch so a daemon that dies with the run still in flight is reaped by the next one; a run
    // directory the caller asked to keep is not recorded, because keeping it is the point.
    if (options.keepRunDirectories !== true)
      yield* cleanup
        .acquire({ kind: 'root', key: `runs/${name}`, title: `the run folder ${name}`, path: input.directory })
        .pipe(Effect.mapError(toWorkerError))
    // No run started in it yet, so a cache pass would see an unheld directory and delete it under the coming run.
    materialized.add(name)
    yield* Effect.forEach(
      input.manifest,
      entry => {
        const target = resolveInside(input.directory, entry.path)
        if (target === undefined) return Effect.fail(new WorkerError({ message: `manifest path ${entry.path} escapes the run folder` }))
        return fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(
          // Copied, not linked: a program that writes a file in place would otherwise rewrite the content-addressed blob
          // it was materialized from, and every later run of that hash would start from a workspace that was edited here.
          Effect.andThen(fs.copyFile(path.join(blobDirectory, entry.hash), target)),
          Effect.catchIf(
            error => error.reason._tag === 'AlreadyExists',
            () => Effect.void,
          ),
          // The copy takes the private blob's 0600; a file the snapshot marks runnable gets its execute bits back.
          Effect.andThen(entry.executable === true ? fs.chmod(target, 0o755) : Effect.void),
          Effect.mapError(toWorkerError),
        )
      },
      { concurrency: 16, discard: true },
    )
  })

  const commandDirectory = (snapshotId: string, cwd: string) => resolveInside(path.join(runDirectory, snapshotId), cwd)

  /** Caps on the patch a run sends back: past them the list is cut and says so, so an apply is never silently partial. */
  const changedLimits = { files: 200, bytes: 2 * 1024 * 1024 }

  /** The cap on one `collect` file: a report, never a payload, so a path past it comes back as null. */
  const collectedBytesLimit = 1024 * 1024

  /** Every file in a materialized snapshot, `/`-separated, skipping the names a snapshot never carries either. */
  const listRunFiles = Effect.fn('worker list-run-files')(function* (directory: string, excluded: ReadonlySet<string>) {
    const walk = (relative: string): Effect.Effect<ReadonlyArray<string>, WorkerError> =>
      fs.readDirectoryEntries(relative === '' ? directory : path.join(directory, relative)).pipe(
        Effect.mapError(toWorkerError),
        Effect.flatMap(entries =>
          Effect.forEach(
            entries,
            entry => {
              const child = relative === '' ? entry.name : `${relative}/${entry.name}`
              // A collected path is the caller's own file, read once and sent back as `Collected`: never an edit to apply.
              if (relative === '' && excluded.has(entry.name)) return Effect.succeed<ReadonlyArray<string>>([])
              if (entry.type === 'Directory') return deniedDirectory(entry.name) ? Effect.succeed<ReadonlyArray<string>>([]) : walk(child)
              return Effect.succeed(entry.type === 'File' && !deniedFile(entry.name) ? [child] : [])
            },
            { concurrency: 16 },
          ),
        ),
        Effect.map(nested => nested.flat()),
      )
    return yield* walk('')
  })

  /**
   * What the program changed in its snapshot, compared with the manifest it was materialized from: new content for a
   * path that is new or whose hash moved, `null` for a path it deleted. Unchanged files are not read into the frame.
   * `excluded` holds the top directories a `collect` list asked for, which the caller already has.
   */
  const reportChanges = Effect.fn('worker report-changes')(function* (snapshotId: string, requestId: string, directory: string, excluded: ReadonlySet<string>) {
    const manifest = manifests.get(snapshotId)
    if (manifest === undefined) return
    const known = new Map(manifest.map(entry => [entry.path, entry.hash]))
    const paths = yield* listRunFiles(directory, excluded)
    const present = new Set(paths)
    const current = yield* Effect.forEach(
      paths,
      relative =>
        Effect.flatMap(fs.readFile(path.join(directory, relative)).pipe(Effect.mapError(toWorkerError)), content =>
          Effect.map(digest.digestHex(Digest.sha256, content), hash => ({ path: relative, hash, content })),
        ),
      { concurrency: 16 },
    )
    const files: Array<ChangedFile> = current.filter(file => known.get(file.path) !== file.hash).map(file => ({ path: file.path, content: file.content }))
    // A path the run no longer has was deleted by the program: the caller's copy goes too, unless this side changed it.
    for (const [relative] of known) if (!present.has(relative)) files.push({ path: relative, content: null })
    if (files.length === 0) return
    files.sort((left, right) => left.path.localeCompare(right.path))
    let bytes = 0
    let counted = 0
    for (const file of files) {
      if (counted >= changedLimits.files) break
      bytes += file.content?.byteLength ?? 0
      if (bytes > changedLimits.bytes && counted > 0) break
      counted += 1
    }
    const sent = files.slice(0, counted)
    yield* send({ _tag: 'Changed', requestId, files: sent, truncated: sent.length < files.length })
    yield* Effect.annotateCurrentSpan({ files: sent.length, bytes })
  })

  /**
   * A run's materialized snapshot is a copy of the coordinator's workspace: it must not stay once the run ends. Commands
   * and streams that share a snapshot directory are counted, so the last one deletes it; a `tests.run` releases the
   * snapshot through a `Release` frame, deleted once its last shard ends.
   */
  const activeRuns = new Map<string, number>()
  const cleanupPending = new Set<string>()
  const removeRunDirectory = (snapshotId: string): Effect.Effect<void, WorkerError> =>
    Effect.gen(function* () {
      const directory = resolveInside(runDirectory, snapshotId)
      if (directory === undefined)
        return yield* new WorkerError({
          message: `snapshot id ${snapshotId} escapes the worker's run folder`,
          hint: 'Re-sync the snapshot and retry; a snapshot id is the content hash of its manifest.',
        })
      yield* fs.remove(directory, { recursive: true, force: true }).pipe(
        Effect.mapError(
          error =>
            new WorkerError({
              message: `the run folder for ${snapshotId} could not be deleted: ${error.message}`,
              hint: 'Check that the worker home is writable, or start the worker with --keep-run-folders to keep it on purpose.',
            }),
        ),
      )
      // The record goes with the directory it proved: a reap has nothing left to look for, and the ledger stays bounded.
      yield* cleanup.release(`root:runs/${snapshotId}`).pipe(Effect.mapError(toWorkerError))
      materialized.delete(snapshotId)
      cleanupPending.delete(snapshotId)
    })
  /** Deletes an idle snapshot now, or after the last running shard ends (the coordinator released it mid-shard). */
  const requestCleanup = (snapshotId: string): Effect.Effect<void, WorkerError> =>
    Effect.gen(function* () {
      if (options.keepRunDirectories === true) return
      // A sync is still writing this snapshot's shared directory, or a run holds it: the last one to finish cleans it.
      if ((activeRuns.get(snapshotId) ?? 0) > 0 || syncing.has(snapshotId)) {
        cleanupPending.add(snapshotId)
        return
      }
      yield* removeRunDirectory(snapshotId)
    })
  /** A clean-up's request: only a directory nothing uses goes, and the pictures its run made are moved aside first. */
  const cleanUpIdle = (snapshotId: string) =>
    Effect.gen(function* () {
      if (options.keepRunDirectories === true || (activeRuns.get(snapshotId) ?? 0) > 0 || syncing.has(snapshotId)) return
      const target = resolveInside(runDirectory, snapshotId)
      if (target !== undefined)
        yield* KeptPictures.rescue({ home: options.homeDirectory, target, blobDirectory }).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.mapError(toWorkerError),
        )
      yield* removeRunDirectory(snapshotId)
    })
  const beginRun = (snapshotId: string) =>
    Effect.sync(() => {
      activeRuns.set(snapshotId, (activeRuns.get(snapshotId) ?? 0) + 1)
      // A run holds the directory from here on: `activeRuns` is what a cache pass reads, not the materialized record.
      materialized.delete(snapshotId)
    })
  const endRun = (snapshotId: string, remove: boolean): Effect.Effect<void, WorkerError> =>
    Effect.gen(function* () {
      const remaining = (activeRuns.get(snapshotId) ?? 1) - 1
      const pending = cleanupPending.has(snapshotId)
      if (remaining > 0) {
        activeRuns.set(snapshotId, remaining)
        if (remove && options.keepRunDirectories !== true) cleanupPending.add(snapshotId)
        return
      }
      activeRuns.delete(snapshotId)
      cleanupPending.delete(snapshotId)
      if (options.keepRunDirectories === true || (!remove && !pending)) return
      yield* removeRunDirectory(snapshotId)
    })

  /**
   * A run directory the worker could not delete is the worker's own cleanup problem, never the run's answer: the program
   * already ended and its exit was read. It is reported on that run's stderr and left for the next cache pass, because a
   * failure here used to fail the whole frame and the coordinator re-ran the shard (for `test:remote -- typecheck`, that
   * meant the typecheck ran on the M4 after the worker had already answered — 2026-12-14).
   */
  const noteCleanup = (requestId: string, error: WorkerError) =>
    send({ _tag: 'Output', requestId, stream: 'stderr', text: `[worker] ${error.message}; the next cache pass retries\n` }).pipe(Effect.ignore)

  /** How many run directories one cache report lists: enough to see what a worker holds, never a whole disk. */
  const cacheReportRuns = 200

  /**
   * One cache pass during the session. The start-time prune ran once, so a daemon that lives for days would grow past its
   * bounds until it restarted. A pass is skipped while a sync is in flight — a blob must not vanish between the `Need`
   * that named it and the `Blobs` that carries it — never removes a run directory a run holds or is about to use, and
   * tells the coordinator what it dropped, so that side's estimate follows this worker's own cache.
   */
  const cachePass = Effect.fn('fleet worker cache gc')(function* () {
    if (kept !== undefined) yield* kept.prune
    if (syncing.size > 0) return
    const pass = yield* pruneWorkerCache({
      blobDirectory,
      runDirectory,
      limits: cacheLimits,
      keep: new Set([...activeRuns.keys(), ...materialized]),
      pruneBlobs: !sharedBlobCache,
    }).pipe(Effect.mapError(toWorkerError))
    // The worker's cache is the truth: a hash it removed is not cached here, so a later `Need` asks for it again.
    for (const hash of pass.removedBlobs) cached.delete(hash)
    yield* send({
      _tag: 'CacheReport',
      removedBlobs: [...pass.removedBlobs],
      runs: pass.runs.slice(0, cacheReportRuns).map(run => ({ ...run, active: activeRuns.has(run.snapshotId) })),
    })
    yield* Effect.annotateCurrentSpan({ removedBlobs: pass.removedBlobs.length, runs: pass.runs.length })
  })

  const gcIntervalMs = options.cache?.gcIntervalMs ?? defaultWorkerCacheGcIntervalMs
  // A pass that fails leaves the cache as it was and the session serving frames: the next tick tries again.
  if (gcIntervalMs > 0) yield* Effect.forkScoped(cachePass().pipe(Effect.ignore, Effect.repeat(Schedule.spaced(gcIntervalMs))))
  /**
   * The files a `RunStream` named in its `collect` list, read under the run directory after the program ended: a path
   * that is missing, not a file, or past the cap comes back as null. A report nobody wrote is an answer, not a failure.
   */
  const collectFiles = (root: string, paths: ReadonlyArray<string>) =>
    Effect.forEach(paths, relative => {
      const target = resolveInside(root, relative)
      if (target === undefined) return Effect.succeed<CollectedFile>({ path: relative, content: null })
      return fs.readFile(target).pipe(
        Effect.map((content): CollectedFile => ({
          path: relative,
          content: content.byteLength > collectedBytesLimit ? null : new TextDecoder().decode(content),
        })),
        Effect.orElseSucceed((): CollectedFile => ({ path: relative, content: null })),
      )
    })

  /**
   * The credit each running `RunStream` has left, by request id. A `Credit` only ever answers `Output` this worker sent,
   * so its gate is registered before it can arrive; one for a stream that ended finds nothing and is dropped.
   */
  const credits = new Map<string, CreditGate>()

  /**
   * One `RunStream` program in `ownDirectory`, the private copy of its snapshot: streams its output, then answers its
   * exit, or sends `Failed` and answers nothing. An opt-in `setup` program runs once in the same snapshot first, with the
   * same environment and timeout: a snapshot carries no `node_modules`, so a turn that needs its dependencies installs
   * them here.
   */
  const streamProgram = (
    ownDirectory: string,
    message: Extract<CoordinatorMessage, { _tag: 'RunStream' }>,
  ): Effect.Effect<
    { readonly exitCode: number | null; readonly timedOut: boolean } | undefined,
    WorkerError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
  > =>
    Effect.gen(function* () {
      const requestId = message.requestId
      const directory = resolveInside(ownDirectory, message.cwd)
      if (directory === undefined) {
        yield* send({ _tag: 'Failed', requestId, message: `cwd ${message.cwd} is outside the workspace snapshot; use a relative path inside it` })
        return undefined
      }
      const opened = yield* Effect.result(
        Effect.forEach(message.secrets ?? [], each =>
          Effect.map(openEnvelope({ privateKey: sealing.privateKey, envelope: each.envelope }), bytes => ({
            name: each.env,
            value: new TextDecoder().decode(bytes),
          })),
        ).pipe(Effect.provide(DropCryptoLayer)),
      )
      if (opened._tag === 'Failure') {
        yield* send({ _tag: 'Failed', requestId, message: `could not open the run's secrets: ${opened.failure.message}` })
        return undefined
      }
      const secrets = opened.success
      const secretEnv = Record.fromEntries(secrets.map(each => [each.name, Redacted.make(each.value)]))
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const gate = makeCreditGate(message.credit)
      credits.set(requestId, gate)
      yield* Effect.addFinalizer(() => Effect.sync(() => credits.delete(requestId)))
      const forward = (stream: Stream.Stream<Uint8Array, unknown>, name: 'stdout' | 'stderr') => {
        const masker = makeMasker(secrets)
        // Waiting for credit stops this stream's pull, so the pipe fills and the program blocks on its own write: the
        // caller's pace reaches the program without this worker holding what it wrote.
        const emit = (text: string) => (text === '' ? Effect.void : Effect.andThen(gate.take, send({ _tag: 'Output', requestId, stream: name, text })))

        return stream.pipe(
          Stream.decodeText(),
          Stream.runForEach(text => emit(masker.push(text))),
          Effect.andThen(Effect.suspend(() => emit(masker.flush()))),
          Effect.ignore,
        )
      }
      /**
       * One program in this snapshot: its output forwarded under `stdoutAs`, then its exit. Writing stdin and draining
       * both pipes concurrently keeps a program that writes before it reads from filling a pipe.
       */
      const runOne = (launch: StreamProgram) =>
        Effect.gen(function* () {
          const input = launch.stdin === null ? null : Stream.make(new TextEncoder().encode(launch.stdin))
          const spawned = yield* Effect.result(
            spawner.spawn(
              ChildProcess.make(launch.binary, launch.args, {
                cwd: directory,
                env: launch.env,
                extendEnv: launch.extendEnv,
                stdin: input === null ? 'ignore' : launch.keepStdinOpen === true ? { stream: input, endOnDone: false } : 'pipe',
                stdout: 'pipe',
                stderr: 'pipe',
                forceKillAfter: '1 second',
              }),
            ),
          )
          if (spawned._tag === 'Failure') return { started: false as const, why: spawned.failure.message }
          const handle = spawned.success
          const finished = Effect.all(
            [
              Effect.result(handle.exitCode),
              forward(handle.stdout, launch.stdoutAs),
              forward(handle.stderr, 'stderr'),
              input === null || launch.keepStdinOpen === true ? Effect.void : Stream.run(input, handle.stdin).pipe(Effect.ignore),
            ],
            { concurrency: 'unbounded' },
          )
          const completed =
            message.timeoutMs === undefined ? Option.some(yield* finished) : yield* Effect.timeoutOption(finished, Duration.millis(message.timeoutMs))

          return {
            started: true as const,
            ...Option.match(completed, {
              onNone: () => ({ exitCode: null, timedOut: true }),
              onSome: ([exited]) => ({ exitCode: exited._tag === 'Success' ? Number(exited.success) : null, timedOut: false }),
            }),
          }
        })
      const setup = message.setup
      // The private Claude selector is this worker's marker, never a child variable: `setup` loses it, and only the
      // final program may be launched through the binding it names.
      const selector = message.env[WorkerClaudeProfile.selector] ?? undefined
      // PWD too: a program that reads it instead of its own cwd (opencode does) would otherwise start in the worker's
      // own directory, not in the snapshot this run was materialized into.
      const requested = Record.map(Record.remove(message.env, WorkerClaudeProfile.selector), value => value ?? undefined)
      const plain = (): StreamProgram => ({
        binary: message.binary,
        args: message.args,
        stdin: message.stdin,
        keepStdinOpen: message.keepStdinOpen,
        stdoutAs: 'stdout',
        env: { ...requested, PWD: directory, ...secretEnv },
        extendEnv: true,
      })
      if (setup !== undefined && setup.length > 0) {
        const [head, ...rest] = setup
        if (head !== undefined) {
          const argv = setup.join(' ')
          // Its stdout is stderr too: it installs dependencies, it does not answer the turn.
          const ran = yield* runOne({ binary: head, args: rest, stdin: null, stdoutAs: 'stderr', env: { ...requested, PWD: directory }, extendEnv: true })
          if (!ran.started) {
            yield* send({ _tag: 'Failed', requestId, message: `could not start setup ${argv}: ${ran.why}` })
            return undefined
          }
          if (ran.timedOut) {
            yield* send({ _tag: 'Failed', requestId, message: `setup ${argv} was killed after ${message.timeoutMs ?? 0}ms` })
            return undefined
          }
          if (ran.exitCode !== 0) {
            yield* send({ _tag: 'Failed', requestId, message: `setup ${argv} exited ${ran.exitCode ?? 'a signal'}` })
            return undefined
          }
        }
      }
      /**
       * A run that names an approved Claude account is launched from this worker's own binding: its CLI, its profile
       * home and its token, in an environment built here and never from the coordinator's. A binding that does not hold
       * is a start failure with the step that fixes it, never a fallback to a credential this worker inherited.
       */
      const launch = yield* Effect.result(
        Effect.gen(function* () {
          if (selector === undefined) return plain()
          const resolved = yield* WorkerClaudeProfile.resolveLaunch({
            homeDirectory: options.homeDirectory,
            selector,
            binary: message.binary,
            args: message.args,
            environment: yield* WorkerClaudeProfile.trustedEnvironment,
          })

          return { ...plain(), binary: resolved.binary, args: resolved.args, env: { ...resolved.env, ...secretEnv }, extendEnv: false }
        }),
      )
      if (launch._tag === 'Failure') {
        yield* send({ _tag: 'Failed', requestId, message: `could not start ${message.binary}: ${launch.failure.message}; ${launch.failure.hint}` })
        return undefined
      }
      const program = yield* runOne(launch.success)
      if (!program.started) {
        yield* send({ _tag: 'Failed', requestId, message: `could not start ${launch.success.binary}: ${program.why}` })
        return undefined
      }
      const outcome = { exitCode: program.exitCode, timedOut: program.timedOut }
      const collect = message.collect ?? []
      // The named files go back before the patch, while the run directory still exists here: the caller saves them
      // before the edits land. A program the timeout killed may still be writing, so it collects nothing.
      if (!outcome.timedOut && collect.length > 0) {
        const files = yield* collectFiles(ownDirectory, collect)
        yield* send({ _tag: 'Collected', requestId, files })
        yield* Effect.annotateCurrentSpan({ collected: files.filter(file => file.content !== null).length })
      }
      // The program's edits go back before its exit, while the run directory still exists here. A program the timeout
      // killed may still be writing, so only a run that ended on its own reports what it changed.
      if (!outcome.timedOut) {
        // A collected path is the caller's own file: its top directory is never part of the patch.
        const excluded = new Set(collect.map(relative => relative.split('/')[0] ?? relative))
        yield* reportChanges(message.snapshotId, requestId, ownDirectory, excluded)
      }

      return outcome
    })

  const workspaces = yield* makeWorkspaceWorker({ homeDirectory: options.homeDirectory })
  /** Worker ports the host reaches over this session (a portal on a dev server running here). */
  const tunnels = yield* makeWorkerTunnels(send)
  const tunnelFrame = (message: Extract<CoordinatorMessage, { _tag: 'TunnelOpen' | 'TunnelData' | 'TunnelClose' }>) =>
    message._tag === 'TunnelOpen'
      ? tunnels.open(message.tunnelId, message.port, message.credit)
      : message._tag === 'TunnelData'
        ? tunnels.data(message.tunnelId, message.data)
        : tunnels.close(message.tunnelId)

  /** Checks each blob against its hash and adds it to the cache. */
  const storeBlobs = (requestId: string, blobs: Extract<CoordinatorMessage, { _tag: 'Blobs' }>['blobs']) =>
    Effect.gen(function* () {
      const hashed = yield* Effect.forEach(blobs, blob => Effect.map(digest.digestHex(Digest.sha256, blob.content), hash => ({ blob, hash })), {
        concurrency: 16,
      })
      const first = hashed.find(entry => entry.hash !== entry.blob.hash)
      if (first !== undefined) return yield* new WorkerError({ message: `blob ${first.blob.hash} does not match its hash` })
      yield* Effect.forEach(
        blobs,
        blob => {
          const target = path.join(blobDirectory, blob.hash)
          // Atomic rename: a concurrent session reading the same content-addressed blob never sees a partial write.
          const pending = path.join(blobDirectory, `.${blob.hash}.${requestId}.tmp`)
          return fs.writeFile(pending, blob.content).pipe(
            Effect.andThen(fs.rename(pending, target)),
            Effect.onError(() => fs.remove(pending, { force: true }).pipe(Effect.ignore)),
          )
        },
        { concurrency: 16, discard: true },
      )
      for (const blob of blobs) cached.add(blob.hash)
    }).pipe(Effect.catchTag('PlatformError', error => Effect.fail(toWorkerError(error))))

  /** Ends a snapshot's sync: a cache pass may drop its blobs again, and a cleanup asked for meanwhile runs now. */
  const endSync = (snapshotId: string) =>
    Effect.suspend(() => {
      syncing.delete(snapshotId)
      return cleanupPending.has(snapshotId) ? requestCleanup(snapshotId).pipe(Effect.ignore) : Effect.void
    })

  /** One `fleet.run` command under `directory`, answered with what the caller reads. */
  const commandIn = (directory: string, message: { readonly command: string; readonly cwd: string; readonly timeoutMs?: number | undefined }) =>
    runProcess({ command: message.command, directory, shell: true, timeoutMs: message.timeoutMs, outputLimit: commandOutputLimit }).pipe(
      Effect.map((outcome): CommandResult => ({
        command: message.command,
        cwd: message.cwd,
        status: outcome.status,
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        durationMs: outcome.durationMs,
        ranOn: options.workerId,
      })),
    )

  const outsideSnapshot = (cwd: string) => `cwd ${cwd} is outside the workspace snapshot; use a relative path inside it`

  const runKept = (message: Extract<CoordinatorMessage, { _tag: 'RunKept' }>) =>
    Effect.gen(function* () {
      const refuse = (reason: 'unknown' | 'unavailable') => send({ _tag: 'KeptRefused', requestId: message.requestId, reason })
      // A whole snapshot has been syncing since its `Prepare`; a difference starts here, under a name of its own.
      const sync = message.base === undefined ? message.snapshotId : `kept.${message.requestId}`
      let open = true
      const settled = Effect.suspend(() => {
        if (!open) return Effect.void
        open = false
        return endSync(sync)
      })

      yield* Effect.gen(function* () {
        if (kept === undefined) return yield* refuse('unavailable')
        const cwd = message.cwd
        if (resolveInside(runDirectory, cwd) === undefined) return yield* send({ _tag: 'Failed', requestId: message.requestId, message: outsideSnapshot(cwd) })
        syncing.add(sync)
        yield* storeBlobs(message.requestId, message.blobs)
        const manifest = message.base === undefined ? manifests.get(message.snapshotId) : message.changed
        if (manifest === undefined || manifest.some(entry => !cached.has(entry.hash))) return yield* refuse('unknown')
        const target: KeptTarget =
          message.base === undefined
            ? { _tag: 'Whole', snapshotId: message.snapshotId, manifest }
            : { _tag: 'Difference', snapshotId: message.snapshotId, base: message.base, changed: manifest, removed: message.removed ?? [] }
        const refused = yield* kept
          .use({
            folder: message.folder,
            target,
            settled,
            program: directory => commandIn(path.join(directory, cwd), message),
            answer: result => send({ _tag: 'CommandDone', requestId: message.requestId, result }),
          })
          .pipe(Effect.catchTag('KeptFolderError', error => Effect.fail(new WorkerError({ message: `${error.message}. ${error.hint}` }))))
        if (Option.isSome(refused)) yield* refuse(refused.value)
      }).pipe(Effect.ensuring(settled))
    })

  const handleFrame = (
    message: CoordinatorMessage,
  ): Effect.Effect<void, WorkerError | WorkspaceRefusal, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> => {
    return Match.valueTags(message, {
      Prepare: message =>
        Effect.suspend(() => {
          manifests.set(message.snapshotId, message.manifest)
          // From here until the final batch materializes, this snapshot's blobs must stay on disk: the `Need` below names
          // what is missing, and a pass that ran in between would delete what the next `Blobs` frame is about to need.
          syncing.add(message.snapshotId)
          const missing = [...new Set(message.manifest.map(entry => entry.hash))].filter(hash => !cached.has(hash))
          return send({ _tag: 'Need', requestId: message.requestId, missing })
        }),
      Blobs: message =>
        Effect.gen(function* () {
          const manifest = manifests.get(message.snapshotId)
          if (manifest === undefined) return yield* new WorkerError({ message: `Blobs for unknown snapshot ${message.snapshotId}; send Prepare first` })
          yield* storeBlobs(message.requestId, message.blobs)
          // A batch that is not the last one stores its blobs and answers at once: materializing there would keep this
          // daemon busy — and silent — for the whole sync, while the coordinator waits on the same reply.
          if (message.final === false) {
            yield* send({ _tag: 'Ready', requestId: message.requestId })
            return
          }
          yield* materialize({ snapshotId: message.snapshotId, manifest, directory: path.join(runDirectory, message.snapshotId) })
          yield* send({ _tag: 'Ready', requestId: message.requestId })
        }).pipe(
          // Only the final batch ends a sync, and a failed one ends it too: the coordinator reads `Failed`, no `Ready`.
          Effect.ensuring(Effect.suspend(() => (message.final === false ? Effect.void : endSync(message.snapshotId)))),
        ),
      RunShard: message =>
        Effect.acquireUseRelease(
          beginRun(message.snapshotId),
          () => {
            const shard = Effect.gen(function* () {
              const directory = path.join(runDirectory, message.snapshotId)
              const results = yield* Effect.forEach(
                message.files,
                file => runTestFile({ directory, path: file, ranOn: options.workerId, execPath: options.execPath, command: message.command }),
                { concurrency: options.slots ?? 1 },
              )
              yield* send({ _tag: 'ShardDone', requestId: message.requestId, results })
            })
            // The end of this host's hours. The coordinator stops waiting at the same moment, so no answer is due.
            return message.timeoutMs === undefined ? shard : Effect.asVoid(Effect.timeoutOption(shard, message.timeoutMs))
          },
          () => endRun(message.snapshotId, false),
        ),
      RunCommand: message =>
        Effect.acquireUseRelease(
          beginRun(message.snapshotId),
          () =>
            Effect.gen(function* () {
              const directory = commandDirectory(message.snapshotId, message.cwd)
              if (directory === undefined) {
                yield* send({ _tag: 'Failed', requestId: message.requestId, message: outsideSnapshot(message.cwd) })
                return Option.none<CommandResult>()
              }

              return Option.some(yield* commandIn(directory, message))
            }),
          () => endRun(message.snapshotId, true).pipe(Effect.catch(error => noteCleanup(message.requestId, error))),
        ).pipe(
          Effect.flatMap(result =>
            Option.match(result, {
              onNone: () => Effect.void,
              onSome: value => send({ _tag: 'CommandDone', requestId: message.requestId, result: value }),
            }),
          ),
        ),
      RunKept: runKept,
      RunStream: message =>
        Effect.scoped(
          Effect.gen(function* () {
            const requestId = message.requestId
            /*
             * A streamed run edits its snapshot for as long as it runs, so it gets a run directory of its own. A second
             * run of the same content — a `fleet.run`, another turn — syncs the same snapshot id and would otherwise
             * materialize the manifest over the directory this one is editing, reverting its files under it.
             */
            const own = `${message.snapshotId}.${requestId}`
            const ownDirectory = resolveInside(runDirectory, own)
            if (ownDirectory === undefined)
              return yield* new WorkerError({
                message: `the run folder ${own} escapes the worker's run folder`,
                hint: 'Re-sync the snapshot and retry; a request id carries no path of its own.',
              })
            const manifest = manifests.get(message.snapshotId)
            if (manifest === undefined) {
              yield* send({ _tag: 'Failed', requestId, message: `snapshot ${message.snapshotId} is not prepared on this worker; sync it first` })
              return
            }
            yield* materialize({ snapshotId: message.snapshotId, manifest, directory: ownDirectory })
            // The shared copy the sync made has done its job: this run reads its own. Released now, exactly as the end of
            // the run would have released it, so a shard or command that still holds it keeps it.
            yield* requestCleanup(message.snapshotId)
            const exit = yield* Effect.acquireUseRelease(
              beginRun(own),
              () => streamProgram(ownDirectory, message),
              () => endRun(own, true).pipe(Effect.catch(error => noteCleanup(message.requestId, error))),
            )
            if (exit === undefined) return
            // `signal` stays null: Effect's process handle reports a killed child as a failed exit code, not a signal name.
            yield* send({ _tag: 'StreamDone', requestId, exitCode: exit.exitCode, signal: null, timedOut: exit.timedOut })
          }),
        ),
      StageWorkspace: message =>
        workspaces
          .stageState({ workspaceId: message.workspaceId, epoch: message.epoch, manifest: message.manifest })
          .pipe(Effect.flatMap(state => send({ _tag: 'StageState', requestId: message.requestId, nextChunk: state.nextChunk, files: state.files }))),
      StageChunk: message =>
        workspaces
          .stageChunk({ workspaceId: message.workspaceId, epoch: message.epoch, index: message.index, files: message.files })
          .pipe(Effect.flatMap(accepted => send({ _tag: 'ChunkAccepted', requestId: message.requestId, index: accepted.index }))),
      StageCommit: message =>
        workspaces
          .commit({ workspaceId: message.workspaceId, epoch: message.epoch })
          .pipe(Effect.flatMap(staged => send({ _tag: 'Staged', requestId: message.requestId, files: staged.files, bytes: staged.bytes }))),
      ActivateWorkspace: message =>
        workspaces
          .activate({ workspaceId: message.workspaceId, epoch: message.epoch })
          .pipe(
            Effect.flatMap(activated =>
              send({ _tag: 'Activated', requestId: message.requestId, root: activated.root, previousEpoch: activated.previousEpoch }),
            ),
          ),
      WorkspaceOp: message =>
        workspaces
          .run({
            workspaceId: message.workspaceId,
            epoch: message.epoch,
            operation: message.operation,
            input: message.input,
          })
          .pipe(
            Effect.flatMap(result =>
              result._tag === 'Output'
                ? send({ _tag: 'WorkspaceOutput', requestId: message.requestId, output: result.output })
                : send({ _tag: 'WorkspaceFailed', requestId: message.requestId, error: result.error }),
            ),
          ),
      ReadHost: message => Effect.flatMap(answerHost(message.ask), answer => send({ _tag: 'HostRead', requestId: message.requestId, answer })),
      UpdateTool: message => Effect.flatMap(updateTool(message), answer => send({ _tag: 'ToolUpdated', requestId: message.requestId, answer })),
      ProcessCall: message =>
        Effect.flatMap(processes.call({ op: message.op, input: message.input }), result =>
          result._tag === 'Output'
            ? send({ _tag: 'ProcessAnswer', requestId: message.requestId, output: result.output })
            : send({ _tag: 'ProcessFailed', requestId: message.requestId, error: result.error }),
        ),
      StartNotrecode: message =>
        (notrecode === undefined ? Effect.fail(noNotrecode) : notrecode.start(message)).pipe(
          Effect.flatMap(({ port, code, started }) =>
            send({ _tag: 'NotrecodeStarted', requestId: message.requestId, port, code: Redacted.value(code), started }),
          ),
          Effect.catchTag('NotrecodeRefusal', error =>
            send({ _tag: 'NotrecodeRefused', requestId: message.requestId, message: error.message, hint: error.hint }),
          ),
        ),
      SettleNotrecode: message =>
        Effect.andThen(notrecode === undefined ? Effect.void : notrecode.settle(message), send({ _tag: 'NotrecodeSettled', requestId: message.requestId })),
      FindNotrecode: message =>
        Effect.flatMap(notrecode === undefined ? Effect.succeed(Option.none<number>()) : notrecode.port, port =>
          send({ _tag: 'NotrecodeFound', requestId: message.requestId, port: Option.getOrNull(port) }),
        ),
      TunnelOpen: tunnelFrame,
      TunnelData: tunnelFrame,
      TunnelClose: tunnelFrame,
      Welcome: () => Effect.void,
      Denied: () => Effect.void,
      Cancel: () => Effect.void,
      Credit: () => Effect.void,
      Release: message => (message.keepPictures === true ? cleanUpIdle(message.snapshotId) : requestCleanup(message.snapshotId)),
      WorkspaceRelease: message => workspaces.release(message.workspaceId),
    })
  }

  /** Every frame first reaches the observer (a progress line, a test's signal), then the worker's own handling. */
  const handle = (
    message: CoordinatorMessage,
  ): Effect.Effect<void, WorkerError | WorkspaceRefusal, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
    WorkerHold.hold(
      keepAwake,
      WorkerHold.workOf(options.workerId, message._tag),
    )(
      Effect.andThen(
        options.onMessage === undefined ? Effect.void : options.onMessage(message),
        Effect.suspend(() => handleFrame(message)),
      ),
    )

  const replyFailure = (message: CoordinatorMessage) => (error: WorkerError) =>
    'requestId' in message ? send({ _tag: 'Failed', requestId: message.requestId, message: error.message }) : Effect.void

  /**
   * A refusal is an answer, not a broken worker: it names what was not run and how to recover, and leaves the session,
   * the staged files and the active root exactly as they were.
   */
  const replyRefusal = (message: CoordinatorMessage) => (error: WorkspaceRefusal) =>
    'requestId' in message ? send({ _tag: 'WorkspaceRefused', requestId: message.requestId, reason: error.reason, hint: error.hint }) : Effect.void

  /** Programs a `RunStream` request started, so a `Cancel` can interrupt one: closing its scope kills the process group. */
  const running = new Map<string, Fiber.Fiber<void, unknown>>()

  /** One coordinator frame off the inbox. Control frames are handled in arrival order; a request runs in its own fiber. */
  const dispatch = (message: CoordinatorMessage) => {
    // The observer sees every frame the coordinator sends, a cancel included (a test's signal, a progress line).
    const observe = options.onMessage === undefined ? Effect.void : options.onMessage(message)
    if (message._tag === 'Credit')
      return Effect.andThen(
        observe,
        // A credit names a stream's request id or a tunnel's id: both are random UUIDs, so at most one of them matches.
        Effect.sync(() => {
          credits.get(message.requestId)?.grant(message.n)
          tunnels.credit(message.requestId, message.n)
        }),
      )
    // A tunnel's frames are bytes of one connection: handled here, in arrival order, never each in its own fiber.
    if (message._tag === 'TunnelOpen' || message._tag === 'TunnelData' || message._tag === 'TunnelClose') return Effect.andThen(observe, tunnelFrame(message))
    if (message._tag === 'Cancel')
      return Effect.gen(function* () {
        yield* observe
        const fiber = running.get(message.requestId)
        if (fiber === undefined) return
        running.delete(message.requestId)
        yield* Fiber.interrupt(fiber)
      })
    return Effect.gen(function* () {
      const requestId = 'requestId' in message ? message.requestId : undefined
      const fiber = yield* Effect.forkScoped(
        handle(message).pipe(
          Effect.catchTag('WorkspaceRefusal', replyRefusal(message)),
          Effect.catch(replyFailure(message)),
          Effect.ensuring(requestId === undefined ? Effect.void : Effect.sync(() => running.delete(requestId))),
        ),
      )
      if (message._tag !== 'RunStream') return
      running.set(message.requestId, fiber)
      // A request that already failed (an escaping cwd) needs no cancel: do not keep its finished fiber around.
      if (fiber.pollUnsafe() !== undefined) running.delete(message.requestId)
    })
  }

  const serve = Queue.take(inbox).pipe(Effect.flatMap(dispatch), Effect.forever)
  /**
   * Reads frames until the socket ends, and says which end it was. Only a `SocketCloseError` carries a close code, so a
   * read that broke without one is an ordinary loss; the reserved code is this coordinator saying it drained this
   * machine, which a worker that read as a loss would undo by rejoining.
   */
  const untilClosed: Effect.Effect<WorkerSessionEnd, WorkerError> = pump.pipe(
    Effect.catchTag('SocketError', error => Effect.succeed<WorkerSessionEnd>(closeCodeOf(error) === workerDrainedCloseCode ? 'drained' : 'disconnected')),
  )
  return yield* Effect.raceFirst(serve, untilClosed)
})
