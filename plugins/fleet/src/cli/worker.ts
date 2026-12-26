import { defineCliCommand, failure, Output } from '@notrecode/cli-plugin'
import { Host, type HostShape, titleProcess } from '@notrecode/host'
import { Config, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { homeFor, joinWorker, workerPidFile, workerPlatformLayer } from '../worker-main.ts'
import type { NotrecodeCommand } from '../worker-notrecode.ts'
import { WorkerHomeLease, WorkerHomeLeaseError } from '../worker-home-lease.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** A boolean flag that is off unless passed, as `--no-keep-awake` is: the daemon holds unless it is told not to. */
const toggle = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }))

/** Comma lists are what the flags have always taken: `--tools node,pnpm` is two entries. */
const commaList = (text: string) =>
  text
    .split(',')
    .map(each => each.trim())
    .filter(each => each !== '')

/** Resolves on SIGINT or SIGTERM, so the daemon closes its connection and the process exits cleanly. */
const whenStopped = Effect.gen(function* () {
  const host = yield* Host
  yield* Stream.merge(host.onSignal('SIGINT'), host.onSignal('SIGTERM')).pipe(Stream.runHead)
})

/**
 * The id a worker joins under when none is passed: the machine's own name, first label only (`my-mac.local` is
 * `my-mac`), so `fleet workers`, the Fleet panel and every recovery hint name a machine a person recognises. A host
 * whose name has no usable character falls back to a random id.
 */
export const defaultWorkerId = (hostname: string | undefined) => {
  const name = (hostname ?? '')
    .split('.')[0]
    ?.toLowerCase()
    .replaceAll(/[^a-z0-9-]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
  return name === undefined || name === '' ? `worker-${WallClock.randomId().slice(0, 8)}` : name
}

export interface JoinOptions {
  readonly url: string
  /**
   * The token a person passed, if any. Absent means this worker home's own record is the credential: the rejoin token an
   * earlier boot was handed, kept in `<home>/join-credential.json`, which is how a rebooted machine comes back with no
   * new token. An explicit token supersedes that record, because re-enrolling is how a machine comes back for real.
   */
  readonly token: string | undefined
  readonly id: string | undefined
  readonly slots: number
  readonly home: string | undefined
  readonly tools: ReadonlyArray<string> | undefined
  readonly labels: ReadonlyArray<string> | undefined
  readonly keepAwake: boolean
}

/** `notre worker join`'s flags, named so the mapping onto the daemon's options can be read on its own. */
const JoinFlags = Schema.Struct({
  token: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'Enrollment token from `notre fleet enroll`; falls back to NOTRECODE_ENROLLMENT_TOKEN, then to the credential this home kept for this coordinator and id.',
    }),
  ),
  id: Schema.optionalKey(Schema.String.annotate({ description: "Worker id, unique per coordinator (default: this machine's hostname)." })),
  slots: Schema.optionalKey(Schema.Int.annotate({ description: 'Concurrent test processes this worker runs (default 1).' })),
  home: Schema.optionalKey(Schema.String.annotate({ description: 'Blob cache and materialized snapshots (default: <notrecode home>/workers/<id>).' })),
  tools: Schema.optionalKey(Schema.String.annotate({ description: 'Comma-separated advertised tools (default: node).' })),
  labels: Schema.optionalKey(
    Schema.String.annotate({ description: 'Comma-separated advertised labels (`gpu,region=eu`); `fleet.run --labels` matches them.' }),
  ),
  noKeepAwake: toggle('Let this machine sleep while it works. Default: it stays awake while a shard, a command or a turn runs here.'),
})

/**
 * The flags a person typed, mapped onto the daemon's options. Exported beside the command so a test reads what
 * `--no-keep-awake` becomes without starting a worker: absent means the daemon holds, exactly as `true` means it may sleep.
 */
export const joinOptionsOf = (input: { readonly url: string; readonly token: string | undefined; readonly flags: typeof JoinFlags.Type }): JoinOptions => ({
  url: input.url,
  token: input.token,
  id: input.flags.id,
  slots: input.flags.slots ?? 1,
  home: input.flags.home,
  tools: input.flags.tools === undefined ? undefined : commaList(input.flags.tools),
  labels: input.flags.labels === undefined ? undefined : commaList(input.flags.labels),
  keepAwake: input.flags.noKeepAwake !== true,
})

/** This command itself, for the server it may start: the compiled binary, or Node with the script it runs. */
const ownCommand = (host: HostShape): NotrecodeCommand['argv'] => {
  const script = host.script
  return script !== undefined && /\.[cm]?[jt]s$/u.test(script) ? [host.execPath, script] : [host.execPath]
}

/**
 * The worker daemon: dials out to the coordinator, enrolls, then serves snapshots, shards and commands until the
 * connection closes. It opens no port and needs no kernel, storage or server of its own — which is why the module
 * declares `boot: 'none'`: the CLI loads no profile around it, on this machine or on the one it dials out to.
 */
const join = Effect.fn('fleet join')(function* (options: JoinOptions) {
  const out = yield* Output
  const host = yield* Host
  const workerId = options.id ?? defaultWorkerId(yield* host.hostname)
  // The coordinator's name for this worker is what an operator matches against `fleet workers`.
  titleProcess(`notre worker ${workerId}`)
  const worker = joinWorker(
    {
      url: options.url,
      token: options.token,
      workerId,
      slots: options.slots,
      home: options.home,
      tools: options.tools,
      labels: options.labels,
      keepAwake: options.keepAwake,
      notrecode: { argv: ownCommand(host) },
    },
    {
      onJoined: out.status(`joined ${options.url} as ${workerId}`),
      onMessage: message =>
        message._tag === 'RunShard'
          ? out.status(`lease ${message.leaseId} running ${message.files.join(' ')}`)
          : message._tag === 'RunCommand' || message._tag === 'RunKept'
            ? out.status(`command running ${message.command}`)
            : Effect.void,
    },
  ).pipe(Effect.provide(workerPlatformLayer))
  return yield* Effect.raceFirst(worker, Effect.scoped(whenStopped))
})

/**
 * `--token` is the flag, `NOTRECODE_ENROLLMENT_TOKEN` is how a shell hands the same token over without putting it in
 * `ps`. Neither is a parse error, because the flag is only missing once the environment has been read. Omitted
 * altogether is not an error either: a machine that already joined keeps its own credential in its worker home, and the
 * daemon presents it — which is what lets a rebooted worker come back with no token typed anywhere.
 */
const tokenOf = Effect.fn('token of')(function* (flag: string | undefined) {
  if (flag !== undefined) return flag
  const fromEnvironment = yield* Config.option(Config.String('NOTRECODE_ENROLLMENT_TOKEN'))

  return Option.getOrUndefined(fromEnvironment)
})

export const workerJoinCommand = defineCliCommand({
  args: Schema.Struct({
    url: Schema.String.annotate({ description: 'Coordinator WebSocket URL from `notre fleet enroll`.' }),
  }),
  flags: JoinFlags,
  prepare: () => Effect.succeed({ boot: 'none' as const, value: undefined }),
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(flags.token)
      /*
       * A credential this machine cannot use is an invocation mistake, not a fleet failure: it is reported with the code a
       * missing `--token` had before a worker could keep one, and its own hint names what to do next.
       */
      return yield* join(joinOptionsOf({ url: args.url, token, flags })).pipe(
        Effect.catchTag('JoinCredentialError', error => Effect.fail(failure(error.message, error.hint, 'missing_required'))),
      )
    }),
})

/** A byte count as one line reads it: whole bytes, whole KB, or one decimal of MB. */
const sizeLabel = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** Every byte of the regular files under `directory`, or 0 when it is not there: what `clear` removes, summed first. */
const bytesUnder = Effect.fn('bytes under')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const entries = yield* fs.readDirectory(directory, { recursive: true }).pipe(Effect.orElseSucceed((): Array<string> => []))
  const sizes = yield* Effect.forEach(
    entries,
    entry =>
      fs.stat(path.join(directory, entry)).pipe(
        Effect.map(info => (info.type === 'File' ? Number(info.size) : 0)),
        Effect.orElseSucceed(() => 0),
      ),
    { concurrency: 16 },
  )

  return sizes.reduce((total, size) => total + size, 0)
})

/** What `notre worker cache clear` was asked for: the worker id or the home itself, and the confirmation. */
interface CacheClearOptions {
  readonly id: string | undefined
  readonly home: string | undefined
  readonly confirm: boolean
}

/**
 * Empty one worker's cache: the content-addressed blobs it downloaded and the snapshots it materialized, which is where
 * a machine that served work keeps 100 MB or more after it drains. A cache lives under `<notrecode home>/workers/<id>`, so
 * a worker home outliving the worker that filled it (the 2026-11-30 dogfood found one at 126 MB) is one command away from
 * being gone.
 *
 * It refuses a live worker, because a shard is reading those blobs: the lease a joined daemon holds in its home says so,
 * and the pid it records says where. The home is leased for this whole call too, so a clear and a launch cannot both
 * believe they own one directory; a lease this process cannot inspect parks instead of deleting. The home itself stays —
 * the next join writes there — and nothing outside `blobs/` and `runs/` is removed: a credential, a checkpoint or a report
 * beside them is not a cache.
 */
const clearWorkerCache = Effect.fn('fleet worker cache clear')(function* (options: CacheClearOptions) {
  const out = yield* Output
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const subject = options.home ?? (options.id === undefined ? 'a worker home' : `the home of worker ${options.id}`)
  if (!options.confirm)
    return yield* failure(
      `clearing the cache of ${subject} deletes its blobs and materialized snapshots`,
      'Run it again with --confirm; a worker home is `<notrecode home>/workers/<id>` and `notre fleet workers` lists the ids that joined.',
    )
  const missingHome = failure(
    'notre worker cache clear needs --id <id> or --home <dir>',
    '`notre fleet workers` lists the worker ids that joined; a worker started with --home names a directory of its own.',
  )
  if (options.id === undefined && options.home === undefined) return yield* missingHome
  // A home this machine served by hand (`--home`) wins: a worker home is not always under the installation home.
  const resolved = options.id === undefined ? missingHome : homeFor(options.id)
  const named = options.home ?? (yield* resolved)
  const target = yield* fs.stat(named).pipe(
    Effect.match({
      onSuccess: (info: { readonly type: string }) => (info.type === 'Directory' ? ('directory' as const) : ('other' as const)),
      onFailure: () => 'missing' as const,
    }),
  )
  // Nothing to delete is the answer, not a new home: the next join creates the directory it serves from.
  if (target !== 'directory') return yield* out.line(`cleared 0 B from ${named}`)
  const attempt = Effect.gen(function* () {
    const home = yield* WorkerHomeLease.canonicalHome(named)
    const lease = yield* WorkerHomeLease.acquire({ home, role: 'cache-clear', subject: options.id ?? home, drainTarget: options.id ?? '<id>' })
    return yield* Effect.gen(function* () {
      // A worker built before the lease wrote only `worker.pid`: a live or unreadable one still holds this home.
      yield* WorkerHomeLease.refusePidMarker({
        pidFile: workerPidFile(path, home),
        home,
        subject: options.id ?? home,
        action: 'cache-clear',
        drainTarget: options.id ?? '<id>',
      })
      const directories = yield* WorkerHomeLease.deletableCacheRoots(home)
      let bytes = 0
      for (const directory of directories) bytes += yield* bytesUnder(directory)
      yield* Effect.forEach(directories, directory => fs.remove(directory, { recursive: true, force: true }), { discard: true })
      yield* out.line(`cleared ${sizeLabel(bytes)} from ${named}`)
    }).pipe(Effect.ensuring(lease.release))
  })
  return yield* attempt.pipe(Effect.catchTag('WorkerHomeLeaseError', (error: WorkerHomeLeaseError) => Effect.fail(failure(error.message, error.hint))))
})

/**
 * `notre worker cache clear`: the hygiene command a drained machine was missing, local to the machine that served the
 * worker. It boots no profile — it reads a directory, and the worker it belongs to may not be running at all.
 */
export const workerCacheClearCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    id: Schema.optionalKey(Schema.String.annotate({ description: 'Worker id whose home to clear (default home: <notrecode home>/workers/<id>).' })),
    home: Schema.optionalKey(Schema.String.annotate({ description: 'The worker home to clear instead of --id, as `notre worker join --home` named it.' })),
    confirm: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Required: the blobs and materialized snapshots it deletes cannot be restored.' })),
  }),
  prepare: () => Effect.succeed({ boot: 'none' as const, value: undefined }),
  run: ({ flags }) => clearWorkerCache({ id: flags.id, home: flags.home, confirm: flags.confirm === true }),
})
