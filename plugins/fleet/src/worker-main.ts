/* oxlint-disable antislop/no-export-bag -- this module is the standalone worker daemon's one seam: the `worker join` entry point, its platform layer and the flag mapping a test reads without joining a coordinator; a namespace class would only put a level between the command and the input it builds. */
import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { Host } from '@notrecode/host'
import { Config, Console, Deferred, Effect, FileSystem, Layer, Option, Path, Ref, Schedule } from 'effect'
import { Command, Flag } from 'effect/cli'
import type { HostReading } from './host-reading.ts'
import { KeptFolders } from './kept-folder.ts'
import type { CleanupReport } from './move-cleanup.ts'
import type { CoordinatorMessage } from './protocol.ts'
import { CoordinatorUnreachable, EnrollmentDenied, runWorker, WorkerError, type WorkerSessionEnd } from './worker.ts'
import { WorkerJoinCredential } from './worker-join-credential.ts'
import type { NotrecodeCommand } from './worker-notrecode.ts'
import { WorkerHomeLease } from './worker-home-lease.ts'

export interface JoinWorkerInput {
  /** Coordinator URL, as `fleet.enroll` returned it. */
  readonly url: string
  /**
   * Enrollment token from `fleet.enroll`. Omitted means this home's own record is the credential: the rejoin token an
   * earlier boot's `Welcome` handed out, kept in `<home>/join-credential.json` (`worker-join-credential.ts`), which is
   * what lets a rebooted machine come back without a person issuing anything. An explicit token always wins, because
   * re-enrolling a machine supersedes whatever the record held.
   */
  readonly token?: string | undefined
  /** Unique per coordinator: a second live connection with the same id is denied. */
  readonly workerId: string
  /** Blob cache and materialized snapshots. Default: `<notrecode home>/workers/<workerId>` (`homeFor`). */
  readonly home?: string | undefined
  /** Test processes and concurrent shards this worker runs. Default 1. */
  readonly slots?: number | undefined
  /** Shared content-addressed blob cache kept across sessions; default `<home>/blobs`, pruned with the worker's home. */
  readonly blobCache?: string | undefined
  /** Advertised tools; the planner only assigns work requiring one of them. Default `['node']`. */
  readonly tools?: ReadonlyArray<string> | undefined
  /** Advertised labels (`gpu`, `region=eu`); `fleet.run { labels }` places only on a worker carrying all of them. */
  readonly labels?: ReadonlyArray<string> | undefined
  /** Node executable used for test files. Default: this process's. */
  readonly execPath?: string | undefined
  /** Blob bytes the cache keeps across restarts. Default 2 GiB. */
  readonly cacheMaxBytes?: number | undefined
  /** Materialized snapshots kept across restarts. Default 20. */
  readonly cacheMaxRuns?: number | undefined
  /** Keep each run's materialized snapshot after it ends, for debugging. Default false. */
  readonly keepRunDirectories?: boolean | undefined
  /** Keep this machine awake while a shard, a command or a turn runs here. Default true. */
  readonly keepAwake?: boolean | undefined
  /** How this worker starts NOTREcode for a person who chooses its machine. `notre worker join` passes its own command. */
  readonly notrecode?: NotrecodeCommand | undefined
}

/**
 * The directory a worker keeps its blob cache, its materialized snapshots and its pid file in:
 * `<notrecode home>/workers/<workerId>`, where the NOTREcode home is `NOTRECODE_HOME`, else `$HOME/.notrecode` — the same
 * resolution a snapshot refuses to carry (`snapshot.ts` `notrecodeHomeOf`). A cache under the installation home sits
 * beside the runs that filled it, so an operator finds it where they look for what this machine costs and
 * `notre worker cache clear` empties it in place; the 2026-11-30 dogfood found 126 MB left in `$TMPDIR` long after the
 * worker that made it drained (G26). `$TMPDIR/notrecode-worker-<workerId>` is the fallback for a machine with neither
 * variable set, which has no installation to belong to.
 *
 * This home is also how a worker opts into holding Claude accounts: `workers/<id>/claude-profiles.json` (mode 0600) maps
 * an opaque account id to the CLI home approved for it and the `secrets/` alias its token lives in. There is no flag
 * and no default: a worker that keeps no such file binds nothing and refuses every `NOTRECODE_FLEET_CLAUDE_PROFILE` run
 * (`worker-claude-profile.ts`), so a joined host never spends the coordinator's subscription.
 */
export const homeFor = Effect.fn('home for')(function* (workerId: string) {
  const path = yield* Path.Path
  const workers = (root: string) => path.join(root, 'workers', workerId)
  const explicit = yield* Config.option(Config.String('NOTRECODE_HOME'))
  if (Option.isSome(explicit)) return workers(path.resolve(explicit.value))
  const userHome = yield* Config.option(Config.String('HOME'))
  if (Option.isSome(userHome)) return workers(path.join(path.resolve(userHome.value), '.notrecode'))
  const temporaryRoot = yield* Config.String('TMPDIR').pipe(Config.withDefault('/tmp'))

  return path.join(temporaryRoot, `notrecode-worker-${workerId}`)
})

/** The pid a joined daemon records in the home it serves, which is what `notre worker cache clear` reads. */
export const workerPidFile = (path: Path.Path, home: string) => path.join(home, 'worker.pid')

/**
 * The one line a person gets when a restart could not clean up after the daemon before it: what is left, and the step
 * that clears it. A drained pass says nothing, because a worker starting normally must print no logs.
 */
const reportLine = (report: CleanupReport) =>
  report.state === 'drained'
    ? Effect.void
    : Console.error(
        [
          `fleet worker ${report.worker}: epoch ${report.epoch} left cleanup ${report.state}.`,
          ...report.receipts.filter(receipt => receipt.state === 'pending' || receipt.state === 'refused').map(receipt => `${receipt.id}: ${receipt.message}`),
          'The worker serves work anyway: stop what is named here (kill <pid>), then restart it to reap it on the next epoch.',
        ].join(' '),
      )

/** The line a worker prints when a drain ended its session: it stays down until a person enrolls it again. */
export const drainedLine = (input: { readonly workerId: string; readonly url: string }): string =>
  `fleet worker ${input.workerId}: drained at ${input.url}, so it stays down; to use this machine again, ask for a fresh enrollment token (notre fleet enroll --worker-id ${input.workerId}), then run notre worker join ${input.url} --token <token> --id ${input.workerId}`

/** The worker daemon behind `notre worker join`: dial out, enroll, serve until the connection ends, then come back with the
 * rejoin token the `Welcome` handed out — a worker whose coordinator restarted, whose lease expired or whose generation
 * was swapped must not need a person to issue another enrollment token. The first attempt is the exception: a wrong URL
 * or a stale token is one fast error, not a loop.
 *
 * A drained session is the other exception, and the reason `runWorker` says how it ended: the coordinator took this
 * machine out of the fleet on purpose and revoked the token the session held, so rejoining would undo the drain and
 * fight the operator doing it. The daemon ends with the one line that says how to bring the machine back.
 *
 * Between the two, the credential outlives the process: `<home>/join-credential.json` holds the rejoin token this home
 * was last handed, bound to this coordinator's origin and this worker id, so a machine that loses every byte of memory —
 * a power cut, a reboot, a `kill -9` — comes back with `notre worker join <url> --id <id>` and no token at all. It is
 * dropped only by a completed drain. A refusal keeps it and the daemon keeps retrying: whatever answers the origin may not
 * be the coordinator that issued it (a scratch serve that took the fleet port, a coordinator that lost its rejoin file),
 * and a dropped credential leaves the machine out until a person enrolls it again.
 */
const serve = Effect.fn('fleet serve')(function* (input: JoinWorkerInput, options: JoinWorkerOptions, home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const report = options.onStatus ?? ((line: string) => Console.error(line))
  /**
   * What this daemon presents on its first attempt: the token a person handed it, or the credential this home kept for
   * this exact coordinator and worker id. A home that holds neither fails here, before a socket is opened, with the
   * command that mints a token — an empty join that the coordinator would deny anyway is a worse error.
   */
  const enrollment = yield* WorkerJoinCredential.resolve({
    homeDirectory: home,
    url: input.url,
    workerId: input.workerId,
    token: input.token,
  })
  /** The rejoin token the last `Welcome` handed out; a coordinator from before reconnection hands out none. */
  const rejoinToken = yield* Ref.make(Option.none<string>())
  /**
   * The record write as `runWorker`'s hooks can run it: a hook carries no requirements and no error channel, so the
   * platform services are provided here and a refusal that cannot be reported travels as a defect (see `onWelcome`).
   */
  const remember = (token: string) =>
    WorkerJoinCredential.remember({ homeDirectory: home, url: input.url, workerId: input.workerId, token }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.orDie,
    )
  // Opened once for the daemon, not per session: a coordinator that restarts must not cost each workspace its folder.
  const keptFolders =
    input.keepRunDirectories === true
      ? undefined
      : Option.getOrUndefined(
          yield* Effect.option(
            KeptFolders.make({ homeDirectory: home, blobDirectory: path.resolve(input.blobCache ?? path.join(home, 'blobs')), probe: options.probe }),
          ),
        )
  const attempt = (presented: string, rejoining: boolean) =>
    Effect.gen(function* () {
      return yield* Effect.scoped(
        runWorker({
          url: input.url,
          token: presented,
          workerId: input.workerId,
          homeDirectory: home,
          slots: input.slots,
          ...(input.blobCache === undefined ? {} : { blobCacheDirectory: input.blobCache }),
          tools: input.tools,
          labels: input.labels,
          execPath: input.execPath,
          cache: { maxBytes: input.cacheMaxBytes, maxRuns: input.cacheMaxRuns },
          keepRunDirectories: input.keepRunDirectories ?? false,
          keptFolders,
          probe: options.probe,
          keepAwake: input.keepAwake ?? true,
          notrecode: input.notrecode,
          onWelcome: welcome =>
            Effect.gen(function* () {
              if (welcome.rejoinToken === undefined) return
              /*
               * Kept before the ready line: a replacement this machine cannot write down is not a durable join, so the
               * session ends here with the step that fixes the permission instead of looking rejoinable until a reboot.
               * `runWorker`'s hooks are error-free (`Effect.Effect<void>`), so the refusal travels as a defect carrying
               * the same message and hint: the join never reaches `onJoined`, so nothing reports it as rejoinable.
               */
              yield* remember(welcome.rejoinToken)
              yield* Ref.set(rejoinToken, Option.some(welcome.rejoinToken))
              if (options.onWelcome !== undefined) yield* options.onWelcome(welcome)
            }),
          onJoined: Effect.gen(function* () {
            if (rejoining) yield* report(`fleet worker ${input.workerId}: rejoined ${input.url}`)
            if (options.onJoined !== undefined) yield* options.onJoined
          }),
          ...(options.onMessage === undefined ? {} : { onMessage: options.onMessage }),
          onReconcile: options.onReconcile ?? reportLine,
        }),
      )
    })
  const lost = `fleet worker ${input.workerId}: lost the coordinator at ${input.url}; reconnecting`
  const drained = drainedLine({ workerId: input.workerId, url: input.url })
  /** Completes when a session ended drained: the rejoin loop races on it, so one drained session ends the daemon. */
  const stopped = yield* Deferred.make<void>()
  const forget = WorkerJoinCredential.forget({ homeDirectory: home, url: input.url, workerId: input.workerId })
  /** The refusal last reported, so a retried denial prints once per reason instead of once per attempt. */
  const lastDenial = yield* Ref.make(Option.none<string>())
  const reportDenied = (denied: EnrollmentDenied) =>
    Effect.gen(function* () {
      if (Option.contains(yield* Ref.getAndSet(lastDenial, Option.some(denied.reason)), denied.reason)) return
      yield* report(
        `fleet worker ${input.workerId}: enrollment denied at ${input.url} (${denied.reason}); keeping the credential and retrying. If the coordinator revoked it, enroll again: notre fleet enroll --worker-id ${input.workerId}`,
      )
    })
  // A token a person just handed over is one fast error, not a loop; a kept credential is retried (see above).
  const first = yield* attempt(enrollment.token, false).pipe(
    Effect.catchTag('EnrollmentDenied', denied => (enrollment.source === 'record' ? Effect.as(reportDenied(denied), 'refused' as const) : Effect.fail(denied))),
  )
  if (first === 'drained') {
    // A completed drain is the operator taking this machine out of the fleet: the credential it ends with buys nothing.
    yield* forget
    return yield* report(drained)
  }
  if (first !== 'refused') {
    // A coordinator that handed out no rejoin token cannot take this worker back: it ends with its session, as before.
    if (Option.isNone(yield* Ref.get(rejoinToken))) return
    yield* report(lost)
  }
  /*
   * A session that ended is a connection that ended: the worker serves again on a new one, one step of the schedule
   * later. An attempt that found nothing listening costs one step and no line; a refused one costs a step and one line
   * per new reason.
   */
  yield* Effect.repeat(
    Effect.gen(function* () {
      const ended = yield* attempt(
        Option.getOrElse(yield* Ref.get(rejoinToken), () => enrollment.token),
        true,
      ).pipe(
        Effect.match({
          onSuccess: (end: WorkerSessionEnd) => ({ _tag: 'Ended' as const, end }),
          onFailure: (error: WorkerError | EnrollmentDenied | CoordinatorUnreachable) => ({ _tag: 'Failed' as const, error }),
        }),
      )
      if (ended._tag === 'Failed') {
        // Nothing listening is this machine's connection, not its credential: the record stays and the loop retries.
        if (ended.error._tag === 'CoordinatorUnreachable') return
        if (ended.error._tag === 'EnrollmentDenied') return yield* reportDenied(ended.error)
        return yield* ended.error
      }
      yield* Ref.set(lastDenial, Option.none())
      if (ended.end !== 'drained') return yield* report(lost)
      yield* forget
      yield* report(drained)
      yield* Deferred.succeed(stopped, undefined)
      return yield* Effect.never
    }),
    options.reconnect ?? defaultReconnect,
  ).pipe(Effect.raceFirst(Deferred.await(stopped)))
})

/**
 * Run the daemon and record the pid serving `home` while it runs, so `notre worker cache clear` refuses a home a live
 * worker is reading blobs from instead of deleting them under a running shard. The file leaves with the daemon, however
 * the daemon ends: a drain, a lost coordinator or Ctrl-C.
 *
 * The home is also leased for the whole call (`worker-home-lease.ts`): two joins that name the same directory meet on one
 * lease, and a join may resume a home whose recorded owner is provably gone, which is what a rebooted machine needs.
 * Everything after the lease writes or serves out of the canonical home, so an alias the person typed and the real path
 * a clear resolves cannot end up on two leases.
 */
export const joinWorker = Effect.fn('join worker')(function* (input: JoinWorkerInput, options: JoinWorkerOptions = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const named = input.home ?? (yield* homeFor(input.workerId))
  yield* fs.makeDirectory(named, { recursive: true })
  const home = yield* WorkerHomeLease.canonicalHome(named)
  const lease = yield* WorkerHomeLease.acquire({ home, role: 'join', subject: input.workerId })
  const pidFile = workerPidFile(path, home)
  return yield* Effect.gen(function* () {
    // A worker from before the home lease wrote only this file: a live or unreadable one still holds the home.
    yield* WorkerHomeLease.refusePidMarker({ pidFile, home, subject: input.workerId, action: 'join' })
    yield* fs.writeFileString(pidFile, `${(yield* Host).pid}\n`)
    return yield* Effect.scoped(serve(input, options, home))
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        yield* fs.remove(pidFile, { force: true }).pipe(Effect.ignore)
        yield* lease.release
      }),
    ),
  )
})

/**
 * The default pace of a rejoin: half a second doubling, no longer than one attempt per 30 s, jittered so a fleet whose
 * coordinator restarted does not come back in lockstep.
 */
const defaultReconnect = Schedule.min([Schedule.exponential('500 millis'), Schedule.spaced('30 seconds')]).pipe(Schedule.jittered)

export interface JoinWorkerOptions {
  /** Runs once the coordinator accepted this worker: a ready signal for a parent process, once per join. */
  readonly onJoined?: Effect.Effect<void> | undefined
  /**
   * Receives each `Welcome` before any frame is served: a test reads the rejoin token a session was handed here. The
   * daemon keeps that token itself, so this observes it and never replaces it.
   */
  readonly onWelcome?: ((welcome: Extract<CoordinatorMessage, { _tag: 'Welcome' }>) => Effect.Effect<void>) | undefined
  /** Observes each coordinator frame, for status lines and readiness signals. */
  readonly onMessage?: ((message: CoordinatorMessage) => Effect.Effect<void>) | undefined
  /** Replaces the line a person gets when an earlier epoch's resources could not be reaped; a test observes it here. */
  readonly onReconcile?: ((report: CleanupReport) => Effect.Effect<void>) | undefined
  /** Receives the line that says the connection ended and the one that says it came back; default: stderr. */
  readonly onStatus?: ((line: string) => Effect.Effect<void>) | undefined
  /** How long to wait before each rejoin attempt. Default: 500 ms doubling, jittered, at most one attempt per 30 s. */
  readonly reconnect?: Schedule.Schedule<unknown> | undefined
  /** The free disk and memory this worker reports and acts on. Default: this machine's own; a test hands in a fixed reading. */
  readonly probe?: Effect.Effect<Option.Option<HostReading>> | undefined
}

const splitList = (value: string) =>
  value
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0)

/**
 * The `worker-join` command's config, as `effect/cli` decoded it, mapped onto the daemon's input. Exported beside the
 * command so a test can read what a flag becomes without joining a coordinator: `--no-keep-awake` is the one flag whose
 * mapping is not the identity, and a worker told it may sleep must not hold the machine awake.
 */
export const joinInputOf = (config: {
  readonly url: string
  /** The token a person passed, if any: absent means this home's own record is the credential. */
  readonly token: string | undefined
  readonly id: string
  readonly home: Option.Option<string>
  readonly blobCache?: Option.Option<string> | undefined
  readonly slots: number
  readonly cacheMaxBytes: Option.Option<number>
  readonly cacheMaxRuns: Option.Option<number>
  readonly keepRunDirectories: boolean
  readonly noKeepAwake: boolean
  readonly tools: Option.Option<string>
  readonly labels: Option.Option<string>
}): JoinWorkerInput => ({
  url: config.url,
  token: config.token,
  workerId: config.id,
  home: Option.getOrUndefined(config.home),
  blobCache: Option.getOrUndefined(config.blobCache ?? Option.none()),
  slots: config.slots,
  cacheMaxBytes: Option.getOrUndefined(config.cacheMaxBytes),
  cacheMaxRuns: Option.getOrUndefined(config.cacheMaxRuns),
  keepRunDirectories: config.keepRunDirectories,
  keepAwake: !config.noKeepAwake,
  tools: Option.getOrUndefined(Option.map(config.tools, splitList)),
  labels: Option.getOrUndefined(Option.map(config.labels, splitList)),
})

/** Usage: node plugins/fleet/src/worker-main.ts --url ws://host:port --id worker-1 [--home dir] [--slots 1] [--token …] */
const join = Command.make(
  'worker-join',
  {
    url: Flag.String('url').pipe(Flag.withDescription('Coordinator WebSocket URL, as fleet.enroll returned it.')),
    id: Flag.String('id').pipe(Flag.withDescription('Worker id, unique per coordinator.')),
    home: Flag.optional(Flag.String('home')).pipe(
      Flag.withDescription('Directory for the blob cache and materialized snapshots (default: <notrecode home>/workers/<id>).'),
    ),
    blobCache: Flag.optional(Flag.String('blob-cache')).pipe(
      Flag.withDescription('Shared content-addressed blob cache kept across sessions (default: <home>/blobs, pruned with the home).'),
    ),
    slots: Flag.Int('slots').pipe(Flag.withDefault(1), Flag.withDescription('Concurrent test processes this worker runs (default 1).')),
    tools: Flag.optional(Flag.String('tools')).pipe(Flag.withDescription('Comma-separated advertised tools (default node).')),
    labels: Flag.optional(Flag.String('labels')).pipe(
      Flag.withDescription('Comma-separated advertised labels (`gpu,region=eu`); fleet.run --labels matches them.'),
    ),
    cacheMaxBytes: Flag.optional(Flag.Int('cache-max-bytes')).pipe(Flag.withDescription('Blob cache bytes kept across restarts (default 2 GiB).')),
    cacheMaxRuns: Flag.optional(Flag.Int('cache-max-runs')).pipe(Flag.withDescription('Materialized snapshots kept across restarts (default 20).')),
    keepRunDirectories: Flag.Boolean('keep-run-directories').pipe(
      Flag.withDefault(false),
      Flag.withDescription("Keep each run's materialized snapshot after it ends (debugging; it holds files the run could see)."),
    ),
    noKeepAwake: Flag.Boolean('no-keep-awake').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Let this machine sleep while it works. Default: it stays awake while a shard, a command or a turn runs here.'),
    ),
    token: Flag.String('token').pipe(
      Flag.withDescription(
        'Enrollment token from fleet.enroll; falls back to NOTRECODE_ENROLLMENT_TOKEN, then to the credential this home kept for this coordinator and id.',
      ),
      Flag.withFallbackConfig(Config.String('NOTRECODE_ENROLLMENT_TOKEN')),
      Flag.optional,
    ),
  },
  config => joinWorker(joinInputOf({ ...config, token: Option.getOrUndefined(config.token) })),
)

/** Parse `notre worker join` flags and serve: the single entry point a CLI command calls. */
export const workerMain = (argv: ReadonlyArray<string>) => Command.runWith(join, { version: '0.0.0' })(argv)

/** Node's layers, provided once. A CLI that embeds `workerMain` provides its own instead. */
export const workerPlatformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeSocket.layerWebSocketConstructor)

// `Command.run` reads the arguments from `Stdio`, which `NodeServices.layer` provides.
if (import.meta.main) Command.run(join, { version: '0.0.0' }).pipe(Effect.provide(workerPlatformLayer), NodeRuntime.runMain)
