import { makeNodeHttpServer } from '@notrecode/transport'
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  PubSub,
  Queue,
  Redacted,
  Ref,
  Result,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from 'effect'
import { Digest, SecureRandom } from 'effect/crypto'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { Socket, SocketServer } from 'effect/socket'
import type { SealedEnvelope } from '@notrecode/drop/contracts'
import { type CommandResult, type HostAnswer, type HostAsk, type HostStartStep, type ToolUpdateAsk, WorkerNotBound } from './contracts.ts'
import {
  type CachedRun,
  CoordinatorMessage,
  fleetWireVersions,
  legacyFleetWireVersion,
  negotiateFleetWireVersion,
  type NotrecodeCaller,
  type ProcessCallOp,
  type WorkerCapabilities,
  WorkerMessage,
  workerDrainedCloseCode,
  noCommonWireVersionPrefix,
} from './protocol.ts'
import type { HostReading } from './host-reading.ts'
import { type CreditGate, makeCreditGate, makeCreditReturn } from './credit.ts'
import { makeFrameDecoder, makeFrameEncoder } from './wire.ts'
import type { RefusalCause } from './host-absence.ts'
import { HostRoster } from './host-roster.ts'
import { makeNotrecodeForwards } from './notrecode-forward.ts'
import { isSilent, leaseSilence } from './lease-silence.ts'
import { claimPort, type PortClaimAnswer } from './port-claim.ts'
import { PlacementCapabilities } from './placement-capabilities.ts'
import { makeStagedFile } from './staged-file.ts'
import { SnapshotFiles, type Snapshot } from './snapshot.ts'
import { type WorkspaceOperationResult, WorkspaceRefusal, WorkspaceTransfer } from './workspace-transport.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export class LeaseExpired extends Schema.TaggedError<LeaseExpired>()('LeaseExpired', {
  workerId: Schema.String,
  silentForMs: Schema.Number,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the worker process runs and reaches the coordinator; restart it, and its shard goes to a live worker meanwhile.'),
    ),
  ),
}) {}

export class WorkerUnavailable extends Schema.TaggedError<WorkerUnavailable>()('WorkerUnavailable', {
  workerId: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Start a worker with the fleet token (fleet.enroll), or wait for one to reconnect, then retry.')),
  ),
}) {}

/** A worker would not start NOTREcode, or could not: its own words and next step. */
class NotrecodeRefused extends Schema.TaggedError<NotrecodeRefused>()('NotrecodeRefused', { message: Schema.String, hint: Schema.String }) {}

export type CoordinatorEvent =
  | { readonly _tag: 'WorkerJoined'; readonly workerId: string }
  | { readonly _tag: 'EnrollmentDenied'; readonly workerId: string; readonly reason: string }
  | { readonly _tag: 'SnapshotSynced'; readonly workerId: string; readonly snapshotId: string; readonly blobs: number; readonly bytes: number }
  | { readonly _tag: 'ShardDispatched'; readonly workerId: string; readonly shard: number; readonly attempt: number }
  | { readonly _tag: 'WorkerLost'; readonly workerId: string; readonly reason: string }
  | { readonly _tag: 'ShardRescheduled'; readonly fromWorkerId: string; readonly shard: number; readonly attempt: number }
  | { readonly _tag: 'StaleReplyRejected'; readonly workerId: string; readonly requestId: string }
  | {
      readonly _tag: 'WorkspaceStaged'
      readonly workerId: string
      readonly workspaceId: string
      readonly epoch: number
      readonly files: number
      readonly bytes: number
      /** The first chunk this upload had to send: above zero, the worker already held the rest. */
      readonly resumedFrom: number
    }
  | { readonly _tag: 'WorkspaceActivated'; readonly workerId: string; readonly workspaceId: string; readonly epoch: number; readonly root: string }
  | { readonly _tag: 'RequestSettled'; readonly workerId: string; readonly requestId: string }
  | {
      /** A worker's periodic cache pass: how many blobs it dropped, and how many run directories it still holds. */
      readonly _tag: 'CacheReported'
      readonly workerId: string
      readonly removedBlobs: number
      readonly runs: number
    }
  /** A slot was taken for work that is still preparing: the snapshot is being taken, and nothing was dispatched yet. */
  | { readonly _tag: 'SlotReserved'; readonly workerId: string; readonly ticket: string }
  /** A drain started: the worker takes no new work, and waits for what it holds. */
  | { readonly _tag: 'WorkerDraining'; readonly workerId: string }
  /** A reserved slot is free again: the work settled, was interrupted or failed before it was dispatched. */
  | { readonly _tag: 'SlotReleased'; readonly workerId: string; readonly ticket: string }
  /** A click on a machine under "Runs on" moved to its next step there, or ended on it (`null`). */
  | { readonly _tag: 'HostStarting'; readonly workerId: string; readonly step: HostStartStep | null }

/**
 * A slot a caller holds before it dispatches: the first snapshot await comes after this, so two callers cannot both take
 * the last slot while neither has sent a frame yet.
 */
export interface Admission {
  readonly workerId: string
  readonly ticket: string
  /** The session incarnation the slot was taken on: a rejoin under the same worker id is a different epoch. */
  readonly epoch: number
  /** What the session advertised at admission, so a caller can refuse an old worker before it syncs anything. */
  readonly capabilities: WorkerCapabilities
}

/**
 * Why no slot was taken. A named worker says exactly which check refused it; an automatic pick says why every worker
 * advertising the tool and labels was unavailable, so a caller can report a saturated fleet instead of a missing one.
 */
export type AdmissionRefusal =
  | { readonly _tag: 'not-connected'; readonly workerId: string }
  | { readonly _tag: 'draining'; readonly worker: WorkerInfo }
  /** `updating`: its tools are being updated, which ends by itself; a person's pause otherwise. */
  | { readonly _tag: 'paused'; readonly worker: WorkerInfo; readonly updating: boolean }
  /** Outside its allowed hours (`leftMs` 0), or the work could still run when they end; no `maxMs` means no known end. */
  | { readonly _tag: 'hours'; readonly worker: WorkerInfo; readonly leftMs: number; readonly maxMs: number | undefined }
  | { readonly _tag: 'full'; readonly worker: WorkerInfo }
  | { readonly _tag: 'disk'; readonly worker: WorkerInfo }
  | { readonly _tag: 'tool'; readonly worker: WorkerInfo; readonly tool: string }
  | { readonly _tag: 'labels'; readonly worker: WorkerInfo; readonly labels: ReadonlyArray<string> }
  /** The worker cannot attest the architecture the caller required (or attested another one): a hard requirement. */
  | { readonly _tag: 'arch'; readonly worker: WorkerInfo; readonly arch: string }
  | {
      readonly _tag: 'no-worker'
      readonly tool: string
      readonly labels: ReadonlyArray<string>
      /** The architecture the caller required, when it required one. */
      readonly arch: string | undefined
      /** Every live worker that advertises the tool and labels, and why none of them could take the work. */
      readonly blocked: ReadonlyArray<WorkerInfo>
      readonly reason: 'none' | 'full' | 'disk' | 'draining' | 'paused' | 'hours' | 'arch'
    }

/** A live worker as callers see it, read at one instant. */
export interface WorkerInfo {
  readonly id: string
  readonly capabilities: WorkerCapabilities
  readonly cachedBlobs: ReadonlySet<string>
  /** Requests sent and not answered yet. */
  readonly outstanding: number
  readonly draining: boolean
  /** The threads whose admitted work this worker holds, once each; work started outside a thread is counted, not named. */
  readonly threads: ReadonlyArray<string>
  /** The latest free disk and memory this worker reported; `undefined` when it reported none (an older build, a platform it cannot measure). */
  readonly reading: HostReading | undefined
  /** Snapshot directories the worker last reported it holds, newest first; empty until its first cache report. */
  readonly runs: ReadonlyArray<CachedRun>
  /** Stream frames this worker sent that no consumer has taken yet, over all its streams: what its output costs this host. */
  readonly buffered: number
}

/** The free-disk floor placement applies to what a worker reported, and the default it applies when a home sets none. */
export class DiskFloor {
  /** Room for one workspace and its runs. */
  static readonly defaultBytes = 8 * 1024 ** 3

  /**
   * Whether a worker's last reading leaves at least `floorBytes` free on its disk. A worker that reported no reading is
   * admitted: an older build, a platform this one cannot measure and a failed probe are all "unknown", and refusing
   * every machine the fleet cannot measure would take the fleet down with the measurement. `fleet.workers` shows a dash.
   */
  static clears(worker: { readonly reading: HostReading | undefined }, floorBytes: number): boolean {
    return worker.reading === undefined || worker.reading.freeDiskBytes >= floorBytes
  }
}

/** One accepted WebSocket: writes never fail the caller (a dead peer is detected by its lease, not by a write error). */
interface Connection {
  readonly send: (message: CoordinatorMessage) => Effect.Effect<void>
  readonly close: (code: number, reason: string) => Effect.Effect<void>
}

/** Frames a streamed request produces: live output, the collected files, the program's changes, then its end, or a failure. A worker sends nothing else for its id. */
export type StreamFrame = Extract<WorkerMessage, { _tag: 'Output' | 'Collected' | 'Changed' | 'StreamDone' | 'Failed' }>

/** One in-flight stream: its frame queue, and how many of the frames in it (or in its consumer's batch) are not taken yet. */
interface StreamEntry {
  readonly queue: Queue.Queue<StreamFrame, WorkerUnavailable | LeaseExpired | Cause.Done>
  held: number
}

/**
 * One open port tunnel: the bytes the worker's end sent that the host has not read (at most the window), how many of
 * them are not taken yet, and the credit the host has left to send its own.
 */
interface TunnelEntry {
  readonly queue: Queue.Queue<Uint8Array, WorkerUnavailable | Cause.Done>
  held: number
  readonly gate: CreditGate
}

/** What one command needs of its worker, whichever directory it runs in. */
interface CommandRequest {
  readonly workerId: string
  readonly command: string
  readonly cwd: string
  readonly timeoutMs: number | undefined
  /** The slot this work was admitted with: verified before the frame is sent to whatever session holds the id. */
  readonly admission?: Admission | undefined
  /**
   * The architecture this command needs, checked against the session that is live now: a worker that rejoined under its
   * id on another machine fails here instead of receiving a program it cannot run.
   */
  readonly arch?: string | undefined
}

/** Kept folders one session remembers the content of; a forgotten one costs one whole manifest. */
const rememberedKeptFolders = 8

interface WorkerSession {
  readonly id: string
  readonly capabilities: WorkerCapabilities
  readonly connection: Connection
  readonly cachedBlobs: Set<string>
  readonly pending: Map<string, Deferred.Deferred<WorkerMessage, WorkerUnavailable>>
  /** In-flight `RunStream` requests, by request id: their frame queues until the program exits or the stream is cancelled. */
  readonly streams: Map<string, StreamEntry>
  /**
   * Stream and tunnel frames received from this worker that their reader has not taken yet, over every stream and tunnel
   * of the session, ended ones included: a stream's frames are still held after its terminal frame removed it from `streams`.
   */
  buffered: number
  /** Open port tunnels, by tunnel id: the bytes the worker's end of each connection sent, until either side closes it. */
  readonly tunnels: Map<string, TunnelEntry>
  /**
   * Admission tickets this session holds for work that is still preparing. A ticket counts as one slot, and the frames
   * the work sends while it holds the ticket are counted by it: `covered` names those request ids, so a sync's own
   * `Prepare`/`Blobs` exchange never reads as a second slot on the same work.
   */
  readonly tickets: Map<string, string | undefined>
  readonly covered: Set<string>
  /** One more than the last epoch: a rejoin under this worker id is a new session, and old admissions do not follow it. */
  readonly epoch: number
  /** The snapshot each kept folder of this worker held after its last command, by folder id: what a difference starts from. */
  readonly kept: Map<string, Pick<Snapshot, 'id' | 'manifest'>>
  /** Kept folders with a command of ours in them: another command of that workspace takes a new copy instead of waiting. */
  readonly keptBusy: Set<string>
  /** What the worker's last cache report listed as still on disk: the worker's own view, never guessed on this side. */
  runs: ReadonlyArray<CachedRun>
  lastHeardAt: number
  /** What the worker last reported about its machine; `undefined` until it says, or forever on a platform it cannot read. */
  reading: HostReading | undefined
  status: 'live' | 'lost'
  /** A draining worker finishes what it holds but is never picked for new work. */
  draining: boolean
  /**
   * The rejoin token this session's `Welcome` handed out: what a completed drain revokes, so the token that session ended
   * with buys nothing. Replaced by the next session's own token, because a rejoin spends its token and gets a new one.
   */
  rejoinToken: string | undefined
  /**
   * Whether this session joined with a token bound to its id (an enrollment issued for it, or its rejoin token). An
   * unbound token admits any id that is not live, so only a bound session is trusted with sealed secrets.
   */
  readonly bound: boolean
}

/** An enrollment token: reusable until it expires, or bound to one worker id and spent by its first successful join. */
interface IssuedToken {
  readonly expiresAt: number
  readonly workerId: string | undefined
}

/**
 * The tokens a coordinator has handed out, as they are kept between processes: enrollment tokens (`workerId` absent when
 * any id may use one) and rejoin tokens. The hash of each token, never the token, so the file admits the worker that holds
 * one and gives nobody who reads it a way in. `version` is what lets a later build recognise a shape it cannot read
 * instead of admitting what it happens to parse.
 */
const RejoinTokensFile = Schema.Struct({
  version: Schema.Literal(1),
  tokens: Schema.Array(Schema.Struct({ sha256: Schema.String, workerId: Schema.optionalKey(Schema.String), expiresAt: Schema.Number })),
})
const RejoinTokensFileJson = Schema.fromJsonString(RejoinTokensFile)
const encodeRejoinTokens = Schema.encodeSync(RejoinTokensFileJson)
const decodeRejoinTokens = Schema.decodeUnknownOption(RejoinTokensFileJson)

/** One kept token: whose it is (any worker's when unbound), and when it stops being admitted. Keyed by the SHA-256 of the token. */
interface KeptToken {
  readonly workerId: string | undefined
  readonly expiresAt: number
}

const tokenEncoder = new TextEncoder()

/** True when `labels` carries every requested label. */
const hasLabels = (labels: ReadonlyArray<string> | undefined, requested: ReadonlyArray<string>) => requested.every(label => labels?.includes(label) === true)

interface SyncStats {
  readonly workerId: string
  readonly blobs: number
  readonly bytes: number
}

interface ListenInput {
  readonly port: number
  readonly host: string
  readonly maxPayloadBytes: number
  readonly webPort: number | undefined
}

export interface CoordinatorOptions {
  /** 0 (the default) asks the OS for a free port; `url` reports it. */
  readonly port?: number
  readonly host?: string
  readonly maxPayloadBytes?: number
  /**
   * The port the web UI is served on (`server.port`). A browser opening the coordinator's address is redirected there
   * instead of reading `Upgrade Required`; unset answers it 426 as before.
   */
  readonly webPort?: number | undefined
  /** A worker silent this long loses every lease it holds; its work is rescheduled. */
  readonly leaseTtlMs: number
  readonly heartbeatMs: number
  /**
   * A worker reporting less free disk than this takes no new work: the snapshot it would receive does not fit, and it
   * would fail inside the program instead of at admission. Default `DiskFloor.defaultBytes` (8 GiB). A worker that
   * reported no reading is admitted, never refused silently.
   */
  readonly minFreeDiskBytes?: number | undefined
  /**
   * Builds this coordinator's own server, so several coordinators can run in one process and a non-Node platform can
   * supply its own. Defaults to `@effect/platform-node`'s WebSocket server.
   */
  readonly listen?: (input: ListenInput) => Effect.Effect<SocketServer.SocketServer['Service'], SocketServer.SocketServerError, Scope.Scope>
  /**
   * Most blob bytes one `Blobs` frame carries. A cold sync sends several acknowledged batches, so neither side holds its
   * event loop for a whole workspace and heartbeats and lease checks keep flowing; a single larger file is its own
   * batch. Default 8 MiB.
   */
  readonly blobBatchBytes?: number
  /**
   * Where rejoin tokens are kept, as SHA-256 hashes, so a restarted coordinator still admits its workers. Unset keeps them
   * in memory.
   */
  readonly rejoinFile?: string | undefined
  /** Where the host roster (weights, pauses, notes, last seen) is kept. Unset keeps it in memory. */
  readonly hostsFile?: string | undefined
  /** Where the processes last seen running on workers are kept (`placed-process-file.ts`). Unset keeps them in memory. */
  readonly placedFile?: string | undefined
  /** Where the address of each worker's NOTREcode is kept (`notrecode-forward.ts`). Unset keeps them in memory. */
  readonly notrecodePortsFile?: string | undefined
  /**
   * Claims a pinned port for this installation (`port-claim.ts`). A coordinator whose port another live installation
   * claimed does not listen. Unset binds as before.
   */
  readonly portClaim?: { readonly directory: string; readonly owner: string } | undefined
  /**
   * `Output` frames one stream may hold unconsumed: the credit a `RunStream` carries, returned in `Credit` frames as its
   * consumer takes them. Default `defaultStreamWindow`.
   */
  readonly streamWindow?: number | undefined
  /**
   * `TunnelData` frames one tunnel may hold unread in each direction: the credit a `TunnelOpen` carries, returned in
   * `Credit` frames as each side's reader takes them. Default `defaultTunnelWindow`.
   */
  readonly tunnelWindow?: number | undefined
}

/** The default `tunnelWindow`: at most 64 socket reads (~4 MiB) per tunnel and direction, the stream window's size. */
const defaultTunnelWindow = 64

/** The default `streamWindow`: the window `packages/transport` grants a stream, at most 64 pipe reads (~4 MiB) per stream. */
const defaultStreamWindow = 64

/**
 * Frames a stream may hold beyond its credit: the one-off frames no credit gates (`Collected`, `Changed`, the worker's
 * cleanup note on stderr, and the terminal `StreamDone` or `Failed`).
 */
const unmeteredStreamFrames = 4

/** The default `blobBatchBytes`: eight times under the frame a cold 130 MB sync would otherwise encode in one go. */
export const defaultBlobBatchBytes = 8 * 1024 * 1024

/** `Blobs` batches of one kept folder's sync sent before the first is answered: this many times `blobBatchBytes` is held at most. */
const batchesUnderWay = 3

/**
 * Groups the hashes a worker still needs into frames of at most `cap` bytes, by the sizes the snapshot's manifest
 * reports. A file larger than the cap travels alone: splitting one file is a transport question, not a frame plan.
 */
const blobBatches = (hashes: ReadonlyArray<string>, sizes: ReadonlyMap<string, number>, cap: number): ReadonlyArray<ReadonlyArray<string>> => {
  const batches: Array<Array<string>> = []
  let batch: Array<string> = []
  let bytes = 0
  for (const hash of hashes) {
    const size = sizes.get(hash) ?? 0
    if (batch.length > 0 && bytes + size > cap) {
      batches.push(batch)
      batch = []
      bytes = 0
    }
    batch.push(hash)
    bytes += size
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

const encodeOutbound = makeFrameEncoder(CoordinatorMessage)
const decodeInbound = makeFrameDecoder(WorkerMessage)

/**
 * What a worker still holds: requests it has not answered, plus streams that are still producing frames, plus the slots
 * callers reserved before their first snapshot await. A reserved ticket already counts the frames its own work sends
 * (`covered`), so one unit of work is never counted twice. A streamed command is its own request id and never enters
 * `pending`, so counting only `pending` would call a streaming worker idle. A reading of the machine is covered too, by
 * nothing: the worker answers it beside its work.
 */
const inFlight = (session: WorkerSession) => session.pending.size + session.streams.size + session.tickets.size - session.covered.size

const infoOf = (session: WorkerSession): WorkerInfo => ({
  id: session.id,
  capabilities: session.capabilities,
  cachedBlobs: session.cachedBlobs,
  outstanding: inFlight(session),
  draining: session.draining,
  threads: [...new Set([...session.tickets.values()].flatMap(thread => (thread === undefined ? [] : [thread])))],
  reading: session.reading,
  runs: session.runs,
  buffered: session.buffered,
})

const toHex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

/**
 * Refuses a worker built before streamed commands (`streams: true` in its `Hello`): those frames would be dropped silently
 * and the request would hang instead of failing. Shared by the coordinator and `fleet.exec`, so both give one message.
 */
export const streamsUnsupported = (workerId: string, capabilities: WorkerCapabilities): WorkerUnavailable | undefined =>
  capabilities.streams === true
    ? undefined
    : new WorkerUnavailable({
        workerId,
        message: `worker ${workerId} runs a notrecode without streamed commands`,
        hint: 'Update NOTREcode on that machine (notre upgrade), then rejoin it with notre worker join.',
      })

/**
 * What a worker whose wire versions do not overlap this coordinator's reads: the enrollment is refused before any session
 * exists, and the next step is an upgrade on one side, not a second attempt with the same pair.
 */
const noCommonWireVersion = `${noCommonWireVersionPrefix}; update notrecode on the worker or coordinator, then run notre worker join again.`

/** Which side of a pair with no common wire version is the older one, so the host list names the machine to update. */
const outdatedSide = (theirs: ReadonlyArray<number> | undefined): RefusalCause =>
  Math.max(...(theirs ?? []), legacyFleetWireVersion) < Math.max(...fleetWireVersions) ? 'worker-outdated' : 'server-outdated'

/**
 * How long the rejoin token in each `Welcome` stays valid: a day, so a worker whose coordinator restarted, whose lease
 * expired or whose generation was swapped comes back by itself instead of waiting for a person to issue a token.
 */
const rejoinTokenTtlMs = 24 * 60 * 60 * 1000

/**
 * Where a browser that opened the coordinator's address belongs: the web UI on the same host name. Only a plain `GET`
 * asking for HTML is sent there; a worker always upgrades, and any other request keeps the 426 a WebSocket endpoint owes.
 */
export const browserRedirectOf = (request: {
  readonly method: string
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly webPort: number | undefined
}): string | undefined => {
  if (request.webPort === undefined || request.method !== 'GET' || request.headers.upgrade !== undefined) return undefined
  if (request.headers.accept?.includes('text/html') !== true) return undefined
  const host = request.headers.host
  if (host === undefined || !URL.canParse(`http://${host}`)) return undefined
  return `http://${new URL(`http://${host}`).hostname}:${request.webPort}/`
}

const upgradeRequired = HttpServerResponse.text('Upgrade Required', { status: 426 })

const openError = (cause: unknown) => new SocketServer.SocketServerError({ reason: new SocketServer.SocketServerOpenError({ cause }) })

/** The coordinator's listener on Node: WebSocket upgrades are worker sessions, a browser's page load goes to the web UI. */
const nodeListen = Effect.fn('coordinator listen')(function* (input: ListenInput) {
  const server = yield* makeNodeHttpServer({
    port: input.port,
    host: input.host,
    websocket: { clientTracking: false, maxPayload: input.maxPayloadBytes },
  }).pipe(Effect.mapError(error => openError(error.cause)))

  return SocketServer.SocketServer.of({
    address: server.address,
    run: <R, E, _>(handler: (socket: Socket.Socket) => Effect.Effect<_, E, R>) =>
      Effect.scoped(
        server
          .serve(
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest
              if (request.headers.upgrade?.toLowerCase() !== 'websocket') {
                const location = browserRedirectOf({ method: request.method, headers: request.headers, webPort: input.webPort })
                return location === undefined ? upgradeRequired : HttpServerResponse.redirect(location, { status: 302 })
              }
              const socket = yield* request.upgrade
              yield* Effect.ignore(handler(socket))

              return HttpServerResponse.empty()
            }).pipe(Effect.catch(() => Effect.succeed(upgradeRequired))),
          )
          .pipe(Effect.andThen(Effect.never)),
      ),
  })
})

/**
 * Why an enrollment is refused, if it is: an unknown or expired token, a token bound to another worker, a live worker id
 * that is still answering. A live session silent for more than two heartbeats is not refused: the worker that restarted
 * under its id replaces the session it left, and `enroll` ends that one.
 */
const enrollmentRefusal = (options: {
  readonly issued: IssuedToken | undefined
  readonly existing: WorkerSession | undefined
  readonly workerId: string
  readonly heartbeatMs: number
  readonly now: number
}): string | undefined => {
  if (options.issued === undefined || options.issued.expiresAt < options.now)
    return 'enrollment token unknown or expired; ask the coordinator for a fresh one (fleet.enroll) and rejoin'
  if (options.issued.workerId !== undefined && options.issued.workerId !== options.workerId)
    return `this enrollment token is bound to worker ${options.issued.workerId}; start the worker with that id or ask for a fresh token`
  if (options.existing?.status === 'live' && !isSilent({ silentMs: options.now - options.existing.lastHeardAt, heartbeatMs: options.heartbeatMs }))
    return `worker id ${options.workerId} is already connected; start the worker with a unique id`
  return undefined
}

const portOf = (address: SocketServer.SocketServer['Service']['address']) =>
  address._tag === 'InetAddressV4' || address._tag === 'InetAddressV6' ? address.port : 0

/** WebSocket's "Service Restart": a worker reads it as any lost coordinator and rejoins, which reaches the successor. */
const serviceRestartCloseCode = 1012

/** How often a coordinator whose pinned port is still held tries it again. */
const rebindEvery = Schedule.spaced('1 second')

const addressInUse = (error: SocketServer.SocketServerError) =>
  error.reason._tag === 'SocketServerOpenError' &&
  error.reason.cause instanceof Error &&
  'code' in error.reason.cause &&
  error.reason.cause.code === 'EADDRINUSE'

/**
 * Accepts outbound worker connections, enrolls them with short-lived tokens and leases work to them.
 * A lease is renewed by any message from the worker, and a socket close ends its session at once — but the close is not the
 * only failure signal, because a partitioned or frozen worker keeps its socket open: silence past the lease, or past two
 * heartbeats for the id it holds, is the other one.
 */
export const makeCoordinator = Effect.fn('fleet coordinator start')(function* (options: CoordinatorOptions) {
  const random = yield* SecureRandom.SecureRandom
  const digest = yield* Digest.Digest
  const fs = yield* FileSystem.FileSystem
  const minFreeDiskBytes = options.minFreeDiskBytes ?? DiskFloor.defaultBytes
  // Observers (logs, UI) keep the newest 1024 events when they lag; scheduling never reads this hub.
  const events = yield* PubSub.sliding<CoordinatorEvent>(1_024)
  const sessions = new Map<string, WorkerSession>()
  /** Tickets a caller holds, and the session incarnation they were taken on. */
  const admissions = new Map<string, { readonly session: WorkerSession; readonly epoch: number }>()
  let sessionEpoch = 0
  let nextTicket = 0
  const tokens = new Map<string, IssuedToken>()
  /** The rejoin tokens earlier processes handed out, by hash: what a restart would otherwise have to refuse. */
  const kept = new Map<string, KeptToken>()
  const publish = (event: CoordinatorEvent) => PubSub.publishUnsafe(events, event)
  /**
   * The step each machine is on, while a person's click is getting NOTREcode ready there: what `fleet.watch` says about
   * it, and nothing that outlives the call. A step that a call does not reach is never set.
   */
  const starting = yield* Ref.make<ReadonlyMap<string, HostStartStep>>(new Map())
  const announceStep = (workerId: string, step: HostStartStep | null) =>
    Effect.gen(function* () {
      yield* Ref.update(starting, steps => {
        const next = new Map(steps)
        if (step === null) next.delete(workerId)
        else next.set(workerId, step)
        return next
      })
      publish({ _tag: 'HostStarting', workerId, step })
    })
  const roster = yield* HostRoster.make({ file: options.hostsFile })
  const sighted = (session: WorkerSession) =>
    roster.seen(
      {
        id: session.id,
        platform: session.capabilities.platform,
        arch: session.capabilities.arch ?? 'unknown',
        cpus: session.capabilities.cpus,
        slots: session.capabilities.slots,
      },
      WallClock.currentTimeMillis(),
    )
  const paused = (id: string) => roster.policy(id, WallClock.currentTimeMillis()).paused
  const leftMsOf = (id: string) => roster.policy(id, WallClock.currentTimeMillis()).leftMs
  const fits = (id: string, maxMs: number | undefined) => HostRoster.fits({ leftMs: leftMsOf(id) }, maxMs)
  const hoursEnded = (workerId: string) =>
    new WorkerUnavailable({
      workerId,
      message: `${workerId} is outside its allowed hours, so its work stopped there`,
      hint: `Run it on another worker, wait for its hours (\`notre fleet hosts\` shows them), or lift them: \`notre fleet hours ${workerId} --always\`.`,
    })
  /** The timeout one frame may carry: what the caller asked for, cut to what the host's hours leave each of its `programs`. */
  const withinHours = (workerId: string, timeoutMs: number | undefined, programs = 1): Effect.Effect<number | undefined, WorkerUnavailable> =>
    Effect.suspend(() => {
      const left = leftMsOf(workerId)
      if (left === null) return Effect.succeed(timeoutMs)
      const each = Math.floor(left / programs)
      return each <= 0 ? Effect.fail(hoursEnded(workerId)) : Effect.succeed(timeoutMs === undefined ? each : Math.min(timeoutMs, each))
    })
  const weightOf = (id: string) => roster.policy(id, WallClock.currentTimeMillis()).weight
  /** Least load for its weight first (dshfiles' Auto weight), then the heavier host, then most slots, then lowest id. */
  const byLoad = (left: WorkerInfo, right: WorkerInfo) =>
    left.outstanding / weightOf(left.id) - right.outstanding / weightOf(right.id) ||
    weightOf(right.id) - weightOf(left.id) ||
    right.capabilities.slots - left.capabilities.slots ||
    left.id.localeCompare(right.id)

  /**
   * Rewrites the rejoin file: hashes only, through a temporary file and a rename so a reader never sees half a document,
   * readable by its owner alone. Best effort — a coordinator whose directory is read-only still admits the workers it
   * issued a token to in this process, and says why the restart would not.
   */
  const writeTokens = options.rejoinFile === undefined ? undefined : yield* makeStagedFile({ file: options.rejoinFile })
  const keepTokens = Effect.suspend(() => {
    const file = options.rejoinFile
    if (file === undefined || writeTokens === undefined) return Effect.void
    const now = WallClock.currentTimeMillis()
    for (const [sha256, token] of kept) if (token.expiresAt < now) kept.delete(sha256)
    return writeTokens(
      encodeRejoinTokens({
        version: 1,
        tokens: [...kept].map(([sha256, token]) =>
          token.workerId === undefined ? { sha256, expiresAt: token.expiresAt } : { sha256, workerId: token.workerId, expiresAt: token.expiresAt },
        ),
      }),
    ).pipe(
      Effect.catch(error =>
        Effect.logWarning(
          `fleet: could not write the rejoin tokens to ${file} (${error.reason._tag}); workers that lose this coordinator will need a fresh enrollment token`,
        ),
      ),
    )
  })

  /**
   * Keeps a token under its hash, and on disk with it; with no rejoin file, `tokens` is the only store there is. Both
   * kinds are kept: an enrollment token a person copied from the Fleet panel still admits the machine after the server
   * restarted or the plugin generation that issued it was replaced.
   */
  const keepToken = (token: string, entry: KeptToken) =>
    options.rejoinFile === undefined
      ? Effect.void
      : Effect.gen(function* () {
          const sha256 = yield* digest.digestHex(Digest.sha256, tokenEncoder.encode(token))
          kept.set(sha256, entry)
          yield* keepTokens
        })

  /** Forgets a rejoin token everywhere it is kept, so a drain stays final even across a restart. */
  const revokeToken = (token: string) =>
    Effect.gen(function* () {
      tokens.delete(token)
      if (kept.size === 0) return
      const sha256 = yield* digest.digestHex(Digest.sha256, tokenEncoder.encode(token))
      if (kept.delete(sha256)) yield* keepTokens
    })

  /** The unexpired join tokens bound to a worker id: rejoin tokens and enrollment tokens issued for that id. */
  const boundTokens = (workerId: string) => {
    const now = WallClock.currentTimeMillis()
    // With a rejoin file every token this process issued is kept too, so `kept` alone counts each token once.
    const store: Iterable<IssuedToken> = options.rejoinFile === undefined ? tokens.values() : kept.values()
    return [...store].filter(token => token.workerId === workerId && token.expiresAt >= now).length
  }

  /**
   * What the file this coordinator inherited says about a presented token, if it is not one this process issued: the hash
   * makes a token the previous process handed out usable again, and nothing else in the file matters.
   */
  const keptToken = (token: string) =>
    Effect.gen(function* () {
      if (options.rejoinFile === undefined && kept.size === 0) return undefined
      const sha256 = yield* digest.digestHex(Digest.sha256, tokenEncoder.encode(token))

      // A token the process before this one issued after this one started (a worker that rejoined it during a hand-over)
      // is in the file but not in memory yet: one re-read finds it.
      if (!kept.has(sha256)) yield* loadTokens

      const stored = kept.get(sha256)
      return stored === undefined ? undefined : { sha256, issued: { expiresAt: stored.expiresAt, workerId: stored.workerId } }
    })

  /**
   * Reads the rejoin file once, at start. A missing one is an empty set (a first start, or a coordinator that keeps tokens
   * in memory); anything else it cannot use is empty too, with one line naming the path, because a coordinator that cannot
   * read its file is still a coordinator — its workers just have to be enrolled again.
   */
  const loadTokens = Effect.suspend(() => {
    const file = options.rejoinFile
    if (file === undefined) return Effect.void
    const empty = (reason: string) =>
      Effect.andThen(Effect.logWarning(`fleet: ${file} holds no usable rejoin tokens (${reason}); workers will need a fresh enrollment token`), Effect.void)
    const decode = (text: string) =>
      Option.match(decodeRejoinTokens(text), {
        onNone: () => empty('unreadable'),
        onSome: decoded => {
          const now = WallClock.currentTimeMillis()
          for (const token of decoded.tokens) if (token.expiresAt >= now) kept.set(token.sha256, { workerId: token.workerId, expiresAt: token.expiresAt })
          return Effect.void
        },
      })
    return fs.readFileString(file).pipe(
      Effect.matchEffect({
        onFailure: error => (error.reason._tag === 'NotFound' ? Effect.void : empty(error.reason._tag)),
        onSuccess: decode,
      }),
    )
  })
  yield* loadTokens

  /**
   * Ends a session: what it held fails, observers hear why, and the connection closes. The close code is the default
   * `1001` (going away — a lost socket, a lease that expired, a broken session), except for a drain, which closes on
   * `workerDrainedCloseCode` so the worker can tell an intentional end from an accidental one.
   */
  const markLost = (session: WorkerSession, reason: string, closeCode = 1001) =>
    Effect.suspend(() => {
      if (session.status === 'lost') return Effect.void
      session.status = 'lost'
      for (const pending of session.pending.values())
        Deferred.doneUnsafe(pending, Effect.fail(new WorkerUnavailable({ workerId: session.id, message: reason })))
      session.pending.clear()
      for (const stream of session.streams.values())
        Queue.failCauseUnsafe(stream.queue, Cause.fail(new WorkerUnavailable({ workerId: session.id, message: reason })))
      session.streams.clear()
      for (const tunnel of session.tunnels.values()) {
        Queue.failCauseUnsafe(tunnel.queue, Cause.fail(new WorkerUnavailable({ workerId: session.id, message: reason })))
        tunnel.gate.release()
      }
      session.tunnels.clear()
      session.covered.clear()
      for (const ticket of session.tickets.keys()) admissions.delete(ticket)
      session.tickets.clear()
      publish({ _tag: 'WorkerLost', workerId: session.id, reason })
      return Effect.andThen(sighted(session), session.connection.close(closeCode, reason))
    })

  /** Refuses an enrollment: the observers see why, the worker reads the same reason, and the connection closes. */
  const deny = (connection: Connection, workerId: string, refusal: { readonly reason: string; readonly cause: RefusalCause }) =>
    Effect.as(
      Effect.andThen(
        // A second worker knocking under a connected host's id says nothing about that host.
        Effect.andThen(
          sessions.get(workerId)?.status === 'live' ? Effect.void : roster.refused(workerId, refusal.cause),
          Effect.sync(() => publish({ _tag: 'EnrollmentDenied', workerId, reason: refusal.reason })),
        ),
        Effect.andThen(connection.send({ _tag: 'Denied', reason: refusal.reason }), connection.close(1008, 'enrollment denied')),
      ),
      undefined,
    )

  const enroll = (connection: Connection, message: Extract<WorkerMessage, { _tag: 'Hello' }>) =>
    Effect.gen(function* () {
      // A token this process never issued may be one a previous one handed out, which only its hash is left of.
      const fromMemory = tokens.get(message.token)
      const inherited = fromMemory === undefined ? yield* keptToken(message.token) : undefined
      const issued = fromMemory ?? inherited?.issued
      const existing = sessions.get(message.workerId)
      const reason = enrollmentRefusal({ issued, existing, workerId: message.workerId, heartbeatMs: options.heartbeatMs, now: WallClock.currentTimeMillis() })
      if (reason !== undefined) return yield* deny(connection, message.workerId, { reason, cause: 'signed-out' })
      // The version is settled before the token is spent: a worker whose first Hello named an incompatible version still
      // presents the same enrollment after it is upgraded, instead of needing a fresh token.
      const wireVersion = negotiateFleetWireVersion(message.wireVersions)
      if (wireVersion === undefined)
        return yield* deny(connection, message.workerId, { reason: noCommonWireVersion, cause: outdatedSide(message.wireVersions) })
      // A bound token is spent by its join, wherever it is kept; an unbound one stays usable until it expires.
      if (issued?.workerId !== undefined) yield* revokeToken(message.token)
      const session: WorkerSession = {
        id: message.workerId,
        capabilities: message.capabilities,
        connection,
        cachedBlobs: new Set(message.cachedBlobs),
        pending: new Map(),
        streams: new Map(),
        buffered: 0,
        tunnels: new Map(),
        tickets: new Map(),
        covered: new Set(),
        kept: new Map(),
        keptBusy: new Set(),
        epoch: ++sessionEpoch,
        runs: [],
        lastHeardAt: WallClock.currentTimeMillis(),
        reading: message.reading,
        status: 'live',
        draining: false,
        rejoinToken: undefined,
        bound: issued?.workerId === message.workerId,
      }
      // A live session of this id got past the refusal, so it has been silent for more than two heartbeats: the worker
      // that restarted under the id takes it over, and the session it left ends with what that connection still owed.
      const replaced = existing?.status === 'live' ? markLost(existing, 'replaced by a new connection of the same worker id') : Effect.void
      /**
       * The token this worker comes back with: bound to its id and spent by that rejoin, which hands out the next one.
       * A day is long enough for a machine that was rebooting, and a worker id that is already connected cannot use it
       * (`enrollmentRefusal` refuses a live id), so the window is not a way in. The session keeps it, so a drain can
       * revoke the exact token its `Welcome` handed out and leave every other token alone. Only its hash outlives this
       * process, in the rejoin file a coordinator keeps its tokens in.
       */
      const rejoinToken = Effect.gen(function* () {
        const now = WallClock.currentTimeMillis()
        for (const [token, issuedToken] of tokens) if (issuedToken.expiresAt < now) tokens.delete(token)
        const token = toHex(yield* random.randomBytes(24))
        tokens.set(token, { expiresAt: now + rejoinTokenTtlMs, workerId: session.id })
        session.rejoinToken = token
        yield* keepToken(token, { expiresAt: now + rejoinTokenTtlMs, workerId: session.id })

        return token
      })
      // Welcome before the session is reachable: a caller that finds it (`processes.list` asks every live worker) or syncs
      // on WorkerJoined must never send a frame before the handshake, which the worker fails on after its token is spent.
      return yield* Effect.as(
        Effect.andThen(
          replaced,
          Effect.flatMap(rejoinToken, current =>
            Effect.andThen(
              connection.send({ _tag: 'Welcome', heartbeatMs: options.heartbeatMs, wireVersion, rejoinToken: current }),
              Effect.andThen(
                Effect.andThen(
                  Effect.sync(() => sessions.set(session.id, session)),
                  sighted(session),
                ),
                Effect.sync(() => publish({ _tag: 'WorkerJoined', workerId: session.id })),
              ),
            ),
          ),
        ),
        session,
      )
    })

  const stop = Effect.succeed(undefined)

  /** Routes one frame; yields the session to keep reading with, or undefined once the connection should stop being read. */
  const receive = (
    connection: Connection,
    session: WorkerSession | undefined,
    frame: string | Uint8Array,
  ): Effect.Effect<WorkerSession | undefined, never, Digest.Digest | FileSystem.FileSystem | Path.Path> =>
    Effect.flatMap(decodeInbound(frame), decoded => {
      // A frame that does not decode is a fault in one side's build, never something to skip: whatever waits for it would
      // wait forever. The log and the close name its tag and size, never its content, which may be a file or a secret.
      if (Result.isFailure(decoded))
        return Effect.logWarning(
          `fleet: closing ${session === undefined ? 'an unenrolled connection' : `worker ${session.id}`}: ${decoded.failure.message}`,
        ).pipe(Effect.andThen(connection.close(1003, `unreadable ${decoded.failure.frame}`)), Effect.andThen(stop))
      const message = decoded.success
      if (session === undefined) {
        if (message._tag !== 'Hello') return Effect.andThen(connection.close(1008, 'send Hello with an enrollment token first'), stop)
        return enroll(connection, message)
      }
      if (session.status === 'lost') return stop
      session.lastHeardAt = WallClock.currentTimeMillis()
      if (message._tag === 'Heartbeat' || message._tag === 'Hello') {
        // A heartbeat repeats the last reading its own slower probe took; an absent one says nothing new, never zero.
        if (message.reading !== undefined) session.reading = message.reading
        return Effect.succeed(session)
      }
      if (message._tag === 'CacheReport') {
        // The worker's cache is the truth, this side's set only an estimate: it dropped these blobs, so forget them.
        // The frame is unsolicited and carries no request id, so nothing is answered and nothing is closed on it.
        for (const hash of message.removedBlobs) session.cachedBlobs.delete(hash)
        session.runs = message.runs
        publish({ _tag: 'CacheReported', workerId: session.id, removedBlobs: message.removedBlobs.length, runs: message.runs.length })
        return Effect.succeed(session)
      }
      if (message._tag === 'Credit') {
        // The worker wrote more of a tunnel's bytes to its port; one for a tunnel already closed finds nothing.
        session.tunnels.get(message.requestId)?.gate.grant(message.n)
        return Effect.succeed(session)
      }
      if (message._tag === 'TunnelData' || message._tag === 'TunnelClose') {
        // A tunnel the host already closed may still receive the bytes in flight: nothing reads them, so they are dropped.
        const tunnel = session.tunnels.get(message.tunnelId)
        if (tunnel === undefined) return Effect.succeed(session)
        if (message._tag === 'TunnelData') {
          if (Queue.offerUnsafe(tunnel.queue, message.data)) {
            tunnel.held += 1
            session.buffered += 1
            return Effect.succeed(session)
          }
          // The queue holds the window this side granted: a full one means the worker sent bytes it was given no credit
          // for. Holding them would make the host's memory the worker's to grow, so the tunnel closes, as a stream fails.
          const reason = `worker ${session.id} sent tunnel bytes past the credit its tunnel was granted; update it (notre upgrade) and rejoin`
          Queue.failCauseUnsafe(tunnel.queue, Cause.fail(new WorkerUnavailable({ workerId: session.id, message: reason })))
          tunnel.gate.release()
          session.tunnels.delete(message.tunnelId)
          return Effect.as(session.connection.send({ _tag: 'TunnelClose', tunnelId: message.tunnelId, reason }), session)
        }
        session.tunnels.delete(message.tunnelId)
        tunnel.gate.release()
        if (message.reason === undefined) Queue.endUnsafe(tunnel.queue)
        else Queue.failCauseUnsafe(tunnel.queue, Cause.fail(new WorkerUnavailable({ workerId: session.id, message: message.reason })))
        return Effect.succeed(session)
      }
      const stream = session.streams.get(message.requestId)
      if (
        stream !== undefined &&
        (message._tag === 'Output' || message._tag === 'Collected' || message._tag === 'Changed' || message._tag === 'StreamDone' || message._tag === 'Failed')
      ) {
        if (!Queue.offerUnsafe(stream.queue, message)) {
          // The queue holds the credit this side granted plus the one-off frames: a full one means the worker sent output
          // it was given no credit for. Holding it would make the host's memory the worker's to grow, so the stream fails.
          const reason = `worker ${session.id} sent output past the credit its stream was granted; update it (notre upgrade) and rejoin`
          Queue.failCauseUnsafe(stream.queue, Cause.fail(new WorkerUnavailable({ workerId: session.id, message: reason })))
          session.streams.delete(message.requestId)
          return Effect.as(session.connection.send({ _tag: 'Cancel', requestId: message.requestId }), session)
        }
        stream.held += 1
        session.buffered += 1
        if (message._tag !== 'Output' && message._tag !== 'Collected' && message._tag !== 'Changed') {
          Queue.endUnsafe(stream.queue)
          session.streams.delete(message.requestId)
          publish({ _tag: 'RequestSettled', workerId: session.id, requestId: message.requestId })
        }
        return Effect.succeed(session)
      }
      const pending = session.pending.get(message.requestId)
      if (pending === undefined) {
        publish({ _tag: 'StaleReplyRejected', workerId: session.id, requestId: message.requestId })
        return Effect.succeed(session)
      }
      session.pending.delete(message.requestId)
      Deferred.doneUnsafe(pending, Effect.succeed(message))
      publish({ _tag: 'RequestSettled', workerId: session.id, requestId: message.requestId })
      return Effect.succeed(session)
    })

  const serveConnection = (socket: Socket.Socket) =>
    Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* socket.writer
        // One frame at a time: a content frame deflates off the event loop, and a frame sent after it must not overtake it.
        const sending = yield* Semaphore.make(1)
        const connection: Connection = {
          send: message => Effect.ignore(sending.withPermit(Effect.flatMap(encodeOutbound(message), frame => writer.write(frame)))),
          close: (code, reason) => Effect.ignore(writer.write(new Socket.CloseEvent(code, reason))),
        }
        const { pull } = yield* socket.reader
        let session: WorkerSession | undefined
        let reading = true
        /**
         * A connection that stopped being read ends its session, unless a newer connection of the same id replaced it (that
         * one is in `sessions` instead) or its session was already lost (`markLost` is idempotent). The lease still covers
         * the other failure: a frozen or partitioned worker keeps its socket open and sends nothing.
         */
        const closed = Effect.suspend(() =>
          session === undefined || sessions.get(session.id) !== session ? Effect.void : markLost(session, `worker ${session.id} closed its connection`),
        )
        yield* Effect.ensuring(
          Effect.gen(function* () {
            while (reading) {
              for (const frame of yield* pull) {
                session = yield* receive(connection, session, frame)
                reading = session !== undefined
                if (!reading) break
              }
            }
          }),
          closed,
        )
      }),
    ).pipe(Effect.ignore)

  const streamWindow = Math.max(1, options.streamWindow ?? defaultStreamWindow)
  const tunnelWindow = Math.max(1, options.tunnelWindow ?? defaultTunnelWindow)

  const listen = options.listen ?? nodeListen
  const listenInput = {
    port: options.port ?? 0,
    host: options.host ?? '127.0.0.1',
    maxPayloadBytes: options.maxPayloadBytes ?? 256 * 1024 * 1024,
    webPort: options.webPort,
  }
  // The listener lives in its own scope: a handed-over coordinator closes it to free the port for its successor while
  // the connections it already serves keep running until their work ends (`handOver`).
  const coordinatorScope = yield* Effect.scope
  const listenerScope = yield* Scope.fork(coordinatorScope)
  let listening = false
  const claim: PortClaimAnswer =
    listenInput.port === 0 || options.portClaim === undefined
      ? { _tag: 'Ours' }
      : yield* claimPort({ directory: options.portClaim.directory, port: listenInput.port, owner: options.portClaim.owner })
  if (claim._tag === 'Theirs')
    yield* Effect.logWarning(
      `fleet: port ${listenInput.port} belongs to the coordinator of ${claim.owner}, so this one does not listen; give this installation its own fleet.listen.port, or delete ${claim.file} if ${claim.owner} is no longer used`,
    )
  const theirs = claim._tag === 'Theirs'
  const firstBind = theirs ? undefined : yield* Effect.exit(listen(listenInput).pipe(Scope.provide(listenerScope)))
  // A pinned port another process still holds is a `notre serve` handover: the successor boots before its predecessor
  // exits. Failing here excluded the plugin for the successor's whole life once the predecessor left (2026-12-18).
  if (firstBind !== undefined && Exit.isFailure(firstBind) && !(listenInput.port !== 0 && Option.exists(Cause.findErrorOption(firstBind.cause), addressInUse)))
    return yield* Effect.failCause(firstBind.cause)
  const boundPort = firstBind !== undefined && Exit.isSuccess(firstBind) ? portOf(firstBind.value.address) : listenInput.port
  const serving = yield* Effect.forkScoped(
    theirs
      ? Effect.never
      : (firstBind !== undefined && Exit.isSuccess(firstBind)
          ? Effect.succeed(firstBind.value)
          : listen(listenInput).pipe(
              Scope.provide(listenerScope),
              Effect.retry({ schedule: rebindEvery, while: addressInUse }),
              Effect.withSpan('coordinator rebind', { attributes: { port: listenInput.port } }),
            )
        ).pipe(
          Effect.tap(() => Effect.sync(() => (listening = true))),
          Effect.flatMap(server => server.run(serveConnection)),
        ),
  )

  const liveSession = (workerId: string) =>
    Effect.suspend(() => {
      const session = sessions.get(workerId)
      return session?.status === 'live' ? Effect.succeed(session) : Effect.fail(new WorkerUnavailable({ workerId, message: 'worker is not connected' }))
    })

  /** Fails once `session` has been silent for a lease this process was awake to hear. */
  const watchLease = (session: WorkerSession) =>
    Effect.suspend(() => {
      const everyMs = Math.max(10, Math.floor(options.leaseTtlMs / 5))
      const reading = () => ({ now: WallClock.currentTimeMillis(), heardAt: session.lastHeardAt })
      const silence = leaseSilence({ leaseTtlMs: options.leaseTtlMs, heartbeatMs: options.heartbeatMs, everyMs, ...reading() })
      return Effect.suspend(() => {
        const at = reading()
        if (silence.read(at) <= options.leaseTtlMs) return Effect.void
        const silentForMs = at.now - at.heardAt
        return Effect.andThen(
          markLost(session, `lease expired after ${silentForMs} ms of silence`),
          Effect.fail(new LeaseExpired({ workerId: session.id, silentForMs })),
        )
      }).pipe(Effect.repeat(Schedule.spaced(everyMs)), Effect.andThen(Effect.never))
    })

  /**
   * Whether an admission still names the live session it was taken on. A session that was replaced, lost or drained does
   * not carry its tickets over: the work fails before it spawns anything there instead of running on a machine nobody
   * reserved.
   */
  const admissionHeld = (session: WorkerSession, admission: Admission): WorkerUnavailable | undefined => {
    const held = admissions.get(admission.ticket)
    if (held === undefined) return new WorkerUnavailable({ workerId: session.id, message: 'this work no longer holds the slot it was admitted with; retry it' })
    if (held.session !== session || held.epoch !== session.epoch || session.status !== 'live')
      return new WorkerUnavailable({
        workerId: session.id,
        message: 'the worker reconnected after this work was admitted; retry it so it runs on the session that joined',
        hint: 'Retry the call: the worker was admitted again under its id, and an admitted slot is never transferred to it.',
      })
    return undefined
  }

  /** One request to a worker, valid only while its lease holds. A reply that arrives after expiry finds no pending entry and is rejected. */
  const request = (session: WorkerSession, build: (requestId: string) => CoordinatorMessage, countedBy?: Admission | 'reading') =>
    Effect.gen(function* () {
      const requestId = yield* random.uuidV4()
      const reply = yield* Deferred.make<WorkerMessage, WorkerUnavailable>()
      session.pending.set(requestId, reply)
      // The ticket already counts this work's frames: recording the id keeps one unit of work one slot on every reply.
      // A reading of the machine is no work at all: an open Fleet page would otherwise fill a one-slot worker.
      if (countedBy !== undefined) session.covered.add(requestId)
      yield* session.connection.send(build(requestId))
      return yield* Effect.raceFirst(Deferred.await(reply), watchLease(session)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            session.pending.delete(requestId)
            session.covered.delete(requestId)
          }),
        ),
      )
    })

  const unexpectedReply = (session: WorkerSession, reply: WorkerMessage) => {
    const message = reply._tag === 'Failed' ? reply.message : `unexpected ${reply._tag}`
    return Effect.andThen(markLost(session, message), Effect.fail(new WorkerUnavailable({ workerId: session.id, message })))
  }

  const syncSnapshot = Effect.fn('worker sync-snapshot')(function* (workerId: string, snapshot: Snapshot, admission?: Admission) {
    yield* Effect.annotateCurrentSpan({ workerId, snapshotId: snapshot.id, files: snapshot.manifest.length })
    const session = yield* liveSession(workerId)
    if (admission !== undefined) {
      const lost = admissionHeld(session, admission)
      if (lost !== undefined) return yield* lost
    }
    const need = yield* request(session, requestId => ({ _tag: 'Prepare', requestId, snapshotId: snapshot.id, manifest: snapshot.manifest }), admission)
    if (need._tag !== 'Need') return yield* unexpectedReply(session, need)
    const sizes = new Map(snapshot.manifest.map(entry => [entry.hash, entry.size]))
    const planned = blobBatches(need.missing, sizes, options.blobBatchBytes ?? defaultBlobBatchBytes)
    // A worker that holds every blob still has to materialize the snapshot, and the last batch is what tells it to.
    const batches = planned.length === 0 ? [[]] : planned
    let blobs = 0
    let bytes = 0
    for (const [index, batch] of batches.entries()) {
      // Read only this batch, then wait for its Ready before the next: the reply is the backpressure, so the encoder
      // never holds the event loop — nor the lease watcher — for the whole workspace.
      const sent = yield* Effect.forEach(batch, hash => Effect.map(snapshot.readBlob(hash), content => ({ hash, content })), { concurrency: 4 })
      const ready = yield* request(
        session,
        requestId => {
          const frame: Extract<CoordinatorMessage, { _tag: 'Blobs' }> = { _tag: 'Blobs', requestId, snapshotId: snapshot.id, blobs: sent }
          return index === batches.length - 1 ? frame : { ...frame, final: false }
        },
        admission,
      )
      if (ready._tag !== 'Ready') return yield* unexpectedReply(session, ready)
      blobs += sent.length
      bytes += sent.reduce((total, blob) => total + blob.content.byteLength, 0)
    }
    for (const entry of snapshot.manifest) session.cachedBlobs.add(entry.hash)
    const stats: SyncStats = { workerId, blobs, bytes }
    publish({ _tag: 'SnapshotSynced', workerId, snapshotId: snapshot.id, blobs: stats.blobs, bytes: stats.bytes })
    yield* Effect.annotateCurrentSpan({ blobs: stats.blobs, bytes: stats.bytes, batches: batches.length })

    return stats
  })

  /**
   * Asks a worker to delete a materialized snapshot. It is fire-and-forget: the worker deletes it once no shard still runs
   * in it, keeps it when started with `--keep-run-directories`, and a disconnected worker has no directory to clean.
   * A clean-up passes `keepPictures`, so the pictures a run made there outlive the directory.
   */
  const releaseSnapshot = (workerId: string, snapshotId: string, options: { readonly keepPictures?: boolean } = {}) =>
    Effect.suspend(() => {
      const session = sessions.get(workerId)
      return session?.status === 'live' ? session.connection.send({ _tag: 'Release', snapshotId, ...options }) : Effect.void
    })

  const runShard = Effect.fn('worker run-shard')(function* (input: {
    readonly workerId: string
    readonly snapshotId: string
    readonly shard: number
    readonly attempt: number
    readonly files: ReadonlyArray<string>
    /** The installation's per-file argv template, sent with the frame; absent keeps a worker on `node <file>`. */
    readonly command?: ReadonlyArray<string> | undefined
    /**
     * The architecture this shard needs. Checked against the session that is live now — a worker that rejoined under its id
     * on another machine attests another architecture — so a replacement is asked for instead of a frame it cannot run.
     */
    readonly arch?: string | undefined
  }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, shard: input.shard, attempt: input.attempt, files: input.files.length })
    const session = yield* liveSession(input.workerId)
    if (!PlacementCapabilities.attests(session.capabilities, input)) {
      const attested = session.capabilities.arch
      return yield* new WorkerUnavailable({
        workerId: input.workerId,
        message: `${input.workerId} runs ${attested === undefined ? 'an unattested architecture' : attested}, and this shard needs ${input.arch}`,
        hint: 'Send the shard to a worker attesting that architecture (`notre fleet workers` shows each one), or omit arch to run it anywhere.',
      })
    }
    publish({ _tag: 'ShardDispatched', workerId: input.workerId, shard: input.shard, attempt: input.attempt })
    const left = leftMsOf(input.workerId)
    if (left === 0) return yield* hoursEnded(input.workerId)
    const asked = request(session, (requestId): CoordinatorMessage => ({
      _tag: 'RunShard',
      requestId,
      snapshotId: input.snapshotId,
      leaseId: `${input.shard}:${input.attempt}`,
      files: input.files,
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(left === null ? {} : { timeoutMs: left }),
    }))
    // The worker stops the shard at the end of its host's hours; the caller runs it again elsewhere.
    const done = yield* left === null ? asked : Effect.timeoutOrElse(asked, { duration: left, orElse: () => Effect.fail(hoursEnded(input.workerId)) })
    if (done._tag !== 'ShardDone') return yield* unexpectedReply(session, done)

    return done.results
  })

  /** The session a command may use, and how long it may take there: checked again right before its frame is sent. */
  const commandSession = Effect.fnUntraced(function* (input: CommandRequest) {
    const session = yield* liveSession(input.workerId)
    if (input.admission !== undefined) {
      const lost = admissionHeld(session, input.admission)
      if (lost !== undefined) return yield* lost
    }
    if (!PlacementCapabilities.attests(session.capabilities, input)) {
      const attested = session.capabilities.arch
      return yield* new WorkerUnavailable({
        workerId: input.workerId,
        message: `${input.workerId} runs ${attested === undefined ? 'an unattested architecture' : attested}, and this command needs ${input.arch}`,
        hint: 'Send the command to a worker attesting that architecture (`notre fleet workers` shows each one), or omit arch to run it anywhere.',
      })
    }
    const timeoutMs = yield* withinHours(input.workerId, input.timeoutMs)

    return { session, timeoutMs }
  })

  const runCommand = Effect.fn('worker run-command')(function* (input: CommandRequest & { readonly snapshotId: string }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, snapshotId: input.snapshotId })
    const { session, timeoutMs } = yield* commandSession(input)
    const done = yield* request(
      session,
      requestId => ({
        _tag: 'RunCommand',
        requestId,
        snapshotId: input.snapshotId,
        command: input.command,
        cwd: input.cwd,
        timeoutMs,
      }),
      input.admission,
    )
    if (done._tag !== 'CommandDone') return yield* unexpectedReply(session, done)

    return done.result
  })

  /**
   * Runs a command in the folder the worker keeps for this workspace. When that folder held a known snapshot, the frame
   * carries the difference and the command together: one round trip. Answers none when the folder cannot be used (an
   * older worker, another command in it): the caller then syncs a new copy.
   */
  const runInKeptFolder = Effect.fn('worker run-kept')(function* (input: CommandRequest & { readonly folder: string; readonly snapshot: Snapshot }) {
    const { folder, snapshot, admission } = input
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, snapshotId: snapshot.id, files: snapshot.manifest.length })
    const { session, timeoutMs } = yield* commandSession(input)
    if (session.capabilities.keepsFolders !== true || session.keptBusy.has(folder)) return Option.none<CommandResult>()
    const cap = options.blobBatchBytes ?? defaultBlobBatchBytes
    const sizes = new Map(snapshot.manifest.map(entry => [entry.hash, entry.size]))
    let blobs = 0
    let bytes = 0
    const read = (hashes: ReadonlyArray<string>) =>
      Effect.forEach(hashes, hash => Effect.map(snapshot.readBlob(hash), content => ({ hash, content })), { concurrency: 4 }).pipe(
        Effect.tap(sent =>
          Effect.sync(() => {
            blobs += sent.length
            bytes += sent.reduce((total, blob) => total + blob.content.byteLength, 0)
          }),
        ),
      )
    const run = (carried: Pick<Extract<CoordinatorMessage, { _tag: 'RunKept' }>, 'base' | 'changed' | 'removed' | 'blobs'>) =>
      Effect.suspend(() => {
        // Before the frame, not after the answer: a cache report may arrive while the command runs, and what it dropped
        // must stay forgotten. A hash noted here that the worker lacks after all is refused as `unknown` and sent then.
        for (const entry of carried.changed ?? snapshot.manifest) session.cachedBlobs.add(entry.hash)
        return request(
          session,
          requestId => ({
            _tag: 'RunKept',
            requestId,
            folder,
            snapshotId: snapshot.id,
            ...carried,
            command: input.command,
            cwd: input.cwd,
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
          }),
          admission,
        )
      })
    const whole = Effect.gen(function* () {
      const need = yield* request(session, requestId => ({ _tag: 'Prepare', requestId, snapshotId: snapshot.id, manifest: snapshot.manifest }), admission)
      if (need._tag !== 'Need') return yield* unexpectedReply(session, need)
      const batches = blobBatches(need.missing, sizes, cap)
      yield* Effect.annotateCurrentSpan({ batches: batches.length })
      // A few batches under way at once: the worker stores one while the next is read and travels. All are answered before
      // the command leaves, since the worker refuses a command whose files it does not hold.
      yield* Effect.forEach(
        batches.slice(0, -1),
        batch =>
          Effect.gen(function* () {
            const sent = yield* read(batch)
            const ready = yield* request(session, requestId => ({ _tag: 'Blobs', requestId, snapshotId: snapshot.id, blobs: sent, final: false }), admission)
            if (ready._tag !== 'Ready') return yield* unexpectedReply(session, ready)
          }),
        { concurrency: batchesUnderWay, discard: true },
      )
      // The last batch travels with the command, which saves its round trip.
      return yield* run({ blobs: yield* read(batches.at(-1) ?? []) })
    })
    const attempt = Effect.gen(function* () {
      const base = session.kept.get(folder)
      // Forgotten until this command is answered: an interrupted one leaves the folder at a snapshot this side cannot name.
      session.kept.delete(folder)
      if (base !== undefined) {
        const { changed, removed } = SnapshotFiles.difference(base.manifest, snapshot.manifest)
        const missing = [...new Set(changed.map(entry => entry.hash))].filter(hash => !session.cachedBlobs.has(hash))
        if (blobBatches(missing, sizes, cap).length <= 1) {
          const reply = yield* run({ base: base.id, changed, removed, blobs: yield* read(missing) })
          if (reply._tag !== 'KeptRefused' || reply.reason !== 'unknown') return reply
        }
      }
      return yield* whole
    })
    session.keptBusy.add(folder)
    const reply = yield* attempt.pipe(Effect.ensuring(Effect.sync(() => session.keptBusy.delete(folder))))
    if (reply._tag === 'KeptRefused') {
      yield* Effect.annotateCurrentSpan({ refused: reply.reason })
      return Option.none<CommandResult>()
    }
    if (reply._tag !== 'CommandDone') return yield* unexpectedReply(session, reply)
    session.kept.set(folder, { id: snapshot.id, manifest: snapshot.manifest })
    const [oldest] = session.kept.keys()
    if (session.kept.size > rememberedKeptFolders && oldest !== undefined) session.kept.delete(oldest)
    publish({ _tag: 'SnapshotSynced', workerId: input.workerId, snapshotId: snapshot.id, blobs, bytes })
    yield* Effect.annotateCurrentSpan({ blobs, bytes })

    return Option.some(reply.result)
  })

  /**
   * Streams one program's frames from a live worker. The stream ends when the worker sends `StreamDone`/`Failed`; an
   * interrupted consumer sends `Cancel` (the worker closes the request's scope, which kills the process group), and a
   * silent worker's lease fails the stream instead of hanging it.
   */
  const runStream = (input: {
    readonly workerId: string
    readonly snapshotId: string
    readonly binary: string
    readonly args: ReadonlyArray<string>
    readonly setup?: ReadonlyArray<string> | undefined
    readonly env: Readonly<Record<string, string | null>>
    readonly stdin: string | null
    readonly keepStdinOpen?: boolean | undefined
    readonly cwd: string
    readonly timeoutMs: number | undefined
    readonly collect?: ReadonlyArray<string> | undefined
    /** Values sealed to the worker's `sealKey` (`sealKeyOf`), opened only in its memory. */
    readonly secrets?: ReadonlyArray<{ readonly env: string; readonly envelope: SealedEnvelope }> | undefined
    /** The slot this stream was admitted with: verified before the `RunStream` frame is sent. */
    readonly admission?: Admission | undefined
  }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const session = yield* liveSession(input.workerId)
        if (input.admission !== undefined) {
          const lost = admissionHeld(session, input.admission)
          if (lost !== undefined) return yield* lost
        }
        const unsupported = streamsUnsupported(input.workerId, session.capabilities)
        if (unsupported !== undefined) return yield* unsupported
        // The worker gives the setup and the program the whole timeout each.
        const timeoutMs = yield* withinHours(input.workerId, input.timeoutMs, input.setup === undefined ? 1 : 2)
        const requestId = yield* random.uuidV4()
        // Never full while the worker keeps to its credit: at most `streamWindow` unconsumed `Output` frames, plus the
        // one-off frames no credit gates. A worker that overruns it fails its stream (`receive`), it never grows the host.
        const queue = yield* Queue.bounded<StreamFrame, WorkerUnavailable | LeaseExpired | Cause.Done>(streamWindow + unmeteredStreamFrames)
        const entry: StreamEntry = { queue, held: 0 }
        session.streams.set(requestId, entry)
        // A stream admitted with a ticket is covered by it, exactly as a command's pending entry is.
        if (input.admission !== undefined) session.covered.add(requestId)
        let frame: Extract<CoordinatorMessage, { _tag: 'RunStream' }> = {
          _tag: 'RunStream',
          requestId,
          credit: streamWindow,
          snapshotId: input.snapshotId,
          binary: input.binary,
          args: [...input.args],
          env: input.env,
          stdin: input.stdin,
          cwd: input.cwd,
          timeoutMs,
        }
        // Absent stays absent: a worker from before either key ignores it instead of failing the frame.
        if (input.setup !== undefined) frame = { ...frame, setup: [...input.setup] }
        if (input.keepStdinOpen === true) frame = { ...frame, keepStdinOpen: true }
        if (input.collect !== undefined) frame = { ...frame, collect: [...input.collect] }
        if (input.secrets !== undefined) frame = { ...frame, secrets: [...input.secrets] }
        yield* session.connection.send(frame)
        const finished = yield* Ref.make(false)
        const watcher = yield* Effect.forkDetach(watchLease(session).pipe(Effect.catch(error => Queue.failCause(queue, Cause.fail(error)))))

        /** `Output` frames the consumer took, returned in `Credit` batches. */
        const returned = makeCreditReturn(streamWindow, n => session.connection.send({ _tag: 'Credit', requestId, n }))

        return Stream.fromQueue(queue).pipe(
          Stream.tap(frame => {
            entry.held -= 1
            session.buffered -= 1
            if (frame._tag === 'StreamDone' || frame._tag === 'Failed') return Ref.set(finished, true)
            return frame._tag === 'Output' ? returned.consumed : Effect.void
          }),
          Stream.ensuring(
            Effect.gen(function* () {
              yield* Fiber.interrupt(watcher)
              // Frames a cancelled or failed stream never handed over are dropped with it.
              session.buffered -= entry.held
              entry.held = 0
              if (yield* Ref.get(finished)) return
              yield* session.connection.send({ _tag: 'Cancel', requestId })
              session.streams.delete(requestId)
              session.covered.delete(requestId)
            }),
          ),
        )
      }),
    )

  /** A refusal a worker sent instead of running a workspace frame: what it refused, and the step that recovers from it. */
  const workspaceRefused = (session: WorkerSession, workspaceId: string, reply: WorkerMessage) =>
    reply._tag === 'WorkspaceRefused'
      ? new WorkspaceRefusal({
          workspaceId,
          reason: reply.reason,
          message: `worker ${session.id} refused ${reply.reason}`,
          hint: reply.hint,
        })
      : undefined

  /** A draining worker starts nothing new, so a placement must pick a live target instead of queueing on this one. */
  const refuseDraining = (session: WorkerSession, workspaceId: string) =>
    session.draining
      ? Option.some(
          new WorkspaceRefusal({
            workspaceId,
            reason: 'worker-draining',
            message: `worker ${session.id} is draining`,
            hint: "Pick a worker that is not draining (`notre fleet hosts` shows each one's state), then move the workspace there.",
          }),
        )
      : Option.none<WorkspaceRefusal>()

  /** A placed workspace stays until it is moved, so nothing can promise it ends inside a host's allowed hours. */
  const refuseLimitedHours = (workerId: string, workspaceId: string) =>
    fits(workerId, undefined)
      ? Option.none<WorkspaceRefusal>()
      : Option.some(
          new WorkspaceRefusal({
            workspaceId,
            reason: 'limited-hours',
            message: `worker ${workerId} takes work only in its allowed hours, and a placed workspace has no end`,
            hint: `Pick a worker without hours (\`notre fleet hosts\` shows them), or lift them: \`notre fleet hours ${workerId} --always\`.`,
          }),
        )

  /**
   * Uploads a workspace to a worker at one epoch, resuming wherever the worker already holds files: a transfer that
   * broke halfway re-sends the file it stopped in, never the whole workspace. The root it stages is inert until
   * `activateWorkspace` makes it the workspace's active root.
   */
  const stageWorkspace = Effect.fn('worker stage-workspace')(function* (input: {
    readonly workerId: string
    readonly workspaceId: string
    readonly epoch: number
    readonly snapshot: Snapshot
  }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, workspaceId: input.workspaceId, epoch: input.epoch, files: input.snapshot.manifest.length })
    const session = yield* liveSession(input.workerId)
    const draining = refuseDraining(session, input.workspaceId)
    if (Option.isSome(draining)) return yield* draining.value
    const limited = refuseLimitedHours(input.workerId, input.workspaceId)
    if (Option.isSome(limited)) return yield* limited.value
    const chunks = WorkspaceTransfer.chunkPlan(input.snapshot.manifest)

    const state = yield* request(session, requestId => ({
      _tag: 'StageWorkspace',
      requestId,
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      manifest: input.snapshot.manifest,
    }))
    if (state._tag !== 'StageState') {
      const denial = workspaceRefused(session, input.workspaceId, state)
      if (denial !== undefined) return yield* denial
      return yield* unexpectedReply(session, state)
    }

    for (let index = state.nextChunk; index < chunks.length; index += 1) {
      const planned = chunks[index]
      if (planned === undefined) break
      const files = yield* Effect.forEach(
        planned,
        entry => Effect.map(input.snapshot.readBlob(entry.hash), content => ({ path: entry.path, hash: entry.hash, content })),
        { concurrency: 4 },
      )
      const accepted = yield* request(session, requestId => ({
        _tag: 'StageChunk',
        requestId,
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        index,
        files,
      }))
      if (accepted._tag !== 'ChunkAccepted') {
        const denial = workspaceRefused(session, input.workspaceId, accepted)
        if (denial !== undefined) return yield* denial
        return yield* unexpectedReply(session, accepted)
      }
    }

    const committed = yield* request(session, requestId => ({ _tag: 'StageCommit', requestId, workspaceId: input.workspaceId, epoch: input.epoch }))
    if (committed._tag !== 'Staged') {
      const denial = workspaceRefused(session, input.workspaceId, committed)
      if (denial !== undefined) return yield* denial
      return yield* unexpectedReply(session, committed)
    }

    publish({
      _tag: 'WorkspaceStaged',
      workerId: input.workerId,
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      files: committed.files,
      bytes: committed.bytes,
      resumedFrom: state.nextChunk,
    })
    return {
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      chunks: chunks.length,
      resumedFrom: state.nextChunk,
      files: committed.files,
      bytes: committed.bytes,
    }
  })

  /** Makes a committed staging root the workspace's active root, fencing the epoch that held it. Nothing runs before it. */
  const activateWorkspace = Effect.fn('worker activate-workspace')(function* (input: {
    readonly workerId: string
    readonly workspaceId: string
    readonly epoch: number
  }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, workspaceId: input.workspaceId, epoch: input.epoch })
    const session = yield* liveSession(input.workerId)
    const activated = yield* request(session, requestId => ({
      _tag: 'ActivateWorkspace',
      requestId,
      workspaceId: input.workspaceId,
      epoch: input.epoch,
    }))
    if (activated._tag !== 'Activated') {
      const denial = workspaceRefused(session, input.workspaceId, activated)
      if (denial !== undefined) return yield* denial
      return yield* unexpectedReply(session, activated)
    }

    publish({ _tag: 'WorkspaceActivated', workerId: input.workerId, workspaceId: input.workspaceId, epoch: input.epoch, root: activated.root })
    return { root: activated.root, previousEpoch: activated.previousEpoch }
  })

  /**
   * One allowlisted operation against the active root, by id and JSON input: the worker runs the same implementation
   * with its own root. A refused frame (a stale epoch, an unlisted operation) fails with `WorkspaceRefusal` and changes
   * nothing; the operation's own failure comes back encoded, for the caller to decode into its typed error.
   */
  const runWorkspaceOperation = Effect.fn('worker run-workspace-operation')(function* (input: {
    readonly workerId: string
    readonly workspaceId: string
    readonly epoch: number
    readonly operation: string
    readonly input: unknown
  }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, workspaceId: input.workspaceId, epoch: input.epoch, operation: input.operation })
    const session = yield* liveSession(input.workerId)
    const draining = refuseDraining(session, input.workspaceId)
    if (Option.isSome(draining)) return yield* draining.value
    const reply = yield* request(session, requestId => ({
      _tag: 'WorkspaceOp',
      requestId,
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      operation: input.operation,
      input: input.input,
    }))
    if (reply._tag === 'WorkspaceOutput') return { _tag: 'Output', output: reply.output } satisfies WorkspaceOperationResult
    if (reply._tag === 'WorkspaceFailed') return { _tag: 'Failed', error: reply.error } satisfies WorkspaceOperationResult
    const denial = workspaceRefused(session, input.workspaceId, reply)
    if (denial !== undefined) return yield* denial
    return yield* unexpectedReply(session, reply)
  })

  const toolsUnsupported = (workerId: string) =>
    new WorkerUnavailable({
      workerId,
      message: `worker ${workerId} runs a notrecode that cannot read or update its tools`,
      hint: 'Update NOTREcode on that machine (notre upgrade), then rejoin it with notre worker join.',
    })

  /**
   * Reads a worker's machine for the Host panel: what its own host monitor samples, answered over its session. Takes no
   * slot, so a busy worker still answers. A worker from before host readings is refused before anything is sent; one from
   * before the light reading is asked for the full one, cut to the same fields.
   */
  const readHost = Effect.fn('worker read-host')(function* (input: { readonly workerId: string; readonly ask: HostAsk }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, ask: input.ask._tag })
    const session = yield* liveSession(input.workerId)
    if (session.capabilities.readsHost !== true)
      return yield* new WorkerUnavailable({
        workerId: input.workerId,
        message: `worker ${input.workerId} runs a notrecode without machine readings`,
        hint: 'Update NOTREcode on that machine (notre upgrade), then rejoin it with notre worker join.',
      })
    if (input.ask._tag === 'Tools' && session.capabilities.readsTools !== true) return yield* toolsUnsupported(input.workerId)
    const ask: HostAsk = input.ask._tag === 'Status' && session.capabilities.readsStatus !== true ? { _tag: 'Metrics' } : input.ask
    const reply = yield* request(session, requestId => ({ _tag: 'ReadHost', requestId, ask }), 'reading')
    if (reply._tag === 'HostRead' && reply.answer._tag === input.ask._tag) return reply.answer
    if (reply._tag === 'HostRead' && reply.answer._tag === 'Metrics' && input.ask._tag === 'Status') {
      const { host, cpuPercent, load, memory, disk, unavailable } = reply.answer.metrics
      const status = { host, cpuPercent, load, memory, disk, ...(unavailable.length === 0 ? undefined : { unavailable }) }
      return { _tag: 'Status', status } satisfies HostAnswer
    }
    if (reply._tag === 'Failed') return yield* new WorkerUnavailable({ workerId: input.workerId, message: reply.message })
    return yield* unexpectedReply(session, reply)
  })

  /**
   * Raises one tool on a worker with the line a person approved. Counts as work the worker holds, so a drain waits for it.
   * The worker answers once the tool was read again, which a source build puts many minutes later.
   */
  const updateTool = Effect.fn('worker update-tool')(function* (input: { readonly workerId: string; readonly ask: ToolUpdateAsk }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, tool: input.ask.tool })
    const session = yield* liveSession(input.workerId)
    if (session.capabilities.readsTools !== true) return yield* toolsUnsupported(input.workerId)
    const reply = yield* request(session, requestId => ({ _tag: 'UpdateTool', requestId, ...input.ask }))
    if (reply._tag === 'ToolUpdated') return reply.answer
    if (reply._tag === 'Failed') return yield* new WorkerUnavailable({ workerId: input.workerId, message: reply.message })
    return yield* unexpectedReply(session, reply)
  })

  /**
   * One `processes` call on a worker's own supervisor (`processes.start { placement }` and what follows it). Needs no
   * slot: a dev server is not a job, and a worker full of shards still answers for the processes it runs.
   */
  const processCall = Effect.fn('worker process-call')(function* (input: { readonly workerId: string; readonly op: ProcessCallOp; readonly input: unknown }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId, op: input.op })
    const session = yield* liveSession(input.workerId)
    if (session.capabilities.processes !== true)
      return yield* new WorkerUnavailable({
        workerId: input.workerId,
        message: `worker ${input.workerId} runs a notrecode without placed processes`,
        hint: 'Update NOTREcode on that machine (notre upgrade), then rejoin it with notre worker join.',
      })
    // A start or a stop still counts, so a drain waits for it; a list is a reading.
    const reply = yield* request(
      session,
      requestId => ({ _tag: 'ProcessCall', requestId, op: input.op, input: input.input }),
      input.op === 'list' ? 'reading' : undefined,
    )
    if (reply._tag === 'ProcessAnswer') return { _tag: 'Output' as const, output: reply.output }
    if (reply._tag === 'ProcessFailed') return { _tag: 'Failed' as const, error: reply.error }
    if (reply._tag === 'Failed') return yield* new WorkerUnavailable({ workerId: input.workerId, message: reply.message })
    return yield* unexpectedReply(session, reply)
  })

  /**
   * A connection to `127.0.0.1:<port>` on a worker, carried over the session the worker opened: the host reaches a worker
   * port without the worker listening on anything public. Closing the scope closes the worker's end too.
   */
  const openTunnel = Effect.fn('worker open-tunnel')(function* (input: { readonly workerId: string; readonly port: number }) {
    const session = yield* liveSession(input.workerId)
    if (session.capabilities.tunnels !== true)
      return yield* new WorkerUnavailable({
        workerId: input.workerId,
        message: `worker ${input.workerId} runs a notrecode without port tunnels`,
        hint: 'Update NOTREcode on that machine (notre upgrade), then rejoin it with notre worker join.',
      })
    const tunnelId = yield* random.uuidV4()
    // Never full while the worker keeps to the window; a worker that overruns it has its tunnel closed (`receive`).
    const queue = yield* Queue.bounded<Uint8Array, WorkerUnavailable | Cause.Done>(tunnelWindow)
    const entry: TunnelEntry = { queue, held: 0, gate: makeCreditGate(tunnelWindow) }
    session.tunnels.set(tunnelId, entry)
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        // Bytes the host end never read are dropped with the tunnel, and a write paused on credit finds it closed.
        session.buffered -= entry.held
        entry.held = 0
        entry.gate.release()
        return session.tunnels.delete(tunnelId) && session.status === 'live' ? session.connection.send({ _tag: 'TunnelClose', tunnelId }) : Effect.void
      }),
    )
    yield* session.connection.send({ _tag: 'TunnelOpen', tunnelId, port: input.port, credit: tunnelWindow })
    const returned = makeCreditReturn(tunnelWindow, n =>
      session.status === 'live' && session.tunnels.has(tunnelId) ? session.connection.send({ _tag: 'Credit', requestId: tunnelId, n }) : Effect.void,
    )
    const closed = () => !(session.status === 'live' && session.tunnels.has(tunnelId))

    return {
      incoming: Stream.fromQueue(queue).pipe(
        Stream.tap(() => {
          entry.held -= 1
          session.buffered -= 1
          return returned.consumed
        }),
      ),
      /** Sends one chunk, waiting while the worker's end holds a full window it has not written to its port. */
      write: (data: Uint8Array) =>
        Effect.andThen(
          Effect.suspend(() => (closed() ? Effect.void : entry.gate.take)),
          Effect.suspend(() =>
            closed()
              ? Effect.fail(new WorkerUnavailable({ workerId: input.workerId, message: 'the tunnel is closed' }))
              : session.connection.send({ _tag: 'TunnelData', tunnelId, data }),
          ),
        ),
    }
  })

  const notrecodeSession = (workerId: string) =>
    Effect.flatMap(liveSession(workerId), session =>
      session.capabilities.startsNotrecode === true && session.capabilities.tunnels === true
        ? Effect.succeed(session)
        : Effect.fail(
            new WorkerUnavailable({
              workerId,
              message: `the NOTREcode on ${workerId} is too old to be started from here`,
              hint: 'Run `notre upgrade` on that machine, then choose it again.',
            }),
          ),
    )

  const forwards = yield* makeNotrecodeForwards({
    file: options.notrecodePortsFile,
    open: Effect.fnUntraced(function* (workerId: string) {
      const session = yield* notrecodeSession(workerId)
      const reply = yield* request(session, requestId => ({ _tag: 'FindNotrecode', requestId }))
      if (reply._tag !== 'NotrecodeFound') return yield* unexpectedReply(session, reply)
      if (reply.port === null) return yield* new WorkerUnavailable({ workerId, message: 'NOTREcode does not run on that machine' })
      return yield* openTunnel({ workerId, port: reply.port })
    }),
  })

  /**
   * Starts NOTREcode on a worker for `caller`, or finds the one that runs there, for the life of the scope: unless `keep`
   * is run before the scope closes, the worker undoes the start. The worker judges `caller` again for itself. The allowed
   * hours hold agents back and not that person: a start outside them lasts until they end next.
   */
  const startNotrecode = Effect.fn('worker start-notrecode')(function* (input: { readonly workerId: string; readonly caller: NotrecodeCaller }) {
    yield* Effect.annotateCurrentSpan({ workerId: input.workerId })
    const session = yield* notrecodeSession(input.workerId)
    const origin = yield* forwards
      .origin(input.workerId)
      .pipe(
        Effect.mapError(
          error =>
            new WorkerUnavailable({ workerId: input.workerId, message: `no local address could be opened for it: ${error.message}`, hint: 'Retry.' }),
        ),
      )
    const stopAt = roster.hoursEndAt(input.workerId, WallClock.currentTimeMillis())
    let start: string | undefined
    let settled = false
    const settle = (keep: boolean) =>
      Effect.suspend(() => {
        if (settled || start === undefined || session.status !== 'live') return Effect.void
        // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `start` is reassigned, and the callback needs it narrowed.
        const id = start
        return Effect.asVoid(request(session, requestId => ({ _tag: 'SettleNotrecode', requestId, start: id, keep, stopAt })))
      })
    // The worker also undoes an open start when its session ends, so a lost connection leaves nothing either.
    yield* Effect.addFinalizer(() => Effect.ignore(settle(false)))
    const reply = yield* request(session, requestId => {
      start = requestId
      return { _tag: 'StartNotrecode', requestId, caller: input.caller, origin, stopAt }
    })
    if (reply._tag === 'NotrecodeRefused') return yield* new NotrecodeRefused({ message: reply.message, hint: reply.hint })
    if (reply._tag !== 'NotrecodeStarted') return yield* unexpectedReply(session, reply)

    return {
      origin,
      /** The one-time code; wrapped here, where the frame is read, and never printed. */
      code: Redacted.make(reply.code),
      started: reply.started,
      /** The pairing is made: the server stays, until the machine's allowed hours end next. */
      keep: Effect.gen(function* () {
        if (session.status !== 'live')
          return yield* new WorkerUnavailable({ workerId: input.workerId, message: 'the connection ended before the start was kept' })
        yield* settle(true)
        settled = true
      }),
    }
  })

  /** Drops a workspace's staged and active roots on a worker; fire-and-forget, because a lost worker holds nothing. */
  const releaseWorkspace = (workerId: string, workspaceId: string) =>
    Effect.suspend(() => {
      const session = sessions.get(workerId)
      return session?.status === 'live' ? session.connection.send({ _tag: 'WorkspaceRelease', workspaceId }) : Effect.void
    })

  /**
   * The key a run's secrets are sealed to: only a live session that joined with a token bound to its id and advertised
   * one. Anything else is refused, never answered with an empty environment.
   */
  const sealKeyOf = (workerId: string) =>
    Effect.flatMap(liveSession(workerId), session => {
      if (!session.bound)
        return Effect.fail(
          new WorkerNotBound({
            workerId,
            message: `worker ${workerId} joined with a token not bound to its id, so no secret is sealed to it`,
            hint: `Bind or rejoin the worker: issue a token for its id (\`fleet.enroll { workerId: "${workerId}" }\`) and restart it with that token, or let it rejoin with the token its last session got.`,
          }),
        )
      if (session.capabilities.sealKey === undefined)
        return Effect.fail(
          new WorkerNotBound({
            workerId,
            message: `worker ${workerId} runs a notrecode from before sealed secrets`,
            hint: 'Update NOTREcode on the worker (`notre upgrade`), then rejoin it.',
          }),
        )
      return Effect.succeed(session.capabilities.sealKey)
    })

  const liveSessions = () => [...sessions.values()].filter(session => session.status === 'live')
  const liveCount = () => liveSessions().length

  return {
    url: `ws://${listenInput.host}:${boundPort}`,
    /** The free-disk floor this coordinator applies to every placement; a caller names it in its refusal. */
    minFreeDiskBytes,
    events,
    record: publish,
    /** Every host that ever joined, with its weight, pause and note: `fleet.hosts` and `fleet.hostSet` read and write it. */
    hosts: roster,
    /** Where `remote-processes.ts` keeps what it saw running on workers. */
    placedFile: options.placedFile,
    /** How many unexpired join tokens are bound to `workerId`: what forgetting it would revoke, and whether it may rejoin. */
    boundTokens,
    /** Whether a session under `workerId` is connected now. */
    isLive: (workerId: string) => sessions.get(workerId)?.status === 'live',
    /**
     * Forgets a host that is not connected: its roster record and every join token bound to its id, in memory and in the
     * rejoin file, so the machine comes back only with a fresh enrollment. Answers whether the roster knew it.
     */
    forget: (workerId: string) =>
      Effect.gen(function* () {
        for (const [token, issued] of tokens) if (issued.workerId === workerId) tokens.delete(token)
        let revoked = false
        for (const [sha256, token] of kept)
          if (token.workerId === workerId) {
            kept.delete(sha256)
            revoked = true
          }
        if (revoked) yield* keepTokens
        return yield* roster.forget(workerId)
      }),
    /**
     * A token is reusable until it expires; nothing revokes it earlier. With `workerId` it is bound to that id and spent
     * by the first join (what a provisioned machine gets). Expired ones are dropped as new ones are issued. Its hash goes
     * to the rejoin file too, so a restart between issuing and pasting it does not turn it into an unknown token.
     */
    issueEnrollmentToken: (ttlMs: number, issue: { readonly workerId?: string | undefined } = {}) =>
      Effect.gen(function* () {
        const bytes = yield* random.randomBytes(24)
        const now = WallClock.currentTimeMillis()
        for (const [token, issued] of tokens) if (issued.expiresAt < now) tokens.delete(token)
        const token = toHex(bytes)
        tokens.set(token, { expiresAt: now + ttlMs, workerId: issue.workerId })
        yield* keepToken(token, { expiresAt: now + ttlMs, workerId: issue.workerId })

        return token
      }),
    liveWorkers: Effect.sync((): ReadonlyArray<WorkerInfo> => liveSessions().map(infoOf)),
    /** Requests and streams a live worker has not finished yet. */
    outstanding: (workerId: string) => {
      const session = sessions.get(workerId)
      return session === undefined ? 0 : inFlight(session)
    },
    /** Whether a live worker is draining (never picked for new work). */
    isDraining: (workerId: string) => sessions.get(workerId)?.draining === true,
    /**
     * Waits until `workerId` is live (it may already be). The caller bounds the wait; a join after an interrupted wait is
     * still a normal join.
     */
    awaitWorker: (workerId: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const joined = yield* PubSub.subscribe(events)
          let session = sessions.get(workerId)
          while (session?.status !== 'live') {
            yield* PubSub.take(joined)
            session = sessions.get(workerId)
          }

          return infoOf(session)
        }),
      ),
    /**
     * Stops picking `workerId`, waits until what it holds settles (or `timeoutMs` passes), then closes its connection.
     * Answers how many requests and streams were still in flight when it closed (0 after a clean drain). A live streamed
     * command counts and is waited for, so a maintenance restart is not sent into a running program.
     *
     * A drain that gave up with work still in flight did not complete: that session was lost mid-work, so it closes the
     * ordinary way and the worker comes back and is drained again once it is idle. A completed drain is final — the
     * exact rejoin token that session was handed is revoked and the connection closes on `workerDrainedCloseCode` — so
     * the machine stays out of the fleet instead of undoing the drain the next time its socket ends.
     */
    drain: (workerId: string, timeoutMs: number) =>
      Effect.gen(function* () {
        const session = sessions.get(workerId)
        if (session === undefined || session.status === 'lost') return 0
        session.draining = true
        publish({ _tag: 'WorkerDraining', workerId })
        const settled = Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* PubSub.subscribe(events)
            while (inFlight(session) > 0 && session.status === 'live') yield* PubSub.take(updates)
          }),
        )
        yield* Effect.timeoutOption(settled, timeoutMs)
        const left = inFlight(session)
        // A session the lease took down while this drain waited is already gone: it decides its own close.
        if (session.status !== 'live') return left
        if (left > 0) {
          yield* markLost(session, `drained with ${left} still in flight`)
          return left
        }
        // Revoked before the close frame: a worker that cannot read the code still finds its rejoin refused.
        if (session.rejoinToken !== undefined) yield* revokeToken(session.rejoinToken)
        yield* markLost(session, 'drained', workerDrainedCloseCode)
        // A person sent it away: its absence is no news.
        yield* roster.away(workerId, 'expected')

        return left
      }),
    /**
     * A `notre serve` hand-over: the successor's coordinator waits for this port. Stops listening at once, so the
     * successor binds it on its next try, takes no new work here, and closes each session once the work it holds ends
     * (or at `timeoutMs`) with 1012, which a worker reads as a restarted coordinator and rejoins — the successor now.
     * Answers how many sessions it handed over.
     */
    handOver: (timeoutMs: number) =>
      Effect.gen(function* () {
        // Still waiting for the port: stop asking. Serving already: only the listener goes, its connections stay.
        if (!listening) yield* Fiber.interrupt(serving)
        // The port is free once the close starts; its end waits for the connections below, so it is not waited for here.
        yield* Effect.forkIn(Scope.close(listenerScope, Exit.void), coordinatorScope)
        const handed = liveSessions()
        for (const session of handed) session.draining = true
        yield* Effect.forEach(
          handed,
          session =>
            Effect.scoped(
              Effect.gen(function* () {
                const updates = yield* PubSub.subscribe(events)
                while (inFlight(session) > 0 && session.status === 'live') yield* PubSub.take(updates)
              }),
            ).pipe(Effect.timeoutOption(timeoutMs), Effect.andThen(markLost(session, 'the server handed over to its successor', serviceRestartCloseCode))),
          { concurrency: 'unbounded', discard: true },
        )

        return handed.length
      }).pipe(Effect.withSpan('fleet coordinator hand over')),
    /**
     * Takes one worker slot for work that is about to prepare, synchronously: the checks and the reservation happen in
     * one step, before the caller's first snapshot await, so two callers cannot both take the last free slot while
     * neither has sent a frame yet. An explicit `workerId` is checked as strictly as an automatic pick: a draining,
     * full, tool-less, label-less or disk-short worker is refused by name instead of accepting work it cannot run. A
     * worker that reported no disk reading is admitted, as everywhere else.
     *
     * The caller releases the ticket on every terminal path (settled, failed, interrupted); a lost session drops its own.
     */
    admit: (input: {
      readonly workerId?: string | undefined
      readonly tool: string
      readonly labels?: ReadonlyArray<string> | undefined
      /** A hard architecture requirement: the worker must attest exactly this, and an old one that attested none never qualifies. */
      readonly arch?: string | undefined
      /** A soft checkout preference: it only sorts a worker that holds it ahead of one that does not. */
      readonly preferRepository?: string | undefined
      /** The longest the work may take; without it, a host with allowed hours is never chosen. */
      readonly maxMs?: number | undefined
      /** The thread the work belongs to, so the host roster can say whose work a machine holds. */
      readonly thread?: string | undefined
    }): Effect.Effect<Admission, AdmissionRefusal> =>
      Effect.suspend((): Effect.Effect<Admission, AdmissionRefusal> => {
        const hold = (session: WorkerSession): Admission => {
          const ticket = `slot-${++nextTicket}`
          session.tickets.set(ticket, input.thread)
          admissions.set(ticket, { session, epoch: session.epoch })
          publish({ _tag: 'SlotReserved', workerId: session.id, ticket })
          return { workerId: session.id, ticket, epoch: session.epoch, capabilities: session.capabilities }
        }
        const labels = input.labels ?? []
        const refusalOf = (session: WorkerSession, info: WorkerInfo): AdmissionRefusal | undefined => {
          if (session.draining) return { _tag: 'draining', worker: info }
          if (paused(session.id)) return { _tag: 'paused', worker: info, updating: roster.policy(session.id, WallClock.currentTimeMillis()).updating }
          const left = leftMsOf(session.id)
          if (left !== null && !HostRoster.fits({ leftMs: left }, input.maxMs)) return { _tag: 'hours', worker: info, leftMs: left, maxMs: input.maxMs }
          if (!session.capabilities.tools.includes(input.tool)) return { _tag: 'tool', worker: info, tool: input.tool }
          if (!hasLabels(session.capabilities.labels, labels)) return { _tag: 'labels', worker: info, labels }
          if (!PlacementCapabilities.attests(session.capabilities, input)) return { _tag: 'arch', worker: info, arch: input.arch ?? '' }
          if (inFlight(session) >= session.capabilities.slots) return { _tag: 'full', worker: info }
          if (!DiskFloor.clears(session, minFreeDiskBytes)) return { _tag: 'disk', worker: info }
          return undefined
        }
        if (input.workerId !== undefined) {
          const session = sessions.get(input.workerId)
          if (session === undefined || session.status !== 'live') return Effect.fail({ _tag: 'not-connected', workerId: input.workerId })
          const info = infoOf(session)
          const refusal = refusalOf(session, info)
          return refusal === undefined ? Effect.succeed(hold(session)) : Effect.fail(refusal)
        }
        const advertising = liveSessions()
          .filter(session => session.capabilities.tools.includes(input.tool) && hasLabels(session.capabilities.labels, labels))
          .map(infoOf)
        // The architecture is a requirement, so the machines that cannot attest it are not candidates at all.
        const eligible = advertising.filter(worker => PlacementCapabilities.attests(worker.capabilities, input))
        // The same order `pickWorker` uses — least load for its weight, then the heavier host, then most slots, then lowest
        // id — with the checkout preference in front of it: a hint only decides between choices the rest called equal.
        const ranked = [...eligible].sort(
          (left, right) =>
            PlacementCapabilities.repositoryRank(left.capabilities, input.preferRepository) -
              PlacementCapabilities.repositoryRank(right.capabilities, input.preferRepository) || byLoad(left, right),
        )
        const available = ranked.find(
          worker =>
            !worker.draining &&
            !paused(worker.id) &&
            fits(worker.id, input.maxMs) &&
            worker.outstanding < worker.capabilities.slots &&
            DiskFloor.clears(worker, minFreeDiskBytes),
        )
        const chosen = available === undefined ? undefined : sessions.get(available.id)
        if (chosen !== undefined) return Effect.succeed(hold(chosen))
        const full = eligible.find(worker => !worker.draining && worker.outstanding >= worker.capabilities.slots)
        const short = eligible.find(worker => !worker.draining && worker.outstanding < worker.capabilities.slots && !DiskFloor.clears(worker, minFreeDiskBytes))
        const draining = eligible.find(worker => worker.draining)
        const pausedOne = eligible.find(worker => paused(worker.id))
        const reason = (): 'none' | 'full' | 'disk' | 'draining' | 'paused' | 'hours' | 'arch' => {
          if (advertising.length > 0 && eligible.length === 0) return 'arch'
          if (full !== undefined) return 'full'
          if (short !== undefined) return 'disk'
          if (draining !== undefined) return 'draining'
          if (pausedOne !== undefined) return 'paused'
          if (eligible.some(worker => !fits(worker.id, input.maxMs))) return 'hours'
          return 'none'
        }
        return Effect.fail({ _tag: 'no-worker', tool: input.tool, labels, arch: input.arch, blocked: advertising, reason: reason() })
      }),
    /** Frees a ticket and wakes every drain waiter: the slot is back, so a drain that was waiting on it can decide. */
    releaseAdmission: (ticket: string) =>
      Effect.suspend(() => {
        const held = admissions.get(ticket)
        if (held === undefined) return Effect.void
        admissions.delete(ticket)
        held.session.tickets.delete(ticket)
        publish({ _tag: 'SlotReleased', workerId: held.session.id, ticket })
        return Effect.void
      }),
    /**
     * The least loaded live worker advertising `tool` (and every label in `labels`) that still has a free slot and room
     * on its disk for the work: fewest requests in flight, then most slots, then lowest id. `slots` is a hard cap, so a
     * worker already holding as many requests and streams as it advertised is never picked — a stream holds a slot until
     * it ends — and a worker under the free-disk floor is not a choice at all.
     */
    pickWorker: (input: { readonly tool: string; readonly labels?: ReadonlyArray<string> | undefined }): Effect.Effect<Option.Option<WorkerInfo>> =>
      Effect.sync(() =>
        Option.fromUndefinedOr(
          liveSessions()
            .filter(
              session =>
                !session.draining &&
                !paused(session.id) &&
                fits(session.id, undefined) &&
                session.capabilities.tools.includes(input.tool) &&
                inFlight(session) < session.capabilities.slots &&
                hasLabels(session.capabilities.labels, input.labels ?? []) &&
                DiskFloor.clears(session, minFreeDiskBytes),
            )
            .map(infoOf)
            .sort(byLoad)[0],
        ),
      ),
    awaitWorkers: (count: number) =>
      Effect.scoped(
        Effect.gen(function* () {
          const joined = yield* PubSub.subscribe(events)
          while (liveCount() < count) yield* PubSub.take(joined)
        }),
      ),
    missingBytes: (workerId: string, snapshot: Snapshot) => {
      const cached = sessions.get(workerId)?.cachedBlobs
      return snapshot.manifest.filter(entry => !cached?.has(entry.hash)).reduce((total, entry) => total + entry.size, 0)
    },
    syncSnapshot,
    releaseSnapshot,
    runShard,
    runCommand,
    runInKeptFolder,
    runStream,
    sealKeyOf,
    stageWorkspace,
    activateWorkspace,
    runWorkspaceOperation,
    releaseWorkspace,
    readHost,
    updateTool,
    processCall,
    openTunnel,
    startNotrecode,
    /**
     * Says what a click on a machine is doing there (`fleet.hostConnect`), or that it ended with `null`: the step a row
     * shows, and never a history of them. It reaches every `fleet.watch` at once.
     */
    announceStep,
    /** The step each host is on, for the hosts a click is starting a machine on. */
    startingStep: (workerId: string): Effect.Effect<HostStartStep | null> => Effect.map(Ref.get(starting), steps => steps.get(workerId) ?? null),
    /** The steps every host is on, as `fleet.watch` reads them in one go. */
    startingSteps: Ref.get(starting),
    /** The address a worker's NOTREcode is paired at on this machine: the same one after a restart. */
    notrecodeOrigin: forwards.origin,
    /** Live workers that run placed processes and carry every label in `labels`, in id order. */
    processWorkers: (labels: ReadonlyArray<string> = []): Effect.Effect<ReadonlyArray<string>> =>
      Effect.sync(() =>
        liveSessions()
          .filter(session => session.capabilities.processes === true && hasLabels(session.capabilities.labels, labels))
          .map(session => session.id)
          .sort(),
      ),
    /** The epoch of a worker's live session, `undefined` while it has none: a rejoin is a new epoch. */
    sessionEpoch: (workerId: string): number | undefined => liveSessions().find(session => session.id === workerId)?.epoch,
  }
})

export type Coordinator = Effect.Success<ReturnType<typeof makeCoordinator>>
