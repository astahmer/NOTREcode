import { readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import { Host, type HostShape, testOwnerLoss, titleProcess } from '@notrecode/host'
import { runtimePaths } from '@notrecode/runtime'
import { makeNodeHttpServer } from '@notrecode/transport'
import { SecureRandom } from 'effect/crypto'
import { PlatformError } from 'effect'
import { Clock, Duration, Effect, FileSystem, Option, Path, Ref, References, Schema, Stream, SubscriptionRef, type Scope } from 'effect'
import { HttpServer } from 'effect/http'
import { cliErrors, type CliFailure } from '../errors.ts'
import type { CliRequirements } from '../runtime.ts'
import { ServeExit } from '../serve-exit.ts'
import { buildKey, builtAtOf } from './build-id.ts'
import { envKey } from './environment.ts'
import { makeHandOver } from './handover.ts'
import { makeProjectRuntimes } from './projects.ts'
import { makeSharedServerRouter, type SharedServerRouterOptions } from './router.ts'
import type { ServerInfo } from './server-plugin.ts'
import { sessionGraceMs } from './session-contributions.ts'
import { homeKey, type ServerFile, type SlotPaths, slotPaths, writeAtomic } from './slot.ts'
import { makeSessionRegistry } from './sessions.ts'

/** The `server.lock` body: the daemon pid that owns the slot. Liveness is checked, never a heartbeat. */
const ServerLock = Schema.Struct({ pid: Schema.Int })
const decodeServerLock = Schema.fromJsonString(ServerLock)

/** A whole daemon that died leaves its lock; a lock names a live pid only while that daemon runs. */
const readServerLock = Effect.fn('server lock read')(function* (paths: SlotPaths) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(paths.serverLock).pipe(
    Effect.catchIf(
      error => error.reason._tag === 'NotFound',
      () => Effect.succeed(undefined),
    ),
  )

  if (text === undefined) return Option.none<number>()
  return Option.map(Schema.decodeUnknownOption(decodeServerLock)(text), lock => lock.pid)
})

const isMissing = (error: PlatformError.PlatformError) => error.reason._tag === 'NotFound'
const alreadyExists = (error: PlatformError.PlatformError) => error.reason._tag === 'AlreadyExists'

/**
 * Claims the slot for this process. A lock a live daemon holds means another one already serves this home, build and
 * secret set: this process exits 0 without touching anything. A lock left by a dead pid is removed and claimed.
 */
const claimServer = Effect.fn('claim server')(function* (paths: SlotPaths) {
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  yield* fs.makeDirectory(paths.directory, { recursive: true, mode: 0o700 })
  const held = yield* readServerLock(paths)
  if (Option.isSome(held) && (yield* host.isAlive(held.value))) return false
  if (Option.isSome(held)) yield* fs.remove(paths.serverLock, { force: true })
  return yield* fs.writeFileString(paths.serverLock, JSON.stringify({ pid: host.pid }), { flag: 'wx', mode: 0o600 }).pipe(
    Effect.as(true),
    Effect.catchIf(alreadyExists, () => Effect.succeed(false)),
  )
})

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

/**
 * The ownership ledger (`<home>/leftovers/owners.json`): every starter records what it leaves running in it with
 * `leftovers.own`, and `leftovers.list` names the record once its owner is gone. The daemon has no kernel of its own (each
 * project runtime boots one) and this package may not depend on the leftovers plugin, so it writes the one row it owns and
 * leaves every other row as it found it. The fields are the ones `leftovers.own` writes (plugins/leftovers/src/contracts.ts
 * `OwnedInput`), so the preview and removal read the row unchanged.
 */
const LedgerRow = Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)])
const decodeLedger = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(LedgerRow)))

/** A ledger file this daemon cannot read: named, so a boot says which file to move aside instead of erasing the rows. */
class LedgerUnreadable extends Schema.TaggedError<LedgerUnreadable>()('LedgerUnreadable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const DaemonRecord = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal('server'),
  key: Schema.String,
  title: Schema.String,
  detail: Schema.String,
  startedAt: Schema.Int,
  owner: Schema.Struct({
    thread: Schema.NullOr(Schema.String),
    by: Schema.NullOr(Schema.Struct({ id: Schema.String, kind: Schema.String })),
    test: Schema.Boolean,
    pid: Schema.NullOr(Schema.Int),
    since: Schema.Int,
  }),
  pid: Schema.NullOr(Schema.Int),
  command: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  marker: Schema.NullOr(Schema.String),
})

/** The record a daemon owns: one row per daemon, so two of them (two homes) never overwrite each other. */
const daemonOwnershipId = (pid: number) => `owned:server/${pid}`

/**
 * The command line the daemon records: what `ps -p <pid> -o command=` reports for it, so removal can prove the pid before
 * it signals anything. The CLI starts a daemon as `<node> <script> server run`, or as `<binary> server run` when compiled.
 */
const daemonCommand = (host: HostShape) => (host.script === undefined ? `${host.execPath} server run` : `${host.execPath} ${host.script} server run`)

const ledgerFileOf = (path: Path.Path, home: string) => path.join(home, 'leftovers', 'owners.json')

/**
 * The ledger's rows, whole. A file that is absent is an empty ledger; one that cannot be read or decoded fails, because
 * writing an empty ledger over it would erase every record another starter wrote.
 */
const readLedger = Effect.fn('ledger read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(Effect.catchIf(isMissing, () => Effect.succeed('[]')))
  const rows = decodeLedger(text)
  if (Option.isSome(rows)) return rows.value
  return yield* new LedgerUnreadable({
    message: `the ownership ledger ${file} is not a ledger`,
    hint: `Move ${file} aside, then start the shared server again: it records itself once the file is a ledger.`,
  })
})

/** Whole-file replacement through a temporary neighbour and a rename, like the ledger's own writes: no reader sees half. */
const writeLedger = Effect.fn('ledger write')(function* (file: string, entries: ReadonlyArray<typeof LedgerRow.Type>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  const temporary = `${file}.${hex(SecureRandom.randomBytesUnsafe(8))}.tmp`
  yield* fs.writeFileString(temporary, `${JSON.stringify(entries, null, 2)}\n`)
  yield* fs.rename(temporary, file).pipe(Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)))
})

/**
 * Who started this daemon: the person whose terminal ran the command, named by the login its environment holds (`USER`,
 * else `LOGNAME`). Never the starter's pid: that process exits as soon as the terminal does, which is the whole point of
 * a shared server, so a pid owner would read as a gone owner while the daemon still serves. A daemon is started by a
 * terminal and serves no thread or run, so it records the person and its own pid, and `null` when the environment names
 * no login (a systemd unit, a bare `env -i`): nobody is claimed then, rather than a guessed identity.
 */
const daemonStarter = (host: HostShape) =>
  Effect.map(host.env, env => {
    const login = env['USER'] ?? env['LOGNAME']
    return login === undefined || login.trim() === '' ? null : { id: login.trim(), kind: 'human' }
  })

/**
 * Records this daemon in the ownership ledger before it serves anything: a daemon a person never started by hand is
 * exactly the process a leftover has to name, and `leftovers.remove` takes its id once it is gone. It names the person
 * whose CLI started it and the daemon's own pid, so a scan lists the row only when that pid is dead.
 */
const ownDaemon = (options: { readonly home: string; readonly title: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const host = yield* Host
    const file = ledgerFileOf(path, options.home)
    const entries = yield* readLedger(file)
    const id = daemonOwnershipId(host.pid)
    const at = yield* Clock.currentTimeMillis
    const record: typeof DaemonRecord.Type = {
      id,
      kind: 'server',
      key: String(host.pid),
      title: options.title,
      detail: `${daemonCommand(host)} in ${options.home}`,
      startedAt: at,
      owner: { thread: null, by: yield* daemonStarter(host), test: false, pid: host.pid, since: at },
      pid: host.pid,
      command: daemonCommand(host),
      path: null,
      marker: null,
    }
    yield* writeLedger(file, [record, ...entries.filter(entry => entry.id !== id)])
  }).pipe(
    Effect.catchCause(cause => Effect.logWarning('shared server: could not record itself in the ownership ledger, so leftovers.list will not name it', cause)),
  )

/** Drops the record again, on the clean stop that removes the slot: nothing outlives the daemon that wrote it. */
const disownDaemon = (options: { readonly home: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const file = ledgerFileOf(path, options.home)
    if (!(yield* fs.exists(file))) return
    const id = daemonOwnershipId(host.pid)
    const entries = yield* readLedger(file)
    if (!entries.some(entry => entry.id === id)) return
    yield* writeLedger(
      file,
      entries.filter(entry => entry.id !== id),
    )
  }).pipe(
    Effect.catchCause(cause => Effect.logWarning('shared server: could not drop its record from the ownership ledger; it stays as an owned leftover', cause)),
  )

/** A JSON number of milliseconds from the environment, when it is a whole non-negative value. */
const millisOf = (value: string | undefined): number | undefined => {
  if (value === undefined || value.trim() === '') return undefined
  const parsed = Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

export interface SharedServerSettings {
  /** Exit once no project is loaded and no session is open for this long. */
  readonly idleMs: number
  /** Unload a project after its connections, sessions and runs have been idle for this long. */
  readonly projectIdleMs: number
  /** How many project runtimes may be loaded at once; one more attach is refused with a hint. */
  readonly maxProjects: number
  /** How long a closed terminal's session waits for `server.detach` before its runs are interrupted. */
  readonly graceMs: number
}

/** Defaults from plans/03: idle exit 5 min, project unload 10 min, at most 16 project runtimes. */
const defaults: Omit<SharedServerSettings, 'graceMs'> = { idleMs: 5 * 60_000, projectIdleMs: 10 * 60_000, maxProjects: 16 }

/**
 * What the daemon reads once, at start: `cli.sharedServer*` from `<home>/config.json`, overridden by
 * `NOTRECODE_SHARED_SERVER_IDLE_MS` / `_PROJECT_IDLE_MS` / `_GRACE_MS` for tests (the settings apply on restart, so a
 * running daemon keeps its own values). An unreadable config is not fatal: the defaults run, like a plain `notre`.
 */
const readSettings = Effect.fn('settings read')(function* (options: { readonly home: string; readonly env: Readonly<Record<string, string | undefined>> }) {
  const read = yield* readFileSettings({ home: options.home })

  const cli = read.settings.cli
  const minutes = (value: number | undefined, fallback: number) => (value === undefined ? fallback : value * 60_000)
  return {
    idleMs: millisOf(options.env['NOTRECODE_SHARED_SERVER_IDLE_MS']) ?? minutes(cli?.sharedServerIdleMinutes, defaults.idleMs),
    projectIdleMs: millisOf(options.env['NOTRECODE_SHARED_SERVER_PROJECT_IDLE_MS']) ?? minutes(cli?.sharedServerProjectIdleMinutes, defaults.projectIdleMs),
    maxProjects: cli?.sharedServerMaxProjects ?? defaults.maxProjects,
    graceMs: sessionGraceMs(options.env),
  } satisfies SharedServerSettings
})

/** How often the maintenance tick runs: five seconds, or half the shortest idle window when a test shrinks one. */
const tickIntervalOf = (settings: SharedServerSettings) =>
  Duration.millis(Math.min(5_000, Math.max(50, Math.floor(Math.min(settings.idleMs, settings.projectIdleMs) / 2))))

/** One empty slot directory's cleanup: only when this daemon still owns it (a newer daemon may have taken the slot). */
const releaseServer = (paths: SlotPaths) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const host = yield* Host
    const held = yield* readServerLock(paths)
    if (Option.isNone(held) || held.value !== host.pid) return
    yield* fs.remove(paths.serverFile, { force: true })
    yield* fs.remove(paths.token, { force: true })
    // The directory holds this daemon's log and lock: everything in it is ours.
    yield* fs.remove(paths.directory, { recursive: true, force: true })
  }).pipe(Effect.catchCause(cause => Effect.logWarning('shared server: could not remove its slot files; remove them by hand', cause)))

export interface RunDaemonOptions {
  readonly home: string
  readonly build: string
  readonly envKey: string
  readonly paths: SlotPaths
  readonly env: Readonly<Record<string, string | undefined>>
  readonly settings: SharedServerSettings
}

/**
 * The daemon: one loopback listener with the `?project=` router, one runtime per project booted on first attach and
 * unloaded when idle, and the slot files a terminal uses to find it. It exits when no project is loaded and no session
 * is open for the idle window, when its home or slot is gone, or when another pid owns its lock (plans/03-harness.md
 * "Shared kernel for terminal sessions", §2.3, §2.4, §2.8).
 */
export const runDaemon = Effect.fn('daemon run')(function* (options: RunDaemonOptions): Effect.fn.Return<number, unknown, CliRequirements | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  const path = yield* Path.Path
  const owned = yield* claimServer(options.paths)
  if (!owned) return 0
  // Recorded before it serves: a daemon nobody started by hand is still a process that outlives the terminal that asked
  // for it, and the ledger is the only place `leftovers.list` could name it from.
  yield* ownDaemon({ home: options.home, title: `shared server for ${path.basename(options.home)}` })
  const token = hex(SecureRandom.randomBytesUnsafe(32))
  yield* fs.writeFileString(options.paths.token, token, { mode: 0o600 })
  const sessions = yield* makeSessionRegistry
  const draining = yield* SubscriptionRef.make(false)
  const drain = Effect.gen(function* () {
    yield* SubscriptionRef.set(draining, true)
    yield* fs
      .writeFileString(options.paths.draining, '', { mode: 0o600 })
      .pipe(
        Effect.catchCause(cause =>
          Effect.logWarning("shared server: could not write the slot's draining file; terminals still see it draining through server.info", cause),
        ),
      )
  })
  const runtimes = yield* makeProjectRuntimes({
    pid: host.pid,
    build: options.build,
    token,
    maxProjects: options.settings.maxProjects,
    projectIdleMs: options.settings.projectIdleMs,
    graceMs: options.settings.graceMs,
    draining,
    sessions,
    home: options.home,
    // Read per project boot, so `notre server reload <project>` applies an edited script instead of the daemon's snapshot.
    scriptedModelFile: options.env['NOTRECODE_SCRIPTED_MODEL'],
    drain,
  })
  const handOver = yield* makeHandOver({ home: options.home, build: options.build, hosted: runtimes.hosted })
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1', websocket: { clientTracking: false } })
  // The daemon answers `server.info`, `server.drain`, `server.reload` and `server.unload` itself, so a command with no
  // project of its own (`notre server status|stop|restart|reload|unload`) never boots a runtime to reach them.
  const daemonInfo: Effect.Effect<ServerInfo> = Effect.gen(function* () {
    return {
      pid: host.pid,
      build: options.build,
      sessions: sessions.count(),
      projects: yield* runtimes.list,
      draining: SubscriptionRef.getUnsafe(draining),
    }
  })
  const router: SharedServerRouterOptions = { runtimes, token, daemon: { info: daemonInfo, drain, handOver: handOver.ask } }
  yield* server.serve(makeSharedServerRouter(router))
  const address = HttpServer.formatAddress(server.address)
  const startedAt = yield* Clock.currentTimeMillis
  const serverFile: ServerFile = {
    schema: 2,
    pid: host.pid,
    // Without `?project=`: one daemon serves every project, and a client appends the project it wants.
    url: address,
    build: options.build,
    builtAt: builtAtOf(options.build) ?? null,
    envKey: options.envKey,
    startedAt,
  }
  // Written last: its presence is readiness, and the token is already on disk for the clients that read it.
  yield* writeAtomic({ file: options.paths.serverFile, text: JSON.stringify(serverFile) })
  yield* fs.remove(options.paths.startLock, { force: true })
  const emptySince = yield* Ref.make(Option.none<number>())
  const shouldStop = Effect.gen(function* () {
    const held = yield* readServerLock(options.paths)
    if (Option.isNone(held) || held.value !== host.pid) return true
    if (!(yield* fs.exists(options.paths.directory))) return true
    if (!(yield* fs.exists(options.home))) return true
    // `loaded` counts a project whose boot is in flight too: it registers only once booted, and a boot longer than the
    // idle window used to end the process under the attach that asked for it.
    const busy = (yield* runtimes.loaded).length > 0 || sessions.count() > 0
    const at = yield* Clock.currentTimeMillis
    if (busy) {
      yield* Ref.set(emptySince, Option.none())
      return false
    }
    const since = yield* Ref.get(emptySince)
    if (Option.isNone(since)) {
      yield* Ref.set(emptySince, Option.some(at))
      return false
    }

    const idleFor = at - since.value
    // Draining: exit as soon as nothing is loaded or attached, whatever the idle window (plan §2.9).
    return idleFor >= (SubscriptionRef.getUnsafe(draining) ? 0 : options.settings.idleMs)
  })
  const tick = Effect.gen(function* () {
    yield* runtimes.unloadIdle.pipe(Effect.catchCause(cause => Effect.logWarning('shared server: idle unload failed; projects stay loaded', cause)))
    yield* handOver.tick.pipe(Effect.catchCause(cause => Effect.logWarning('shared server: the hand-over to a newer server failed; it tries again', cause)))
    return yield* shouldStop
  })
  yield* Stream.tick(tickIntervalOf(options.settings)).pipe(
    Stream.mapEffect(() => tick),
    Stream.takeUntil(stop => stop),
    Stream.runDrain,
    // A clean stop: the slot goes, and so does the record that named this daemon a leftover.
    Effect.ensuring(Effect.all([handOver.end, releaseServer(options.paths), disownDaemon({ home: options.home })], { discard: true })),
  )

  return 0
})

/** What a stopping daemon's exit line says about runs: it does not keep a list of them across its projects. */
class RunsUnlisted extends Schema.TaggedError<RunsUnlisted>()('RunsUnlisted', { message: Schema.String, hint: Schema.String }) {}

/**
 * A daemon that stopped serving ends its process within the grace (`NOTRECODE_SERVE_EXIT_GRACE_MS`, else 30 s). Seen on
 * 2026-12-24: `notre daemon` had closed its port and database and removed its slot, then lived on idle for hours, held by
 * something still registered in Node's event loop, out of reach of `notre server status` and `restart`, which find a
 * daemon through its slot. Past the grace its log names what is still open, and the process is forced out; a terminal
 * attached to it finds the next daemon on its next call. The daemon does not list the runs its projects hold, so the
 * line says they could not be read rather than that there are none.
 */
export const boundedDaemon = <A, E, R>(options: { readonly grace: Duration.Duration; readonly serving: Effect.Effect<A, E, R> }) =>
  ServeExit.bounded({
    grace: options.grace,
    report: line => Effect.logWarning(`shared server: ${line}`),
    serving: exit =>
      Effect.scoped(
        options.serving.pipe(
          Effect.ensuring(
            exit.arm(
              Effect.fail(
                new RunsUnlisted({
                  message: 'the shared server does not list the runs of its projects',
                  hint: 'Run `notre runs list` to see the runs still open; the next server resumes them from the journal.',
                }),
              ),
            ),
          ),
        ),
      ),
  })

/** The `server run` handler: resolves this process's slot and runs the daemon in it. */
export const runServer = (): Effect.Effect<number, CliFailure, CliRequirements> =>
  Effect.gen(function* () {
    const host = yield* Host
    const env = yield* host.env
    const path = yield* Path.Path
    const { home } = yield* runtimePaths({ project: null }).pipe(Effect.mapError(cliErrors.renderError))
    // One daemon serves every project of one home (a second home gets its own): the home is what tells two of them apart,
    // and `notre daemon` is what tells it apart from the terminals attached to it.
    titleProcess(`notre daemon ${path.basename(home)}`)
    const build = yield* buildKey
    const key = yield* homeKey(home)
    const environmentKey = yield* envKey({ key, env })
    const paths = yield* slotPaths({ home, build, envKey: environmentKey })
    const settings = yield* readSettings({ home, env })
    const serving = boundedDaemon({ grace: yield* ServeExit.grace, serving: runDaemon({ home, build, envKey: environmentKey, paths, env, settings }) })
    // A daemon a test run started goes with that run, even one killed before its finalizers ran (`testOwnerLoss`).
    return yield* Option.match(yield* testOwnerLoss, { onNone: () => serving, onSome: loss => Effect.raceFirst(serving, Effect.as(loss, 0)) })
  }).pipe(
    Effect.scoped,
    Effect.mapError(cliErrors.renderError),
    // The CLI keeps INFO out of a person's terminal; the daemon's stderr is its slot log, where a boot or an unload is the
    // record `notre server status` points at, so it logs INFO again.
    Effect.provideService(References.MinimumLogLevel, 'Info'),
  )
