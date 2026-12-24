import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { Host } from '@notrecode/host'
import { ByteSize, Cause, Duration, Effect, FileSystem, Option, Path, Result, Schema, type PlatformError } from 'effect'
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner, CommandLine } from 'effect/process'
import { CliFailure } from '../errors.ts'
import { Output } from '../output.ts'
import { reach } from '../reach.ts'
import { buildKey, builtAtOf } from './build-id.ts'
import { daemonEnvironment, envKey } from './environment.ts'
import { ServerInfo } from './server-plugin.ts'
import { type ServerFile, type SlotPaths, claimStartLock, decodeServerFile, discardSlot, homeKey, listSlots, slotPaths, slotReadiness } from './slot.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The terminal's half of the shared server (plans/03-harness.md "Shared kernel for terminal sessions", §2.9, §2.10): find
 * the daemon this build and secret set may attach to, start one on demand under `cli.sharedServer: auto`, ask an older
 * build to drain, and give the caller a `reconnect` that redoes all of it after the daemon went away.
 */

/** What a terminal needs once it may attach: where to connect, with which token, and how to find a fresh daemon later. */
export interface SharedServerAttached {
  /** Carries `?project=<the terminal's project>`. */
  readonly url: string
  readonly token: string
  readonly slot: SlotPaths
  readonly server: ServerFile
  /**
   * After a transport error or a `Draining` event: re-resolve the slot, starting one under `auto`, and answer the new
   * connection details. `None` means run in-process; the reason was already printed with its hint. It fails with code
   * `timeout` when a busy daemon stays silent, and `server_unproven` when it does not prove who it is.
   */
  readonly reconnect: Effect.Effect<Option.Option<SharedServerAttached>, CliFailure, SharedServerRequirements>
  /** For the transport client, which asks it before each reconnect: the token, once the address proved again that it holds it. */
  readonly provenToken: Effect.Effect<Option.Option<string>>
}

type SharedServerMode = 'off' | 'attach' | 'auto'

export interface SharedServerOptions {
  /** The terminal's project: the runtime the daemon boots for it. */
  readonly project: string
  readonly mode: SharedServerMode
  /** The terminal's environment; defaults to this process's. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /**
   * Extra variables for the daemon this terminal starts. Production passes none: the tests' `NOTRECODE_SHARED_SERVER_*`
   * knobs are deliberately kept out of the allowlist and out of `envKey` (opencode's leaked-service-state scar), so only
   * a test can set them, explicitly here.
   */
  readonly daemonEnv?: Readonly<Record<string, string>> | undefined
}

/** What resolving or starting a shared server needs. No runtime import: `notre` boots without `@notrecode/runtime`. */
export type SharedServerRequirements = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Output

export type DaemonTarget = { readonly url: string; readonly token: string }

/** `{status, body}` of one `POST /invoke/<id>` on a daemon, which is how a command reaches a server it did not boot. */
interface DaemonAnswer {
  readonly status: number
  readonly body: unknown
}

const isMissing = (error: PlatformError.PlatformError) => error.reason._tag === 'NotFound'

/** One `POST /invoke/<id>` against a daemon that proved itself, bearer token included: the daemon-level routes need no `?project=`. */
const provenCall = (options: { readonly target: DaemonTarget; readonly operation: string; readonly input: Schema.Json }): Effect.Effect<DaemonAnswer, never> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(`${options.target.url}/invoke/${options.operation}`).pipe(
      HttpClientRequest.setHeader('authorization', `Bearer ${options.target.token}`),
      HttpClientRequest.bodyJsonUnsafe(options.input),
    )
    const response = yield* client.execute(request)
    const body = yield* response.json.pipe(Effect.catch(() => Effect.succeed(undefined)))

    return { status: response.status, body }
  }).pipe(
    // A probe answers "it is not there" by failing; the caller decides what that means, so nothing here fails.
    Effect.catch(() => Effect.succeed({ status: 0, body: undefined })),
    Effect.provide(NodeHttpClient.layerNodeHttp),
  )

/** `provenCall` once the program at the address showed that it holds the token; status 0, and nothing sent, when it did not. */
const daemonCall = Effect.fn('daemon call')(function* (options: {
  readonly target: DaemonTarget
  readonly operation: string
  readonly input: Schema.Json
}): Effect.fn.Return<DaemonAnswer, never> {
  if (!(yield* reach.proves(options.target.url, options.target.token))) return { status: 0, body: undefined }

  return yield* provenCall(options)
})

/** Asks a daemon to take no new session and exit once idle. Bounded: a daemon that is stuck must not hold up its own stop. */
const drain = (target: DaemonTarget): Effect.Effect<boolean, never> =>
  daemonCall({ target, operation: 'server.drain', input: {} }).pipe(
    Effect.timeoutOption('10 seconds'),
    Effect.map(answer => Option.isSome(answer) && answer.value.status === 200),
  )

/** The daemon behind an attached slot, asked at its own address: `None` when it does not answer `server.info`. */
const daemonInfo = Effect.fn('daemon info')(function* (target: DaemonTarget): Effect.fn.Return<Option.Option<ServerInfo>, never> {
  const answered = yield* daemonCall({ target, operation: 'server.info', input: {} }).pipe(Effect.timeoutOption('2 seconds'))

  if (Option.isNone(answered) || answered.value.status !== 200) return Option.none<ServerInfo>()
  return Schema.decodeUnknownOption(ServerInfo)(answered.value.body)
})

const tokenOf = Effect.fn('token of')(function* (paths: SlotPaths) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(paths.token).pipe(
    Effect.map(text => text.trim()),
    Effect.option,
    Effect.map(Option.filter(token => token.length > 0)),
  )
})

/** What a slot looks like right now: attachable, broken (5xx: discard it), busy (it accepts and stays silent), without proof, or not there. */
type SlotProbe =
  | { readonly _tag: 'ready'; readonly token: string; readonly info: ServerInfo }
  | { readonly _tag: 'failed'; readonly reason: string }
  | { readonly _tag: 'busy' }
  | { readonly _tag: 'unproven' }
  | { readonly _tag: 'unreachable'; readonly reason: string }

const probe = Effect.fn('cli probe')(function* (candidate: {
  readonly server: ServerFile
  readonly paths: SlotPaths
}): Effect.fn.Return<SlotProbe, never, FileSystem.FileSystem> {
  const token = yield* tokenOf(candidate.paths)
  if (Option.isNone(token)) return { _tag: 'unreachable', reason: 'its token file is missing' }
  const { url } = candidate.server
  const state = yield* reach.state(url, token.value)
  if (state === 'busy' || state === 'unproven') return { _tag: state }
  if (state === 'gone') return { _tag: 'unreachable', reason: `nothing answers at ${url}` }
  const answered = yield* provenCall({ target: { url, token: token.value }, operation: 'server.info', input: {} }).pipe(Effect.timeoutOption('2 seconds'))

  if (Option.isNone(answered)) return { _tag: 'busy' }
  if (answered.value.status >= 500) return { _tag: 'failed', reason: `server.info answered HTTP ${answered.value.status}` }
  if (answered.value.status !== 200) return { _tag: 'unreachable', reason: `server.info answered HTTP ${answered.value.status}` }
  const info = Schema.decodeUnknownOption(ServerInfo)(answered.value.body)
  if (Option.isNone(info)) return { _tag: 'unreachable', reason: 'server.info answered a shape this build does not know' }
  return { _tag: 'ready', token: token.value, info: info.value }
})

/** Ends once a busy daemon answers, stopped, or gave its address up. The caller then reads the slots again: a restart rewrites them. */
const settled = Effect.fn('busy daemon settled')(function* (candidate: {
  readonly server: ServerFile
  readonly paths: SlotPaths
}): Effect.fn.Return<void, never, FileSystem.FileSystem> {
  const host = yield* Host
  yield* reach.answered(candidate.server.url)
  if (!(yield* host.isAlive(candidate.server.pid)) || (yield* probe(candidate))._tag !== 'busy') return
  yield* settled(candidate).pipe(Effect.delay('250 millis'))
})

/** How a message names a daemon, and what replaces it. */
const named = (server: ServerFile) => ({ server: `the shared server (pid ${String(server.pid)})`, url: server.url, restart: 'notre server restart' })

/** The token for one more connection to `target`, once its address proved again that it holds it. */
const provenToken = (target: DaemonTarget): SharedServerAttached['provenToken'] =>
  Effect.map(reach.state(target.url, target.token), state => (state === 'proven' ? Option.some(target.token) : Option.none()))

/** Waits out a busy daemon, up to `server.busyWaitMs`. A process of its own beside it would only make it busier. */
const waitOut = (candidate: { readonly server: ServerFile; readonly paths: SlotPaths }) =>
  reach.waited({ ...named(candidate.server), until: settled(candidate) })

/** The refusal beside a daemon that runs and did not prove itself: a kernel of our own would share its home. */
const unproven = (server: ServerFile) => reach.unproven(named(server))

const warn = Effect.fn('cli warn')(function* (message: string, hint: string) {
  const output = yield* Output
  yield* output.status(`warning: shared server unavailable (${message}); running in-process.`)
  yield* output.status(`hint: ${hint}`)
})

/** Every slot of a home, whatever its build and secret set: what `notre server status` reads. */
const allSlots = (
  home: string,
): Effect.Effect<ReadonlyArray<{ readonly paths: SlotPaths; readonly server: ServerFile }>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(home, 'servers')
    const names = yield* fs.readDirectory(directory).pipe(Effect.catchIf(isMissing, () => Effect.succeed([])))
    const slots = yield* Effect.forEach(
      names.filter(name => name !== 'key'),
      name =>
        Effect.gen(function* () {
          const text = yield* fs.readFileString(path.join(directory, name, 'server.json')).pipe(Effect.option)

          if (Option.isNone(text)) return undefined
          const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text.value)
          if (Option.isNone(parsed)) return undefined
          const server = Option.getOrUndefined(decodeServerFile(parsed.value))
          if (server === undefined) return undefined
          return { paths: yield* slotPaths({ home, build: server.build, envKey: server.envKey }), server }
        }),
      { concurrency: 8 },
    )

    return slots.filter((slot): slot is { readonly paths: SlotPaths; readonly server: ServerFile } => slot !== undefined)
  }).pipe(
    // A slot whose file cannot be parsed is left alone: another terminal may be writing it right now.
    Effect.catch((_error: PlatformError.PlatformError) => Effect.succeed([])),
  )

/**
 * The read side of the shared server, as one namespace: which home a terminal acts on, the slots of that home, what one
 * slot looks like now and the wait or refusal that follows, and the `server.info` / daemon-level call a command makes
 * against a daemon it did not boot. One export, so the module's other export stays the single entry point a terminal uses.
 */
export const sharedServerSlots = { allSlots, daemonCall, daemonInfo, drain, probe, provenToken, unproven, waitOut }

/**
 * After a start (ours or another terminal's, under the start lock): the slot this attachment is for answers `server.info`
 * once the daemon serves it. A `server.json` left by a dead daemon is not that answer — a restart reuses the file's path,
 * so waiting on the file alone hands the caller the poisoned address of the daemon that died (a reconnect after a kill).
 */
const awaitServing = Effect.fn('serving await')(function* (options: { readonly home: string; readonly directory: string; readonly deadline: number }) {
  while (true) {
    const self = (yield* allSlots(options.home)).find(candidate => candidate.paths.directory === options.directory)
    if (self !== undefined) {
      const probed = yield* probe(self)
      if (probed._tag === 'ready') return { self, token: probed.token }
      if (probed._tag === 'failed') return { self, token: undefined }
      if (probed._tag === 'busy' && WallClock.currentTimeMillis() >= options.deadline) {
        yield* waitOut(self)
        continue
      }
    }
    if (WallClock.currentTimeMillis() >= options.deadline) return undefined
    yield* Effect.sleep(Duration.millis(50))
  }
})

/** Waits for `server.json` to appear (another terminal is starting the daemon), up to the start deadline. */
const waitForServerFile = Effect.fn('for server file wait')(function* (paths: SlotPaths, deadline: number) {
  while (true) {
    const readiness = yield* slotReadiness({ paths, now: WallClock.currentTimeMillis() })
    if (readiness === 'ready') return true
    if (readiness === 'failed' || WallClock.currentTimeMillis() >= deadline) return false
    yield* Effect.sleep(Duration.millis(50))
  }
})

const maxLogBytes = 1024 * 1024

/**
 * Caps `server.log` at 1 MiB before a start, keeping its tail: the hint names that file, so the previous daemon's last
 * words are the ones worth keeping, and one long history never fills the slot directory.
 */
const capLog = (file: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const info = yield* fs.stat(file).pipe(Effect.option)
    if (Option.isNone(info)) return
    const size = ByteSize.toBigInt(info.value.size)
    const keep = BigInt(maxLogBytes)
    if (size <= keep) return
    const tail = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(file, { flag: 'r' })
        yield* handle.seek(size - keep, 'start')

        return Option.getOrElse(yield* handle.readAlloc(maxLogBytes), () => new Uint8Array())
      }),
    )
    yield* fs.writeFile(file, tail)
  }).pipe(Effect.catchCause(cause => Effect.logWarning(`shared server: could not trim ${file}; it stays as it is`, cause)))

/**
 * How to start this CLI again: its own module entry next to this file in a source checkout (what the tests spawn), the
 * script when a bundle was started through `node`, or the compiled binary. Same resolution as `cliCommand`, which cannot
 * be imported here without pulling `apps/cli/src/runtime.ts` into a thin client.
 */
const daemonCommand = Effect.gen(function* () {
  const host = yield* Host
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const entry = yield* path.fromFileUrl(new URL('../main.ts', import.meta.url)).pipe(Effect.option)
  if (Option.isSome(entry) && (yield* fs.exists(entry.value).pipe(Effect.orElseSucceed(() => false))))
    return [host.execPath, entry.value, 'server', 'run'] as const

  if (host.script !== undefined && /\.[cm]?[jt]s$/u.test(host.script) && !host.script.includes('/$bunfs/'))
    return [host.execPath, host.script, 'server', 'run'] as const
  return [host.execPath, 'server', 'run'] as const
})

/**
 * Starts the daemon as a detached child whose stderr is appended to `<slot>/server.log`: the terminal that started it may
 * exit at once, and the hint a later failure prints has to name a file that holds the daemon's own words (shell
 * redirection, not a pipe, so a daemon outliving its starter never writes into a closed pipe).
 */
const spawnDaemon = Effect.fn('daemon spawn')(function* (options: {
  readonly paths: SlotPaths
  readonly home: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly daemonEnv: Readonly<Record<string, string>> | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  yield* fs.makeDirectory(options.paths.directory, { recursive: true, mode: 0o700 })
  yield* capLog(options.paths.log)
  const words = yield* daemonCommand
  const command = Result.getOrThrow(CommandLine.join(words, { format: 'posix' }))
  const log = Result.getOrThrow(CommandLine.quote(options.paths.log, { format: 'posix' }))
  yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(`exec ${command} 2>>${log}`, {
          shell: '/bin/sh',
          cwd: options.home,
          env: { ...daemonEnvironment(options.env), ...options.daemonEnv },
          extendEnv: false,
          detached: true,
          stdin: 'ignore',
          stdout: 'ignore',
          windowsHide: true,
        }),
      )
      // `unref`: the daemon outlives this terminal's scope, which is the whole point of the shared server.
      yield* child.unref
    }),
  )
})

/** The URL a terminal connects to: the daemon's address plus the project whose runtime serves it. */
const projectUrl = (url: string, project: string) => `${url}?project=${encodeURIComponent(project)}`

const attached = (options: {
  readonly server: ServerFile
  readonly paths: SlotPaths
  readonly token: string
  readonly project: string
  readonly reconnect: SharedServerAttached['reconnect']
}) =>
  ({
    url: projectUrl(options.server.url, options.project),
    token: options.token,
    slot: options.paths,
    server: options.server,
    reconnect: options.reconnect,
    provenToken: provenToken({ url: options.server.url, token: options.token }),
  }) satisfies SharedServerAttached

/**
 * One terminal's attempt to be served: a live daemon of this build is attached to, an older build is asked to drain, and
 * under `auto` a daemon is started when none is. A busy daemon is waited for, and one that stays silent fails with code
 * `timeout`; one that runs and does not prove itself fails with `server_unproven`. `None` always means in-process, and every `None` explains itself with a
 * hint on stderr (plan §2.9, §2.10, opencode `service-probe.ts`).
 */
export const sharedServer = Effect.fn('shared server')(function* (
  options: SharedServerOptions,
): Effect.fn.Return<Option.Option<SharedServerAttached>, CliFailure, SharedServerRequirements> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const env = options.env ?? (yield* host.env)
  const project = yield* fs.realPath(options.project).pipe(Effect.option)

  /** Anything unexpected while finding or starting the server is "no shared server", which is a supported mode; a busy or unproven one is not. */
  const safely = (): Effect.Effect<Option.Option<SharedServerAttached>, CliFailure, SharedServerRequirements> =>
    Effect.gen(function* () {
      const outcome = yield* Effect.exit(resolve())
      if (outcome._tag === 'Success') return outcome.value
      const refused = Option.filter(Cause.findErrorOption(outcome.cause), Schema.is(CliFailure))
      if (Option.isSome(refused)) return yield* Effect.fail(refused.value)
      yield* warn(Cause.pretty(outcome.cause), 'Set cli.sharedServer off to always run in-process, or run `notre server status` to see the slot.')

      return Option.none()
    })

  const resolve = (): Effect.Effect<Option.Option<SharedServerAttached>, unknown, SharedServerRequirements> =>
    Effect.gen(function* () {
      if (options.mode === 'off') return Option.none<SharedServerAttached>()
      if (Option.isNone(project))
        return yield* Effect.andThen(
          warn(`${options.project} is not a directory`, 'Run `notre` from the project you want the shared server to host.'),
          Effect.succeed(Option.none<SharedServerAttached>()),
        )
      const home = installationHomeOf({ env, path })
      if (home === undefined)
        return yield* Effect.andThen(
          warn(
            'neither NOTRECODE_HOME nor HOME is set',
            'Set NOTRECODE_HOME to the installation directory, or set cli.sharedServer off to always run in-process.',
          ),
          Effect.succeed(Option.none<SharedServerAttached>()),
        )
      const build = yield* buildKey
      const key = yield* homeKey(home)
      const environmentKey = yield* envKey({ key, env })
      const paths = yield* slotPaths({ home, build, envKey: environmentKey })
      const reconnect = Effect.suspend(safely)
      const candidates = yield* listSlots({ home, envKey: environmentKey })
      const mine = candidates.filter(candidate => candidate.server.build === build).sort((left, right) => right.server.startedAt - left.server.startedAt)

      // A daemon of this exact build: the only one a terminal may attach to (§2.9).
      for (const candidate of mine) {
        const readiness = yield* slotReadiness({ paths: candidate.paths, now: WallClock.currentTimeMillis() })
        if (readiness === 'failed') {
          // No server.json and no live starter: nothing serves this slot, and a start will claim it again.
          yield* discardSlot(candidate.paths)
          continue
        }
        if (readiness === 'starting' && !(yield* waitForServerFile(candidate.paths, WallClock.currentTimeMillis() + 15_000))) continue
        // A dead daemon's port may belong to another program by now.
        if (!(yield* host.isAlive(candidate.server.pid))) {
          yield* discardSlot(candidate.paths)
          continue
        }
        const probed = yield* probe(candidate)
        if (probed._tag === 'busy') {
          yield* waitOut(candidate)
          return yield* resolve()
        }
        if (probed._tag === 'unproven') return yield* Effect.fail(unproven(candidate.server))
        if (probed._tag === 'ready')
          return Option.some(attached({ server: candidate.server, paths: candidate.paths, token: probed.token, project: project.value, reconnect }))
        if (probed._tag === 'failed') {
          // A 5xx readiness answer is evidence the daemon cannot serve: drop its slot instead of waiting out a deadline.
          yield* discardSlot(candidate.paths)
          return yield* Effect.andThen(
            warn(probed.reason, `See ${candidate.paths.log}, or set cli.sharedServer off to always run in-process.`),
            Effect.succeed(Option.none<SharedServerAttached>()),
          )
        }
        return yield* Effect.andThen(
          warn(probed.reason, `The daemon (pid ${candidate.server.pid}) still runs: see ${candidate.paths.log}, or stop it with \`notre server stop\`.`),
          Effect.succeed(Option.none<SharedServerAttached>()),
        )
      }

      // Another build on this home: an older one drains, a newer one is left alone (it exits on its own idle window).
      const mineBuiltAt = builtAtOf(build)
      const others = candidates.filter(candidate => candidate.server.build !== build)
      const isNewer = (candidate: { readonly server: ServerFile }) => {
        const theirs = builtAtOf(candidate.server.build)
        if (theirs === undefined) return false
        return mineBuiltAt === undefined || theirs > mineBuiltAt
      }
      const newer = others.filter(isNewer)
      if (newer.length > 0)
        return yield* Effect.andThen(
          warn(
            `a newer NOTREcode (${newer[0]?.server.build}) owns this home's shared server`,
            'Run that version, or `notre server stop` from it; this one runs in-process.',
          ),
          Effect.succeed(Option.none<SharedServerAttached>()),
        )
      if (options.mode === 'attach')
        return yield* Effect.andThen(
          warn(
            `no shared server runs for ${build}`,
            'Run `notre` once with cli.sharedServer auto to start one, or set cli.sharedServer off to always run in-process.',
          ),
          Effect.succeed(Option.none<SharedServerAttached>()),
        )
      // Under `auto` we are about to take the home: ask every older build to drain, so two versions never serve one project.
      for (const older of others) {
        const token = yield* tokenOf(older.paths)
        if (Option.isNone(token)) continue
        if (!(yield* drain({ url: older.server.url, token: token.value })))
          yield* Effect.flatMap(Output, output =>
            output.status(
              `warning: could not ask the older shared server (${older.server.build}, pid ${older.server.pid}) to drain; it exits on its own once its terminals leave.`,
            ),
          )
      }

      // Start on demand, once, under `start.lock`: the loser waits for `server.json` instead of spawning a second daemon.
      const starting = yield* slotReadiness({ paths, now: WallClock.currentTimeMillis() })
      if (starting === 'starting' || starting === 'ready') {
        if (!(yield* waitForServerFile(paths, WallClock.currentTimeMillis() + 15_000)))
          return yield* Effect.andThen(
            warn('the shared server did not finish starting', `See ${paths.log}, or set cli.sharedServer off to always run in-process.`),
            Effect.succeed(Option.none<SharedServerAttached>()),
          )
      } else {
        const claim = yield* claimStartLock({ paths, pid: host.pid, now: WallClock.currentTimeMillis() })
        if (claim === 'owned') {
          const started = yield* Effect.exit(spawnDaemon({ paths, home, env, daemonEnv: options.daemonEnv }))
          if (started._tag === 'Failure')
            return yield* Effect.andThen(
              warn('could not start the daemon', `See ${paths.log}, or set cli.sharedServer off to always run in-process.`),
              Effect.succeed(Option.none<SharedServerAttached>()),
            )
        }
        if (!(yield* waitForServerFile(paths, WallClock.currentTimeMillis() + 15_000)))
          return yield* Effect.andThen(
            warn('the shared server did not come up', `See ${paths.log}, or set cli.sharedServer off to always run in-process.`),
            Effect.succeed(Option.none<SharedServerAttached>()),
          )
      }
      const serving = yield* awaitServing({ home, directory: paths.directory, deadline: WallClock.currentTimeMillis() + 15_000 })
      if (serving === undefined)
        return yield* Effect.andThen(
          warn('the shared server wrote no server.json', `See ${paths.log}, or set cli.sharedServer off to always run in-process.`),
          Effect.succeed(Option.none<SharedServerAttached>()),
        )
      if (serving.token === undefined)
        return yield* Effect.andThen(
          warn('the shared server it started does not answer', `See ${paths.log}, or set cli.sharedServer off to always run in-process.`),
          Effect.succeed(Option.none<SharedServerAttached>()),
        )

      return Option.some(attached({ server: serving.self.server, paths: serving.self.paths, token: serving.token, project: project.value, reconnect }))
    })
  return yield* safely()
})
