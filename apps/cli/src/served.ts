import { Host, LockHolder } from '@notrecode/host'
import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { Clock, Config, Effect, FileSystem, Option, Path, type PlatformError, Redacted, Schema, Stream } from 'effect'
import { diskConfig } from './disk-config.ts'
import { cliErrors, type CliFailure } from './errors.ts'
import { lastServe } from './last-serve.ts'
import { projectPath } from './project.ts'
import { reach } from './reach.ts'
import { serviceUnit } from './serve-unit.ts'
import { serversOf } from './servers-config.ts'
import { sharedServerSlots } from './shared-server/attach.ts'
import { versionLabel } from './version.ts'

/**
 * What a terminal compares before it uses this server: its project, the key of its `NOTRECODE_*` values (an HMAC, never the
 * values: `terminalKey`), and the protocol versions it speaks. Plain integers here: this module is read by commands that
 * never load the transport.
 */
const ServedTerminals = Schema.Struct({
  project: Schema.String,
  envKey: Schema.String,
  protocol: Schema.Struct({ min: Schema.Int, max: Schema.Int }),
})
export type ServedTerminals = typeof ServedTerminals.Type

/**
 * The address the running `notre serve` bound, recorded at `<home>/servers/served.json` when it starts. A one-shot
 * `notre web sign-in` reads it: a login link minted from the configured `server.host`/`server.port` alone can point at a port
 * nothing listens on (a `--port 0` server, or another process's `--port`), and printing a link that opens nothing is a
 * dead end. The daemon's slot files (`servers/<build>-<envKey>/server.json`) record the shared server, not `notre serve`.
 */
export const ServedAddress = Schema.Struct({
  /** 3 adds `build`; 2 is a record a build without the stamp wrote, still read so an older server is found. */
  schema: Schema.Literals([2, 3]),
  /** The `notre serve` pid, so an exit removes only its own record. */
  pid: Schema.Int,
  /** `http://host:port`: the bound origin, never a wildcard host (the runtime does not record one). */
  url: Schema.String,
  startedAt: Schema.Number,
  /**
   * The recovery boot: `notre serve --safe` / `NOTRECODE_SAFE=1` boots core plugins only, with no profile, project config or
   * plugin file. The record is the boot answer every other reader sees (`notre web sign-in`, a page), so it says which boot
   * this server is: without it a page cannot tell a core-only server from a fully configured one.
   */
  safe: Schema.Boolean,
  /** The way out of safe mode, for whoever reads the record and wonders why nothing installed is running. */
  safeHint: Schema.NullOr(Schema.String),
  /**
   * The build that wrote the record (`BuildRelation` in `./shared-server/build-id.ts`), so `notre serve` can tell a home it
   * already serves from one an older build holds. Absent on a schema-2 record.
   */
  build: Schema.optionalKey(Schema.String),
  hot: Schema.optionalKey(Schema.Boolean),
  /** The version observed at boot, not the current HEAD of a checkout that may have moved. */
  version: Schema.optionalKey(Schema.String),
  /** The service unit that runs this server (`notre serve install`), which a takeover keeps it under (`./serve-unit.ts`). */
  unit: Schema.optionalKey(Schema.String),
  /**
   * The `--host` a person started it with (a successor inherits its predecessor's), which `notre serve --restart` keeps;
   * absent when it bound what the config names. Not the `pinnedHost` an earlier build wrote: that build also recorded the
   * `--host` an older predecessor forwarded on every restart, which pinned loopback over `server.lan.enabled`.
   */
  explicitHost: Schema.optionalKey(Schema.String),
  /**
   * The password this server process minted for programs on this machine (`ServerControl.homePassword`): a session's shell
   * hook and its MCP address send it instead of the owner token, and a `notre` command once the server proved on `/health`
   * that it holds it. A secret, like `secrets/SERVER_OWNER`: never printed.
   */
  password: Schema.optionalKey(Schema.String),
  /** What started it when no person did: `guard` (`./serve-guard.ts`). macOS may give it other permissions than one started in Terminal. */
  startedBy: Schema.optionalKey(Schema.String),
  /** The database file this server has open: a changed `sqlite` setting waits for its restart, so the config can name another. */
  sqlite: Schema.optionalKey(Schema.String),
  /** Present only while this server takes terminals (`cli.terminalsJoinServer`); without it a terminal treats it as another version. */
  terminals: Schema.optionalKey(ServedTerminals),
})
export type ServedAddress = typeof ServedAddress.Type

const recordFile = Effect.fn('file record')(function* (home: string) {
  const path = yield* Path.Path

  return path.join(home, 'servers', 'served.json')
})

const configOption = (name: string) => Config.option(Config.String(name)).pipe(Effect.orElseSucceed((): Option.Option<string> => Option.none()))

/**
 * The installation home every `notre` command resolves: `NOTRECODE_HOME`, else `$HOME/.notrecode`, through the one rule
 * the pre-boot readers share (`@notrecode/runtime-contracts/cli-settings`).
 */
export const installationHome: Effect.Effect<string, CliFailure, Path.Path> = Effect.gen(function* () {
  const path = yield* Path.Path
  const env = {
    NOTRECODE_HOME: Option.getOrUndefined(yield* configOption('NOTRECODE_HOME')),
    HOME: Option.getOrUndefined(yield* configOption('HOME')),
  }
  const home = installationHomeOf({ env, path })
  if (home !== undefined) return home
  return yield* cliErrors.failure('no installation home', 'Set NOTRECODE_HOME to the folder notrecode keeps its data in.', 'config_invalid')
})

/** What a person reads when the record says `safe: true`: the two ways back to the configured boot. */
const safeLeaveHint = "Restart without --safe or unset NOTRECODE_SAFE to boot with this installation's profile, project config and plugin files."

/** Whether this process runs the recovery boot: the same provider read the runtime makes, so `--safe` and the variable agree. */
const safeBoot: Effect.Effect<boolean> = Effect.map(configOption('NOTRECODE_SAFE'), Option.match({ onNone: () => false, onSome: value => value !== '' }))

const InstallationVersion = Schema.Struct({ version: Schema.String, commit: Schema.NullOr(Schema.String) })

const versionOf = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  read.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(InstallationVersion)),
    Effect.map(found => (found.commit === null ? found.version : `${found.version} (source ${found.commit.slice(0, 12)})`)),
    Effect.option,
    Effect.timeoutOption('5 seconds'),
    Effect.map(Option.flatten),
  )

/** What a server cannot read back from its address: the directory it serves from, its profile, and whether it is pinned. */
export interface ServeStart {
  readonly project: string
  readonly profile: string | undefined
  readonly pinned: boolean
}

/**
 * Records the bound address of this `notre serve`: a temporary neighbour named for this pid (two servers recording at once never
 * share one) renamed over the path, mode 0600, like the slot files.
 */
const record = (options: {
  readonly home: string
  readonly url: string
  readonly hot?: boolean
  readonly version?: string | undefined
  readonly explicitHost?: string | undefined
  readonly password?: string | undefined
  readonly sqlite?: string | undefined
  /** How this server was started, for whoever has to start it again (`./last-serve.ts`). */
  readonly start?: ServeStart | undefined
  readonly terminals?: ServedTerminals | undefined
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const file = yield* recordFile(options.home)
    const safe = yield* safeBoot
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
    // Imported here: a command that only reads the record never loads the digest `buildKey` needs.
    const build = yield* Effect.promise(() => import('./shared-server/build-id.ts')).pipe(Effect.flatMap(module => module.buildKey))
    const successor = yield* Effect.promise(() => import('./serve-successor.ts'))
    const startedBy = yield* successor.startedBy
    const address: ServedAddress = {
      schema: 3,
      pid: host.pid,
      url: options.url.replace(/\/$/u, ''),
      startedAt: yield* Clock.currentTimeMillis,
      safe,
      safeHint: safe ? safeLeaveHint : null,
      build,
      hot: options.hot === true,
      version: options.version ?? versionLabel,
      ...(options.explicitHost === undefined ? {} : { explicitHost: options.explicitHost }),
      ...(options.password === undefined ? {} : { password: options.password }),
      ...(startedBy === undefined ? {} : { startedBy }),
      ...(options.sqlite === undefined ? {} : { sqlite: options.sqlite }),
      ...(options.terminals === undefined ? {} : { terminals: options.terminals }),
      ...Option.match(Option.fromNullishOr(yield* serviceUnit.current), { onNone: () => ({}), onSome: unit => ({ unit }) }),
    }
    yield* fs.writeFileString(`${file}.${String(host.pid)}.tmp`, JSON.stringify(address), { mode: 0o600 })
    yield* fs.rename(`${file}.${String(host.pid)}.tmp`, file)
    if (options.start !== undefined)
      yield* lastServe.write(options.home, {
        schema: 1,
        program: yield* successor.serveProgram(options.home),
        project: options.start.project,
        port: Number(new URL(address.url).port),
        pinned: options.start.pinned,
        safe,
        ...(options.explicitHost === undefined ? {} : { host: options.explicitHost }),
        ...(options.start.profile === undefined ? {} : { profile: options.start.profile }),
      })
  }).pipe(
    // The record is how another command finds this server (`notre web sign-in`, `notre serve --restart`): a boot that cannot
    // write it still serves, but says so instead of leaving those commands waiting on a file that never appears.
    Effect.catchCause(cause =>
      Effect.logWarning(
        `served record: ${options.home}/servers/served.json could not be written, so \`notre web sign-in\` and \`notre serve --restart\` will not find this server at ${options.url}; check that ${options.home} is writable`,
        cause,
      ),
    ),
  )

/**
 * Removes this process's record when it stops, and never another `notre serve`'s. The record is read first and left alone
 * when it names another pid: a successor that recorded itself while this one drained owns the path now, and moving the path
 * aside to compare pids (what this did) made a serving home look serverless for the length of the move, which is the window
 * an HMR breaker's reader found empty. Only a record that still names this pid, or none, is this process's to remove; the
 * move is kept for the record this process read as its own, so a successor that writes between the read and the move gets
 * its record back instead of losing it.
 */
const forget = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const file = yield* recordFile(home)
    const taken = path.join(path.dirname(file), `served.json.${String(host.pid)}.stopping`)
    const current = yield* fs.readFileString(file).pipe(Effect.option)
    const named = Option.flatMap(current, body => Schema.decodeUnknownOption(Schema.fromJsonString(ServedAddress))(body))
    if (Option.isSome(named) && named.value.pid !== host.pid) return
    const mine = yield* fs.rename(file, taken).pipe(
      Effect.as(true),
      Effect.catchIf(
        error => error.reason._tag === 'NotFound',
        () => Effect.succeed(false),
      ),
    )
    if (!mine) return
    const text = yield* fs.readFileString(taken).pipe(Effect.option)
    const address = Option.flatMap(text, body => Schema.decodeUnknownOption(Schema.fromJsonString(ServedAddress))(body))
    if (Option.isSome(address) && address.value.pid !== host.pid) {
      // Another server's record: a successor that recorded itself while this one drained. Put it back unless it already
      // wrote a newer one (then this copy is the stale one and goes).
      if (yield* fs.exists(file)) return yield* fs.remove(taken, { force: true })
      return yield* fs.rename(taken, file)
    }
    yield* fs.remove(taken, { force: true })
  }).pipe(Effect.catchCause(cause => Effect.logWarning("served record: could not remove this server's address file as it stopped", cause)))

/** The record as written, alive or not: a takeover reads the port and pid of the server it replaces. */
const recorded = Effect.fn('served record read')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(yield* recordFile(home)).pipe(Effect.option)

  return Option.flatMap(text, body => Schema.decodeUnknownOption(Schema.fromJsonString(ServedAddress))(body))
})

/** The `notre serve` this home runs, as its record names it: what a second one compares its own build with. */
export interface LiveServer {
  readonly pid: number
  readonly url: string
  /** The build that recorded it; `undefined` on a record written before the stamp existed. */
  readonly build: string | undefined
  /** The recovery boot: core plugins only, so it answers less than this home's configuration does. */
  readonly safe: boolean
  readonly hot: boolean
  readonly version: string | undefined
  /** The service unit that runs it, `undefined` when none does. */
  readonly unit: string | undefined
  readonly explicitHost: string | undefined
  readonly startedBy: string | undefined
  /** False while it accepts connections but left `/health` unanswered for a second: busy, or still booting. */
  readonly answered: boolean
  /**
   * The recorded password, once the server showed that it holds it. `undefined` means whoever listens there may be another
   * program, and no secret is sent to it.
   */
  readonly provenPassword: Redacted.Redacted | undefined
}

/** The live `notre serve` of this home, busy or not; `None` when none recorded one, its pid died or its port is closed. */
const liveAddress = (home: string): Effect.Effect<Option.Option<LiveServer>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const host = yield* Host
    const file = yield* recordFile(home)
    const text = yield* fs.readFileString(file).pipe(Effect.option)
    if (Option.isNone(text)) return Option.none<LiveServer>()
    const address = Schema.decodeUnknownOption(Schema.fromJsonString(ServedAddress))(text.value)
    if (Option.isNone(address)) return Option.none<LiveServer>()
    // A recycled port can answer on the recorded address; the pid says whether this home's `notre serve` still owns it.
    if (!(yield* host.isAlive(address.value.pid))) return Option.none<LiveServer>()
    const url = address.value.url.replace(/\/$/u, '')
    const { password } = address.value
    const state = yield* reach.state(url, password)
    if (state === 'gone') return Option.none<LiveServer>()

    return Option.some({
      pid: address.value.pid,
      url,
      build: address.value.build,
      safe: address.value.safe,
      hot: address.value.hot === true,
      version: address.value.version,
      unit: address.value.unit,
      explicitHost: address.value.explicitHost,
      startedBy: address.value.startedBy,
      answered: state !== 'busy',
      provenPassword: state === 'proven' && password !== undefined ? Redacted.make(password) : undefined,
    })
  }).pipe(Effect.catchCause(() => Effect.succeed(Option.none<LiveServer>())))

/** The live `notre serve` of this home once it answers: what a restart waits for, where a busy boot is not ready yet. */
const servingServer = (home: string) =>
  Effect.map(
    liveAddress(home),
    Option.filter(server => server.answered),
  )

/** Waits out a busy server: what the record names once that answers, `None` once it is gone. One `/health` at a time. */
const settled = Effect.fn('busy server settled')(function* (
  home: string,
  url: string,
): Effect.fn.Return<Option.Option<LiveServer>, never, FileSystem.FileSystem | Path.Path> {
  yield* reach.answered(url)
  // Read again rather than trusted: a restart may have recorded another server at another address meanwhile.
  const live = yield* liveAddress(home)

  if (Option.isNone(live) || live.value.answered) return live
  // A successor that has not recorded itself yet answers at once: without a pause this would ask it without end.
  return yield* settled(home, live.value.url).pipe(Effect.delay('250 millis'))
})

/**
 * This home's `notre serve`, once it answers; `None` when none is alive. A busy one is waited for up to
 * `server.busyWaitMs`, and one that stays silent fails with code `timeout`: the caller passes that on and never does the
 * work itself, because a second program beside a busy server makes it busier. The limit covers reaching the server only,
 * not the operation the caller then asks it for.
 */
const reachableServer = Effect.fn('live server reach')(function* (
  home: string,
): Effect.fn.Return<Option.Option<LiveServer>, CliFailure, FileSystem.FileSystem | Path.Path> {
  const live = yield* liveAddress(home)
  if (Option.isNone(live) || live.value.answered) return live
  const { url } = live.value
  return yield* reach.waited({ server: '`notre serve`', url, restart: 'notre serve --restart', until: settled(home, url) })
})

/** The origin of `reachableServer`, for a caller that sends it nothing secret. */
const reachable = (home: string) =>
  Effect.map(
    reachableServer(home),
    Option.map(server => server.url),
  )

/** `reachable` for the home this command resolves. */
const liveHere = Effect.flatMap(installationHome, reachable)

/** The origin of this home's live `notre serve` (`liveAddress`), busy or not: for a text that only names it. */
const origin = (home: string): Effect.Effect<Option.Option<string>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.map(
    liveAddress(home),
    Option.map(server => server.url),
  )

const siblingRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, url: Schema.String })))

/** Suggest another home only after local discovery fails. Never authenticate against a sibling. */
const siblingHint = Effect.fn('served sibling discovery')(function* (home: string, command: string) {
  const root = Option.getOrUndefined(yield* configOption('HOME'))
  if (!root) return undefined
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))
  for (const name of names) {
    if (!name.startsWith('.notrecode') || /[\r\n]/u.test(name)) continue
    const candidate = path.resolve(root, name)
    if (candidate === path.resolve(home)) continue
    const text = yield* fs.readFileString(yield* recordFile(candidate)).pipe(Effect.option)
    const record = Option.flatMap(text, siblingRecord)
    if (Option.isNone(record) || record.value.pid <= 0 || !(yield* host.isAlive(record.value.pid))) continue
    const url = record.value.url.replace(/\/$/u, '')
    if (!/^https?:\/\/[^/?#@\s]+$/u.test(url)) continue
    if ((yield* reach.state(url, undefined)) !== 'unproven') continue
    const folder = /^[\w./-]+$/u.test(candidate) ? candidate : quoted(candidate)
    return `A server is running in ${candidate}. Run \`NOTRECODE_HOME=${folder} notre ${command}\`.`
  }

  return undefined
})

/**
 * The running `notre serve` origin `notre web sign-in` must name. With none live, the call is refused before minting anything: a
 * code whose link opens nothing is worse than a hint that names the command to start.
 */
const requireOrigin: Effect.Effect<string, CliFailure, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const home = yield* installationHome
  const live = yield* reachable(home)
  if (Option.isSome(live)) return live.value
  return yield* cliErrors.failure(
    `no \`notre serve\` is running for ${home}, so a sign-in link would open nothing`,
    (yield* siblingHint(home, 'web sign-in')) ?? 'Start it with `notre serve` (it prints the address it serves), then run `notre web sign-in` again.',
    'server_unreachable',
  )
})

/** A name printed inside a command: bare when it is a plain word, single-quoted as a shell reads it otherwise. */
const quoted = (name: string) => (/^[\w.-]+$/u.test(name) ? name : `'${name.replaceAll("'", String.raw`'\''`)}'`)

/**
 * The servers this installation paired, by name, read from its own files: a shell whose home runs no `notre serve` still
 * knows which paired server records requests, because the pairing is in this installation's config. An unreadable or
 * undecodable config names none — the hint then falls back to the home alone, which is always true. Names only: a token
 * is a reference, and even that never reaches an output.
 */
const pairedNames: Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const disk = yield* diskConfig({ project: yield* projectPath })
  const servers = yield* serversOf(disk.config)

  return servers.map(server => server.name)
}).pipe(Effect.catchCause(() => Effect.succeed([] satisfies ReadonlyArray<string>)))

/**
 * What an empty `notre web requests` adds: the home it read and whether that home's `notre serve` is up. A page asks the
 * installation that serves it, so a shell on another home (a systemd unit's `NOTRECODE_HOME`) finds nobody waiting.
 *
 * A home that runs no server but paired one has the answer one flag away, and a person who just installed on their
 * laptop does not guess `--server` (QA remote #5): the hint names the flag, the alias and the command listing aliases.
 */
const whereRequestsWait: Effect.Effect<string, CliFailure, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const home = yield* installationHome
  const live = yield* origin(home)
  if (Option.isSome(live)) return `looked in ${home}, whose \`notre serve\` at ${live.value} records every request its page sends.`
  const hint = yield* siblingHint(home, 'web requests')
  if (hint !== undefined) return `looked in ${home}, where no server is running. ${hint}`
  const paired = yield* pairedNames

  /** The command that reads another installation's requests, which is where a page's requests live. */
  const theirs = 'NOTRECODE_HOME=<its home> notre web requests'
  if (paired.length === 0)
    return `looked in ${home}, where no \`notre serve\` is running: a page asks the installation that serves it. On that machine run \`${theirs}\`, or start one here with \`notre serve\`.`
  const first = quoted(paired[0] ?? '')
  const names = paired.map(quoted).join(', ')
  return `looked in ${home}, where no \`notre serve\` is running, but this installation paired ${first}: run \`notre web requests --server ${first}\` to read the requests that server records (names: ${names}; \`notre servers list\` shows them), or on that machine run \`${theirs}\`.`
})

/** `<home>/servers/serve.lock`: the pid of the one `notre serve` this home runs. Liveness is checked (`LockHolder`), never a heartbeat. */
const ServeLock = Schema.Struct({ pid: Schema.Int })

/** The pid the lock names now: after a takeover, the server a draining one handed its port to. */
const holder = Effect.fn('served lock holder')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(yield* lockFile(home)).pipe(Effect.option)

  return Option.map(
    Option.flatMap(text, body => Schema.decodeUnknownOption(Schema.fromJsonString(ServeLock))(body)),
    lock => lock.pid,
  )
})

/**
 * Whether a live `notre serve` holds `home`: its lock names a process that still runs and wrote it (`LockHolder`). Only that server recovers the home's
 * runs; any other process that boots a kernel over it would adopt them on its own plugin set.
 */
const heldLive = (home: string) =>
  Effect.gen(function* () {
    const pid = yield* holder(home)
    if (Option.isNone(pid)) return false
    return yield* LockHolder.holds({ pid: pid.value, lock: yield* lockFile(home) })
  }).pipe(Effect.orElseSucceed(() => false))

const lockFile = Effect.fn('lock file')(function* (home: string) {
  const path = yield* Path.Path

  return path.join(home, 'servers', 'serve.lock')
})

const alreadyExists = (error: PlatformError.PlatformError) => error.reason._tag === 'AlreadyExists'

const writeLock = Effect.fn('lock write')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  return yield* fs.writeFileString(file, JSON.stringify({ pid: host.pid }), { flag: 'wx', mode: 0o600 }).pipe(
    Effect.as(true),
    Effect.catchIf(alreadyExists, () => Effect.succeed(false)),
  )
})

/** The refusal a second `notre serve` on one home prints: who holds it, where it answers, how to open or stop it. */
const heldBy = Effect.fn('held by')(function* (options: { readonly home: string; readonly pid: number; readonly file: string; readonly notreCommand: string }) {
  const live = yield* origin(options.home)

  const elsewhere = 'or serve another installation with `NOTRECODE_HOME=<another folder> notre serve`'
  if (Option.isSome(live))
    return cliErrors.failure(
      `\`notre serve\` (pid ${String(options.pid)}) already serves ${options.home} at ${live.value}; two servers on one home would run its triggers and schedules twice`,
      `Open it with \`${options.notreCommand} web login\`, stop it with \`${options.notreCommand} serve stop\`, ${elsewhere}.`,
    )
  return cliErrors.failure(
    `\`notre serve\` (pid ${String(options.pid)}) already holds ${options.home}, and has not recorded an address yet`,
    `Wait for it to print its address, stop it with \`kill ${String(options.pid)}\`, ${elsewhere}. If pid ${String(options.pid)} is not a \`notre serve\`, remove ${options.file}.`,
  )
})

/**
 * Claims the home for this `notre serve` until the scope closes: one server per installation, because two would both run
 * the home's triggers, schedules and recorded address. `wx` on the lock decides a race; a lock whose pid died, or now
 * belongs to another program, is removed and claimed once. A lock that cannot be read or decoded refuses (fail closed) and names the file.
 *
 * `takeover` (`notre serve --restart`) claims a home a live server holds: the lock is renamed over with this pid, and the
 * answer is the pid it replaces, which then hands its port over and drains. `None` when nobody held it.
 */
const claim = (options: { readonly home: string; readonly notreCommand: string; readonly takeover?: boolean }) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const file = yield* lockFile(options.home)
      yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
      if (yield* writeLock(file)) return Option.none<number>()
      const text = yield* fs.readFileString(file).pipe(Effect.option)
      const held = Option.flatMap(text, body => Schema.decodeUnknownOption(Schema.fromJsonString(ServeLock))(body))
      if (Option.isNone(held))
        return yield* cliErrors.failure(
          `${file} names no \`notre serve\` this command can check, so another one may already serve ${options.home}`,
          `If no \`notre serve\` runs for this home, remove ${file} and start again.`,
        )
      const isHeld = yield* LockHolder.holds({ pid: held.value.pid, lock: file })
      if (isHeld && options.takeover === true) {
        yield* fs.writeFileString(`${file}.tmp`, JSON.stringify({ pid: host.pid }), { mode: 0o600 })
        yield* fs.rename(`${file}.tmp`, file)
        return Option.some(held.value.pid)
      }
      if (isHeld) {
        const refusal = yield* heldBy({ ...options, pid: held.value.pid, file })
        return yield* refusal
      }
      yield* fs.remove(file, { force: true })
      if (yield* writeLock(file)) return Option.none<number>()
      return yield* cliErrors.failure(
        `another \`notre serve\` started on ${options.home} at the same moment`,
        `Run \`${options.notreCommand} web login\` to open the one that won, or stop it and start again.`,
      )
    }).pipe(
      Effect.catchTag('PlatformError', error =>
        Effect.fail(
          cliErrors.failure(
            `could not claim ${options.home} for this \`notre serve\`: ${error.message}`,
            'Check that the home folder is writable by this user, then start again.',
            'config_invalid',
          ),
        ),
      ),
    ),
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* Host
        const file = yield* lockFile(options.home)
        const text = yield* fs.readFileString(file)
        const held = Schema.decodeUnknownOption(Schema.fromJsonString(ServeLock))(text)
        if (Option.isSome(held) && held.value.pid === host.pid) yield* fs.remove(file, { force: true })
      }).pipe(Effect.catchCause(() => Effect.void)),
  )

/**
 * Ctrl-C is a stop somebody asked for, from the first second of a boot on: noted for the guard on a Mac
 * (`./serve-guard.ts`), which otherwise starts a server again. SIGTERM is not, because a Mac that shuts down sends it
 * too; `notre serve stop` leaves its own note. A server that handed the home over notes nothing: the next one serves.
 */
const noteInterrupt = Effect.fn('serve interrupt note')(function* (home: string) {
  const host = yield* Host
  const noted = Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      yield* restore(host.onSignal('SIGINT').pipe(Stream.runHead))
      if (Option.contains(yield* holder(home), host.pid)) yield* lastServe.markStopped({ home, by: 'Ctrl-C' })
    }),
  ).pipe(Effect.catchCause(cause => Effect.logWarning('serve: could not note that this server was stopped on purpose', cause)))
  // In the server's scope, not its fiber: the note is written before the lock is given back.
  yield* Effect.forkScoped(noted, { startImmediately: true })
})

/**
 * Names this process in the lock again, renamed over whatever it holds: a successor that died after its takeover renamed
 * the lock left a dead pid in it, and the server that keeps the home is this one.
 */
const reclaim = Effect.fn('served lock reclaim')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  const file = yield* lockFile(home)
  yield* fs.writeFileString(`${file}.tmp`, JSON.stringify({ pid: host.pid }), { mode: 0o600 })
  yield* fs.rename(`${file}.tmp`, file)
})

/**
 * The shared servers another command already started for this home, with their pids and addresses. `notre serve` runs its
 * own process and stops with it, so a daemon left over from a terminal session keeps running and keeps the home's
 * triggers and schedules: saying so is the only way a person learns that `kill` on the pid `notre serve` printed does not
 * stop it. A stale slot (its pid is gone) is not named.
 */
const otherServers = (home: string): Effect.Effect<ReadonlyArray<{ readonly pid: number; readonly url: string }>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const host = yield* Host
    const slots = yield* sharedServerSlots.allSlots(home)
    const live = yield* Effect.forEach(slots, slot =>
      Effect.map(host.isAlive(slot.server.pid), alive => (alive && slot.server.pid !== host.pid ? { pid: slot.server.pid, url: slot.server.url } : undefined)),
    )

    return live.filter((entry): entry is { readonly pid: number; readonly url: string } => entry !== undefined)
  }).pipe(Effect.catchCause(() => Effect.succeed([])))

/**
 * Puts the home's claim back on the pid this process displaced, for a takeover that failed before it served: the
 * `serve.lock` names this pid again, so the old server keeps owning a home it never stopped serving. Only a lock this
 * process still holds is rewritten, so a concurrent successor's claim is never undone.
 */
const returnLock = (options: { readonly home: string; readonly previous: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const host = yield* Host
    const file = yield* lockFile(options.home)
    const text = yield* fs.readFileString(file).pipe(Effect.option)
    const held = Option.flatMap(text, body => Schema.decodeUnknownOption(Schema.fromJsonString(ServeLock))(body))
    if (Option.isNone(held) || held.value.pid !== host.pid) return
    yield* fs.writeFileString(`${file}.tmp`, JSON.stringify({ pid: options.previous }), { mode: 0o600 })
    yield* fs.rename(`${file}.tmp`, file)
  }).pipe(Effect.catchCause(() => Effect.void))

/**
 * The served address a one-shot command reads, and the one-server-per-home claim `notre serve` takes, as one namespace.
 * `liveOrigin` is the read a command that only needs the address makes (`notre threads list --remote`): what this home's
 * `notre serve` bound, and `None` when no record, a dead pid or a closed port says none is running.
 * `liveHere` is the same read for the home the command resolves.
 */
export const served = {
  home: installationHome,
  requireOrigin,
  liveOrigin: reachable,
  reachableServer,
  liveHere,
  liveServer: liveAddress,
  servingServer,
  recorded,
  record,
  versionOf,
  forget,
  safeBoot,
  otherServers,
  whereRequestsWait,
  claim,
  noteInterrupt,
  holder,
  heldLive,
  returnLock,
  reclaim,
}
