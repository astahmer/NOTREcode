import { installationHomeOf, readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import { Host, titleProcess } from '@notrecode/host'
import { connect, type Connection } from '@notrecode/sdk/client'
import { lazyConnection, mouseEnabled, parseArguments, processInput, rememberFrames, runTui } from '@notrecode/tui'
import { Cause, Config, Deferred, Effect, FileSystem, Layer, Logger, Option, Path, Record, Stream } from 'effect'
import { cliErrors, type CliFailure } from '../errors.ts'
import { bufferedOutput, Output } from '../output.ts'
import { projectPath } from '../project.ts'
import { rawTerminal } from '../raw-terminal.ts'
import type { CliRequirements } from '../runtime.ts'
import { buildKey } from './build-id.ts'
import { sharedServer, sharedServerSlots } from './attach.ts'
import { serverSession } from './server-plugin.ts'
import { asksOtherBoot, readSharedServerSetting } from './setting.ts'

/**
 * `notre tui` as a thin client (plans/03-harness.md "Shared kernel for terminal sessions", §2.11, chunk D3): connect to the
 * shared server for this project's runtime, hold a session for the terminal's environment, and drive the full-screen UI
 * over that connection. No `@notrecode/runtime` and no `../runtime.ts` import, not even a dynamic one: the in-process
 * fallback is the caller's (`runLocalTui`'s `inProcess`), because a dynamic import here would put the modules it shares
 * with this file into chunks this file loads eagerly.
 */

export interface ThinTuiOptions {
  /** `--url`: an explicit server, which is never gated on the build (a mismatch warns and the TUI still opens). */
  readonly url: string | undefined
  readonly tokenEnv: string | undefined
  readonly color: string | undefined
  readonly mouse: boolean | undefined
}

/** The environment the TUI's argument parser reads: the token variable `--token-env` names, plus the colour hints. */
const environment = (tokenEnv: string) =>
  Effect.gen(function* () {
    const names = [tokenEnv, 'NO_COLOR', 'COLORTERM', 'TERM']
    const values = yield* Effect.forEach(names, name => Effect.map(Config.option(Config.String(name)), value => [name, Option.getOrUndefined(value)] as const))

    return Object.fromEntries(values)
  }).pipe(Effect.orElseSucceed((): Record.ReadonlyRecord<string, string | undefined> => ({})))

/** What `notre tui` reads from the installation's `tui` section before it draws: the mouse default and the extra status items. */
export interface TuiFileSection {
  readonly mouse: boolean | undefined
  /** `tui.statusItems`: hidden status items this status line draws anyway (the sharing chip); empty when unset. */
  readonly statusItems: ReadonlyArray<string>
}

/**
 * `tui.mouse` and `tui.statusItems` from the installation's config.json, in one read, here rather than through
 * `runtimePaths`/`loadInstallation`: those live in `@notrecode/runtime`, which a thin client must not pull in (the
 * import-graph test pins this). Exported as a seam because `notre tui` is the TUI people run: a setting this read drops
 * never reaches the loop, which is how `tui.statusItems` once worked only in `apps/tui`'s own entry. Unreadable means unset.
 */
export const tuiFileSection = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const read = yield* readFileSettings({ home: installationHomeOf({ env, path }) })

    return { mouse: read.settings.tui?.mouse, statusItems: read.settings.tui?.statusItems ?? [] } satisfies TuiFileSection
  }).pipe(Effect.orElseSucceed((): TuiFileSection => ({ mouse: undefined, statusItems: [] })))

/** An explicit `--url` server, or the slot this project may attach to: the address and token a thin client connects with. */
interface TuiTarget {
  readonly url: string
  readonly token: string
  readonly project: string
  /** The daemon's build, when it answered; `undefined` for a plain `notre serve`. */
  readonly build: string | undefined
}

/**
 * Opens the session `chosen` names and waits until the server attaches this terminal: the connection the TUI drives, or
 * `none` when the server did not attach within 10 seconds (the caller then runs in-process). The connection, its session
 * stream and their finalizers live in the caller's scope, as long as the TUI.
 */
const attach = Effect.fn('cli attach')(function* (options: {
  readonly chosen: TuiTarget
  readonly env: Record.ReadonlyRecord<string, string | undefined>
  /** What a server that starts draining tells this terminal; it keeps its session until it ends. */
  readonly onDraining: Effect.Effect<void>
}) {
  const out = yield* Output
  const host = yield* Host
  const chosen = options.chosen
  const env = options.env
  const connection = `${chosen.url.replace(/\/$/u, '')}?project=${encodeURIComponent(chosen.project)}`
  const attached = yield* Deferred.make<void>()
  const client = yield* Effect.tryPromise({
    try: () => connect(connection, { token: chosen.token, client: { kind: 'tui', name: 'notre tui' } }),
    catch: error =>
      cliErrors.failure(
        `could not open the shared server connection: ${String(error)}`,
        `Read ${chosen.url} in \`notre server status\`, or set cli.sharedServer off to run in-process.`,
        'server_unreachable',
      ),
  })
  const close = Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
  yield* Effect.addFinalizer(() => close)
  const project = chosen.project
  yield* client.effect
    .stream(serverSession, {
      cwd: project,
      project,
      env: Record.filter(env, (value): value is string => value !== undefined),
      client: { pid: host.pid, build: yield* buildKey.pipe(Effect.mapError(cliErrors.renderError)) },
    })
    .pipe(
      Stream.tap(event => (event._tag === 'Attached' ? Effect.asVoid(Deferred.succeed(attached, undefined)) : options.onDraining)),
      Stream.runDrain,
      Effect.forkScoped,
    )
  const joined = yield* Deferred.await(attached).pipe(Effect.timeoutOption('10 seconds'))
  if (Option.isSome(joined)) return Option.some(client.effect)
  yield* close
  yield* out.status('warning: the shared server did not attach this terminal; running in-process.')
  yield* out.status(`hint: read the slot log, or set cli.sharedServer off.`)

  return Option.none<Connection>()
})

/** The TUI's own argv for these flags, its parse, the mouse reporting they and `tui.mouse` ask for, and `tui.statusItems`. */
const tuiSettings = Effect.fn('tui settings')(function* (options: ThinTuiOptions) {
  const argv = [
    ...(options.url === undefined ? [] : ['--url', options.url]),
    ...(options.tokenEnv === undefined ? [] : ['--token-env', options.tokenEnv]),
    ...(options.color === undefined ? [] : ['--color', options.color]),
    ...(options.mouse === undefined ? [] : [options.mouse ? '--mouse' : '--no-mouse']),
  ]
  const settings = yield* environment(options.tokenEnv ?? 'NOTRECODE_TOKEN')

  const parsed = parseArguments(argv, settings)
  if (parsed._tag !== 'Run') return Option.none()
  const file = yield* tuiFileSection(yield* (yield* Host).env)

  return Option.some({
    options: parsed.options,
    mouse: mouseEnabled({ flag: parsed.options.mouse, setting: file.mouse, env: settings }),
    statusItems: file.statusItems,
  })
})

/**
 * `notre tui --url <server>` against a shared server. Answers `false` when that address is a plain `notre serve` (or the flags
 * draw no TUI), which is the caller's cue to run the `--url` client; anything that means "attached but broken" fails
 * with a hint instead of pretending it ran.
 */
export const runThinTui = Effect.fn('thin tui run')(function* (
  options: ThinTuiOptions & { readonly url: string },
): Effect.fn.Return<boolean, CliFailure, CliRequirements> {
  titleProcess('notre tui')
  const settings = yield* tuiSettings(options)
  if (Option.isNone(settings)) return false
  const target = yield* explicitTarget({ url: options.url, token: settings.value.options.token })
  if (Option.isNone(target)) return false
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const out = yield* Output
      const connection = yield* attach({
        chosen: target.value,
        env: yield* (yield* Host).env,
        onDraining: out.status('the shared server is draining; this terminal keeps its session until it ends'),
      })
      if (Option.isNone(connection)) return false
      const tui = runTui({
        connection: connection.value,
        place: 'remote',
        color: settings.value.options.color,
        mouse: settings.value.mouse,
        statusItems: settings.value.statusItems,
        input: processInput,
      })
      yield* tui.pipe(Effect.provide(rawTerminal))

      return true
    }),
  )
})

/**
 * The connection the local loop draws on before the boot answers. Its first screen call loads the target, so the loop
 * paints and takes keys while the shared server starts or the kernel boots in this process.
 *
 * A boot that failed ends every screen call at once instead of leaving it waiting for a connection that never comes: an
 * `Effect.never` here made each screen's spinner hang until `runLocalTui`'s race ended the command. A `Connection`'s
 * error channel is `SdkError`, which no `CliFailure` belongs to, so the failure rides the cause — the loop's own
 * `catchCause` renders it with its message and hint, and the same `CliFailure` fails the command below.
 */
const localConnection = (booted: Deferred.Deferred<Connection, CliFailure>): Connection =>
  lazyConnection({ channel: 'local', load: Deferred.await(booted).pipe(Effect.orDie) })

/** `runLocalTui`'s connection, exported as one seam: the boot-failure test drives the connection the loop draws on. */
export const localLoop = { connection: localConnection }

/**
 * `notre tui` on this installation: the loop starts at once, on a connection that resolves later, so the terminal draws and
 * takes keys while the shared server starts or the kernel boots in this process. Behind it, the slot this project may
 * attach to (`cli.sharedServer`), else an in-process runtime — both in this command's scope, so leaving the loop stops
 * them. A boot that fails leaves the loop and fails the command with its own hint. What either path prints or logs while
 * the loop owns the screen would tear it, so it is held and printed after the loop leaves the alternate screen.
 * `onLoop` runs once the loop owns the screen: from then on the loop, not the caller, gives the shell its screen back.
 * `inProcess` boots this installation's runtime when no shared server serves it, hands `ready` the kernel's connection and
 * holds the runtime until interrupted (`commands/tui.ts` `inProcessConnection`).
 *
 * `false` means these flags draw no TUI (an invalid value): the caller's in-process command reports it.
 */
export const runLocalTui = (
  options: Omit<ThinTuiOptions, 'url'> & {
    readonly onLoop: Effect.Effect<void>
    readonly inProcess: (options: { readonly ready: (connection: Connection) => Effect.Effect<unknown> }) => Effect.Effect<never, CliFailure, CliRequirements>
  },
): Effect.Effect<boolean, CliFailure, CliRequirements> =>
  Effect.scoped(
    Effect.gen(function* () {
      titleProcess('notre tui')
      const settings = yield* tuiSettings({ ...options, url: undefined })
      if (Option.isNone(settings)) return false
      const out = yield* Output
      const env = yield* (yield* Host).env
      const held = yield* bufferedOutput
      const logged: Array<string> = []
      const heldLogger = Logger.make(entry => {
        logged.push(Logger.formatSimple.log(entry))
      })
      const booted = yield* Deferred.make<Connection, CliFailure>()
      // The boot shares this thread with the loop: started before the loop's first frame, its module loading and plugin
      // setups would hold that frame (and the keys typed into it) back by their whole length.
      const drew = yield* Deferred.make<void>()
      yield* Effect.gen(function* () {
        yield* Deferred.await(drew)
        const target = yield* slotTarget(env)
        // A draining notice printed after the loop left would describe a session that is already over.
        const attached = Option.isNone(target) ? Option.none<Connection>() : yield* attach({ chosen: target.value, env, onDraining: Effect.void })
        if (Option.isSome(attached)) return yield* Deferred.succeed(booted, attached.value)
        return yield* options.inProcess({ ready: connection => Deferred.succeed(booted, connection) })
      }).pipe(
        Effect.catchDefect(defect => Effect.fail(cliErrors.renderError(defect))),
        Effect.onError(cause => (Cause.hasInterruptsOnly(cause) ? Effect.void : Deferred.failCause(booted, cause))),
        Effect.withSpan('tui boot'),
        Effect.provide(Layer.merge(held.layer, Logger.layer([heldLogger]))),
        Effect.forkScoped,
      )
      const remember = yield* rememberFrames({ home: settings.value.options.home, env, target: undefined })
      const connection = localLoop.connection(booted)
      const loop = runTui({
        connection,
        place: 'local',
        color: settings.value.options.color,
        mouse: settings.value.mouse,
        statusItems: settings.value.statusItems,
        input: processInput,
        onFrame: (frame, model) => Effect.andThen(Deferred.succeed(drew, undefined), remember(frame, model)),
      }).pipe(Effect.provide(rawTerminal))
      const bootFailed = Effect.andThen(Deferred.await(booted), Effect.never)
      const release = Effect.gen(function* () {
        yield* out.write(yield* held.stdout)
        yield* out.diagnostic(yield* held.stderr)
        yield* out.diagnostic(logged.map(line => `${line}\n`).join(''))
      })
      yield* options.onLoop
      yield* Effect.raceFirst(loop, bootFailed).pipe(Effect.ensuring(release))

      return true
    }),
  )

/**
 * The slot this project may attach to: `auto` starts one, `attach` only joins, `off` means the in-process TUI, and so does
 * a terminal that asks for another boot than the daemon runs (a profile switch, `--safe`, an LKG rollback).
 */
const slotTarget = Effect.fn('slot target')(function* (env: Record.ReadonlyRecord<string, string | undefined>) {
  if (yield* asksOtherBoot) return Option.none<TuiTarget>()
  // An unreadable config means `auto`, exactly as `readSharedServerSetting` documents: the runtime reports it at boot.
  const mode = yield* readSharedServerSetting({ env }).pipe(Effect.orElseSucceed(() => 'auto' as const))
  if (mode === 'off') return Option.none<TuiTarget>()
  const project = yield* projectPath.pipe(Effect.mapError(cliErrors.renderError))
  const attached = yield* sharedServer({ project, mode, env })

  if (Option.isNone(attached)) return Option.none<TuiTarget>()
  return Option.some({ url: attached.value.server.url, token: attached.value.token, project, build: attached.value.server.build })
})

/**
 * An explicit `--url`: never gated on the build. A shared server answers `server.info` at its own address; a plain
 * `notre serve` does not, and the caller then runs today's in-process/`--url` path. A different build warns and continues
 * (a person who pasted a URL meant that server).
 */
const explicitTarget = Effect.fn('explicit target')(function* (options: { readonly url: string; readonly token: string | undefined }) {
  const fs = yield* FileSystem.FileSystem
  const project = yield* projectPath.pipe(Effect.mapError(cliErrors.renderError))
  const resolved = yield* fs.realPath(project).pipe(Effect.option)
  if (Option.isNone(resolved)) return Option.none<TuiTarget>()
  if (options.token === undefined) return Option.none<TuiTarget>()
  const info = yield* sharedServerSlots.daemonInfo({ url: options.url, token: options.token })
  if (Option.isNone(info)) return Option.none<TuiTarget>()
  const mine = yield* buildKey.pipe(Effect.mapError(cliErrors.renderError))
  if (info.value.build !== mine) {
    const output = yield* Output
    yield* output.status(`warning: ${options.url} runs ${info.value.build}, this terminal ${mine}; connecting anyway (an explicit --url is never gated).`)
  }

  return Option.some({ url: options.url, token: options.token, project: resolved.value, build: info.value.build })
})
