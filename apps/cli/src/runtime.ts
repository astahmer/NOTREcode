import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Notices } from '@notrecode/kernel/notices'
import { type Plugin } from '@notrecode/kernel/plugin'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import {
  Runtime,
  Secrets,
  type BuiltinPlugin,
  type RestartAsk,
  local,
  withLocalParticipant,
  type RuntimeServices,
  type ServerHandoff,
} from '@notrecode/runtime'
import { Config, Context, Effect, FileSystem, Option, type Path, Stdio, type Stream, type Terminal } from 'effect'
import type { ServeRestarted, ServeRestartFailed } from '@notrecode/runtime-contracts/serve-restart'
import { databaseHold } from './database-hold.ts'
import { cliErrors } from './errors.ts'
import { diskConfig } from './disk-config.ts'
import { type CliServices, SharedRuntime } from './shared-runtime.ts'
import { commandEntry } from './command-table.ts'
import { commandBuiltins, invokedCommand } from './exposed/command-boot.ts'
import type { Contributors } from './exposed/manifest-file.ts'
import { narrowWatch, onNarrowed } from './exposed/watched-kernel.ts'
import { settleNarrowed, unlessWidened } from './exposed/widened.ts'
import { noticeSink } from './notices.ts'
import { Output } from './output.ts'
import { capabilities, type Capability, entriesOf } from './capabilities.ts'
import type { PlatformServices, ProfileLayer } from './profile.ts'
import { projectPath } from './project.ts'
import { installationHome, served } from './served.ts'
import { TurnClaim } from './turn-claim.ts'
import { loadScriptedModel } from '@notrecode/runtime/scripted'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { HostLifetime, PluginControl } from '@notrecode/runtime-contracts/services'

/**
 * What a command handler may use. The kernel, the runtime shape and secrets come from the profile layer; the platform
 * services, the terminal and the output sinks are provided once by the entry point.
 */
export type CliEnvironment = PlatformServices | Stdio.Stdio | Terminal.Terminal | Output | Kernel | Runtime | Secrets

/** What the caller must provide: everything a command may use that the profile does not build itself. */
export type CliRequirements = PlatformServices | Stdio.Stdio | Terminal.Terminal | Output

/**
 * The built-in entry ids a profile composes: unset (every real boot) means every entry the CLI ships. The render-parity
 * baselines provide a fixed, minimal set, so a baseline proves what a command prints and not the built-in list of the
 * day: adding a built-in or one of its settings moves no baseline, while a deliberate printer change still fails one.
 */
export const ProfileBuiltins = Context.Reference<ReadonlyArray<string> | undefined>('notrecode/cli/ProfileBuiltins', {
  defaultValue: () => undefined,
})

/** Runs `use` on the shared runtime when there is one; `undefined` means the caller boots its own profile. */
const onSharedRuntime = Effect.fn('on shared runtime')(function* <A, E>(use: (services: CliServices) => Effect.Effect<A, E, CliEnvironment>) {
  const shared = yield* SharedRuntime

  if (shared === undefined) return undefined
  return { value: yield* use(shared.services).pipe(Effect.provideContext(shared.context), Effect.mapError(cliErrors.renderError)) }
})

export interface CoreRuntimeOptions {
  readonly pluginLoad?: 'watch' | 'once' | 'off'
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  /**
   * This boot only reads a server's address and token, and the command runs on that server: it starts the secret entries
   * and nothing else. A pairing's token lives in a backend store, so without them the profile answers
   * `secret:SERVER_<NAME> is not set` (QA remote 2026-12-01). Its database is an empty one in memory: on the server's own,
   * a step that waits for that server's restart left its plugin out and ended the boot (2026-12-25, `triggers`).
   */
  readonly secrets?: boolean
}

/** The built-in entries that resolve a `secret:` reference, named once; one the config leaves off stays off. */
const secretEntries: ReadonlyArray<string> = ['secret-stores', 'secret-vaults']

/**
 * A one-shot command loads plugin files once (never watches), so an installation or project plugin that replaces or
 * decorates an operation serves the CLI exactly as it serves the server. When no source directory holds a
 * `*.plugin.ts` file, or `plugins.load` is `off`, the plugin host is not imported at all, which keeps the fast path fast.
 * Trust is asked first, like the runtime does at boot: an untrusted project's `.notrecode/config.json` is never read (a
 * broken one cannot fail the command) and its plugin directories never count.
 */
/**
 * `once` when a plugin source holds a plugin file, or when `withPluginHost` (full-profile commands, which start, wake and
 * drive runs): a run pins every plugin of the generation that started it, the plugin host's own included, so a command
 * booted without it could not wake a run `notre serve` (which always loads it) started, nor the reverse (`PlanDrift`).
 * `withPluginHost` is only asked when no file decides it: a command that narrows answers it by reading its snapshot.
 */
const oneShotPluginLoad = <R>(project: string, options: { readonly withPluginHost: Effect.Effect<boolean, never, R> }) =>
  Effect.gen(function* () {
    // `notre --safe` / `NOTRECODE_SAFE=1`: no plugin files at all, so a broken one cannot stop the recovery command.
    if (Option.getOrElse(yield* Config.option(Config.String('NOTRECODE_SAFE')), () => '') !== '') return 'off' as const
    const fs = yield* FileSystem.FileSystem
    const { config } = yield* diskConfig({ project })
    if (config.plugins.load === 'off') return 'off' as const
    const holdsPlugins = yield* Effect.forEach(
      config.plugins.sources,
      source =>
        fs.readDirectory(source.directory).pipe(
          Effect.map(names => names.some(name => name.endsWith('.plugin.ts') && !name.startsWith('.'))),
          // A missing directory holds no plugin; the runtime reports real configuration problems at boot.
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 'unbounded' },
    )

    return holdsPlugins.some(Boolean) || (yield* options.withPluginHost) ? ('once' as const) : ('off' as const)
  }).pipe(Effect.mapError(cliErrors.renderError))

/**
 * The agent turn whose shell runs this command (`./turn-claim.ts`): the agent a native turn exports, else the thread's
 * own agent. A boot that loads no agents cannot name one, and the command keeps the configured participant.
 */
const turnCaller = Effect.fn('cli turn caller')(function* (kernel: KernelShape, home: string) {
  const turn = yield* TurnClaim.turn(home)
  if (turn === undefined) return undefined
  if (turn.agent !== undefined) return { agent: turn.agent, thread: turn.thread }
  const ofThread = yield* TurnClaim.agentOf(turn.thread, kernel.invokeEncoded)

  return Option.getOrUndefined(Option.map(ofThread, agent => ({ agent, thread: turn.thread })))
})

/** Runs `use` inside `layer`, under the configured participant, and renders an expected failure as `CliFailure`. */
const boot = Effect.fn('cli boot')(function* <A, E>(
  layer: ProfileLayer,
  project: string,
  use: (services: CliServices) => Effect.Effect<A, E, CliEnvironment>,
  // A command ends sooner than a turn it starts, so beside a live server it leaves its runs to that server.
  lifetime: typeof HostLifetime.Service = { takesRuns: false },
  // A boot that only reads the server's token has a database of its own (`emptyDatabase`): no step in it waits.
  onlyReadsToken = false,
): Effect.fn.Return<A, import('./errors.ts').CliFailure | E, CliRequirements> {
  const held = lifetime.takesRuns === true || onlyReadsToken ? undefined : yield* databaseHold.beside(project)
  const program = Effect.gen(function* () {
    const kernel = yield* Kernel
    const runtime = yield* Runtime
    // A plugin whose setup stopped is only left out of the kernel, its guards too: the command must not go on without it.
    yield* databaseHold.refuse(held)
    // Never race boot recovery: it would see this command's new runs as stranded and resume one mid-flight. A server does
    // not wait: its port already takes requests, and recovery ends only when each turn a crash left open has ended, which
    // can take hours. Until its command goes on, no agent and no `notre serve --restart` finds its address.
    if (lifetime.takesRuns !== true) yield* Effect.ignore(runtime.recovery)
    // An operation of a built-in this build does not ship fails naming the install, not `notre plugins enable`.
    const control = yield* Effect.serviceOption(PluginControl)
    if (Option.isSome(control)) cliErrors.printWith({ notInstalled: new Set((yield* control.value.active).notInstalled) })
    // Provenance (thread author, message author, approval mode) is the installation's configured participant, and the
    // surface is this terminal: a stop this command sends records that it came from the CLI, not from a page. Run from an
    // agent turn's shell, it is that turn's agent acting for the participant; a server is nobody's command.
    const turn = lifetime.takesRuns === true ? undefined : yield* turnCaller(kernel, runtime.config.home)
    return yield* use({ kernel, runtime, project }).pipe(
      withLocalParticipant({
        participant: runtime.config.participant,
        project,
        correlationId: WallClock.randomId(),
        channel: 'cli',
        ...(turn === undefined ? {} : { turn }),
      }),
    )
  })
  // The notice channel this process prints through (`notices.ts`). Provided before the layer, so every plugin setup
  // of the generation raises into the CLI's own voice instead of writing a log record on a person's terminal.
  const notices = yield* noticeSink
  return yield* program.pipe(
    Effect.provide(layer),
    // Provided before the layer, like the notices: the profile composes its built-ins with this, so a one-shot boot
    // never forks a pump into a process that is about to exit.
    Effect.provideService(HostLifetime, lifetime),
    Effect.provideService(Notices, notices),
    databaseHold.under(held),
    Effect.catch(error => Effect.fail(cliErrors.renderError(error))),
  )
})

/** The boot one hand-written command narrows to, with the words and operations a widen is recorded under. */
interface CommandBoot {
  readonly only: ReadonlyArray<string>
  readonly command: string
  readonly operations: ReadonlyArray<string>
  readonly contributors: Contributors
}

/**
 * The built-in entries a hand-written command boots: the operations its command-table row names, each with the boot set
 * the shipped snapshot records for it. `None` boots every enabled entry, and it is the answer whenever the derivation is
 * unsure (`./exposed/command-boot.ts`) or one of its operations once needed more (`./exposed/widened.ts`). Read from this
 * process's argv, so a REPL or a bare `notre` narrows nothing.
 */
const commandOnlyBuiltins: Effect.Effect<Option.Option<CommandBoot>, never, Stdio.Stdio | FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const command = invokedCommand(args)
  const target = commandEntry(command.join(' '))?.target
  const operations = target?.kind === 'operations' ? target.operations : []
  const only = yield* unlessWidened({ operations, only: yield* commandBuiltins({ command, bundled: globalThis.NOTRE_BUILD_ID !== undefined }) })

  if (Option.isNone(only)) return Option.none()
  const { manifestFile } = yield* Effect.promise(() => import('./exposed/manifest-file.ts'))

  const current = yield* manifestFile.currentContributors({ bundled: manifestFile.bundledBuild(), first: 'snapshot' })

  return Option.map(current, contributors => ({ only: only.value, command: command.join(' '), operations, contributors }))
})

/**
 * Runs `use` on the narrowed layer. When the call reaches an entry that boot left out before a write began, or the
 * narrowed generation does not boot at all, the same command runs once more on the full layer; a write that began is
 * never run twice (`./exposed/widened.ts`). A failure the call met on its own (a missing thread, a refused guard) stays a
 * failure.
 */
const bootNarrowed = <A, E>(options: {
  readonly boot: CommandBoot
  readonly narrowed: Effect.Effect<ProfileLayer, never, CliRequirements>
  readonly full: Effect.Effect<ProfileLayer, never, CliRequirements>
  readonly project: string
  readonly lifetime?: typeof HostLifetime.Service
  readonly use: (services: CliServices) => Effect.Effect<A, E, CliEnvironment>
}): Effect.Effect<A, import('./errors.ts').CliFailure | E, CliRequirements> =>
  Effect.gen(function* () {
    const watch = yield* narrowWatch
    const exit = yield* Effect.exit(
      Effect.flatMap(options.narrowed, layer =>
        boot(
          layer,
          options.project,
          services =>
            onNarrowed({
              kernel: services.kernel,
              watch,
              operations: options.boot.operations,
              only: options.boot.only,
              contributors: options.boot.contributors,
              use: kernel => options.use({ ...services, kernel }),
            }),
          options.lifetime,
        ),
      ),
    )
    return yield* settleNarrowed({
      exit,
      watch,
      command: options.boot.command,
      operations: options.boot.operations,
      full: Effect.flatMap(options.full, layer => boot(layer, options.project, options.use, options.lifetime)),
    })
  }).pipe(Effect.withSpan('cli command narrowed', { attributes: { builtins: options.boot.only.length } }))

/**
 * The core profile: the runtime's built-in plugins only (threads, runs, usage, decisions, runtime.info) plus what the
 * command adds. Commands that need no capability use it, so they never import a model provider, the tools or the agent
 * loop. Chosen as a layer type rather than inferred: `local` returns a structural layer whose exact output is long.
 */
export const withCoreRuntime = Effect.fn('with core runtime')(function* <A, E>(
  use: (services: CliServices) => Effect.Effect<A, E, CliEnvironment>,
  options: CoreRuntimeOptions = {},
): Effect.fn.Return<A, import('./errors.ts').CliFailure | E, CliRequirements> {
  const shared = yield* onSharedRuntime(use)
  if (shared !== undefined) return shared.value
  const project = yield* projectPath.pipe(Effect.mapError(cliErrors.renderError))
  const only = yield* ProfileBuiltins
  const pluginLoad = options.pluginLoad ?? (yield* oneShotPluginLoad(project, { withPluginHost: Effect.succeed(false) }))
  const onlyReadsToken = options.secrets === true
  const keep = onlyReadsToken ? secretEntries : []
  // A one-shot command behind a live server must not recover the server's runs: it would adopt them in a process that
  // is about to exit. A home no server holds keeps recovering, as before.
  const liveServerHoldsHome = Effect.flatMap(Effect.option(installationHome), home =>
    Option.isSome(home) ? served.heldLive(home.value) : Effect.succeed(false),
  )
  const coreOptions = {
    project,
    recoverRuns: !(yield* liveServerHoldsHome),
    builtins: (distribution: ReadonlyArray<BuiltinPlugin>) =>
      [...distribution.filter(entry => !capabilityEntryIds.has(entry.id)), pluginManagerBuiltin, ...placeholdersOf(distribution)].filter(
        entry => only === undefined || only.includes(entry.id) || keep.includes(entry.id),
      ),
    pluginLoad,
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
  }
  // A narrowed boot recovers no run: recovery is a write, and a narrowed boot is a query's.
  const layerOf = (narrowed: ReadonlyArray<string> | undefined): Effect.Effect<ProfileLayer> =>
    Effect.succeed(narrowed === undefined ? local(coreOptions) : local({ ...coreOptions, onlyBuiltins: narrowed, recoverRuns: false }))
  if (onlyReadsToken) {
    const layer = local({ ...coreOptions, onlyBuiltins: secretEntries, recoverRuns: false, emptyDatabase: true })
    return yield* boot(layer, project, use, undefined, onlyReadsToken)
  }
  // Only a one-shot boot that loads no plugin file may narrow: a plugin file can extend any operation.
  const narrowed = pluginLoad === 'off' ? yield* commandOnlyBuiltins : Option.none()
  if (Option.isNone(narrowed)) return yield* boot(yield* layerOf(undefined), project, use)
  return yield* bootNarrowed({ boot: narrowed.value, narrowed: layerOf(narrowed.value.only), full: layerOf(undefined), project, use })
})

export interface CliRuntimeOptions {
  /** Capabilities to turn on by default; omitted means every one of them. */
  readonly capabilities?: ReadonlyArray<Capability>
  /** Keep only these built-in entry ids; omitted means every entry (`ProfileBuiltins` feeds it). */
  readonly builtins?: ReadonlyArray<string>
  /**
   * Boot only these of the enabled entries and what they require (a one-shot query, `exposed/narrow.ts`). Ignored when
   * plugin files load: a plugin file may extend any operation, so that command boots everything.
   */
  readonly onlyBuiltins?: ReadonlyArray<string>
  /** A generated query that limits capabilities must not recover a run pinned to a full generation. */
  readonly readOnly?: boolean
  /**
   * Boot recovery of stranded runs (`runs.recover`). `false` for a command that only watches a turn: a reader must never
   * take a turn over from the driver that holds it, nor resume one whose driver is gone behind the user's back.
   */
  readonly recoverRuns?: boolean | undefined
  /** `config`: the installation's `plugins.load` (default `watch`), for long-running commands. Omitted: one-shot loading. */
  readonly pluginLoad?: 'watch' | 'once' | 'off' | 'config'
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  readonly mode?: 'local' | 'server'
  /**
   * This boot lives for one call: a built-in whose pump must outlive the process (the integration queue) records durably
   * and starts no fiber. Omitted means long-lived, which is `notre serve`, the daemon, the TUI and an embedded kernel.
   */
  readonly submitOnly?: boolean
  /**
   * This process drives the runs it starts even beside a live server: a person watches them here (the TUI, the REPL, a
   * turn `placement` kept). Omitted: beside a live server they are left to it (`HostLifetime.takesRuns`).
   */
  readonly drivesRuns?: boolean
  /** `notre serve`: whether this server gave its port to a next one (`HostLifetime.handedOver`). */
  readonly handedOver?: Effect.Effect<boolean>
  /** `notre serve` starts a held run in a process of its own project (`HostLifetime.hostHeld`). */
  readonly hostHeld?: (typeof HostLifetime.Service)['hostHeld']
  /** New threads get their JJ workspace in `threads.create` (`notre chat new --workspace`). */
  readonly autoWorkspace?: boolean
  /** `notre serve --hot`: a built-in plugin's source saved in this checkout reloads in this process. */
  readonly hot?: boolean
  /** `server.host` / `server.port` override for the transport the server profile binds (`notre serve --port`), and a takeover's handoff. */
  readonly server?: {
    readonly host?: string
    readonly port?: number | undefined
    readonly handoff?: ServerHandoff | undefined
    /** `serve.restart` in this process: the `notre serve` command starts its successor (`apps/cli/src/serve-handoff.ts`). */
    readonly restart?: ((ask: RestartAsk) => Effect.Effect<ServeRestarted, ServeRestartFailed>) | undefined
    /** Emits when a successor `restart` started died and this server serves on (`--hot` watches core saves again). */
    readonly servingAgain?: Stream.Stream<void> | undefined
    /** A takeover's successor under `--hot`: when it was started, so it serves the saves made while it booted. */
    readonly hotSince?: number | undefined
  }
}

/** The entries only the full profile loads: what a capability switches, and the opt-in runtimes and code mode. */
const capabilityEntryIds = new Set([...capabilities.flatMap(entriesOf), 'agent-runtimes', 'codemode'])

/**
 * The capability entries under their ids, loading nothing: a core command never needs them, even when the config turns
 * one on, but a config file that configures one (`notre config set models.attemptsPerModel 2`) must not make it fail as
 * an unknown built-in.
 */
const capabilityPlaceholders: ReadonlyArray<BuiltinPlugin> = [...capabilityEntryIds].map(id => ({
  id,
  description: `${id} (loaded by the full CLI profile)`,
  enabledByDefault: false,
  resolve: () => Effect.succeed([]),
}))

/**
 * The placeholders, each still declaring the notification kinds of the entry it stands for (M62): the kinds come from
 * the entries now, so a placeholder that declared none would drop the accounts' and the runtimes' kinds from a core
 * command's Notification rules, which listed them when the runtime kept its own list.
 */
const placeholdersOf = (distribution: ReadonlyArray<BuiltinPlugin>): ReadonlyArray<BuiltinPlugin> =>
  capabilityPlaceholders.map(placeholder => {
    const declared = distribution.find(entry => entry.id === placeholder.id)?.notificationKinds
    return declared === undefined ? placeholder : { ...placeholder, notificationKinds: declared }
  })

/**
 * The full profile: the runtime, the CLI's capability built-ins, and the scripted provider when `NOTRECODE_SCRIPTED_MODEL`
 * is set. Every command module calls this dynamically, so a command that lists no capability never evaluates one.
 */
export const withCliRuntime = Effect.fn('with cli runtime')(function* <A, E>(
  use: (services: CliServices) => Effect.Effect<A, E, CliEnvironment>,
  options: CliRuntimeOptions = {},
): Effect.fn.Return<A, import('./errors.ts').CliFailure | E, CliRequirements> {
  // The runtime a manifest rewrite left open booted without autoWorkspace (its threads.create provisions no workspace) and
  // leaves its runs to a live server, so neither a command that needs a workspace nor one that keeps its turn here reuses it.
  const left = options.drivesRuns === true && (yield* SharedRuntime)?.drivesRuns === false
  const shared = options.autoWorkspace === true || left ? undefined : yield* onSharedRuntime(use)
  if (shared !== undefined) return shared.value
  const project = yield* projectPath.pipe(Effect.mapError(cliErrors.renderError))
  // Imported here, not at the module top: a core-only command never evaluates the capability plugins.
  const { cliRuntimeLayer } = yield* Effect.promise(() => import('./profile.ts'))
  // A generated query passes its own boot set; a hand-written one derives it from its command-table row (read once).
  const requested = yield* Effect.cached(options.onlyBuiltins === undefined ? commandOnlyBuiltins : Effect.succeed(Option.none()))
  // A narrowed boot starts and wakes no run, so the plugin host a run pins is no reason to boot every built-in.
  const withPluginHost = options.capabilities !== undefined || options.onlyBuiltins !== undefined ? Effect.succeed(false) : Effect.map(requested, Option.isNone)
  const pluginLoad = options.pluginLoad ?? (yield* oneShotPluginLoad(project, { withPluginHost }))
  // Plugin files may extend any capability's operations (agent.run, models.invoke, ...): a command that loads them boots
  // every capability, so a plugin is never rejected because this command did not need its target.
  // The command's own list still applies on top: `sessions` and `ai-accounts` are opt-in even then. What a server starts
  // is each entry's own `startsOnServer`, read where the catalogue is (`cliBuiltins`), not a list of names here.
  const capabilityList = options.capabilities
  const serverStarts = pluginLoad !== 'off' && capabilityList !== undefined
  // Only a command that can call a model loads the script; the file itself is read from NOTRECODE_SCRIPTED_MODEL. The
  // models entry starts on every server (`startsOnServer`), so a boot with the server's entries can call one.
  const callsModels = capabilityList === undefined || serverStarts || capabilityList.includes('models')
  const scripted = callsModels ? yield* loadScriptedModel.pipe(Effect.mapError(error => cliErrors.failure(error.message, error.hint))) : undefined
  const only = yield* ProfileBuiltins
  const pinned: Pick<CliRuntimeOptions, 'builtins'> = only === undefined ? {} : { builtins: only }
  // A read that limits capabilities must not recover a run pinned to a full generation: recovery is a write.
  const scopedRead = options.readOnly === true && options.capabilities !== undefined
  // Only `notre serve` runs boot recovery on a home a live server holds: it takes that server's place. Any other process
  // would adopt the server's runs and die mid-turn: a one-shot command spent a redrive each time it was killed
  // (2026-12-15 11:47), and the `notre mcp serve` each Claude Code turn starts re-armed the server's warm-session wakes,
  // drove them beside the server's live turns and failed them when its turn ended (thread 77c9093f, 21:26).
  const takesOverServer = options.mode === 'server'
  const liveServerHoldsHome = Effect.flatMap(Effect.option(installationHome), home =>
    Option.isSome(home) ? served.heldLive(home.value) : Effect.succeed(false),
  )
  const recoversRuns = options.recoverRuns ?? (scopedRead ? false : takesOverServer ? true : !(yield* liveServerHoldsHome))
  const baseOptions = {
    project,
    recoverRuns: recoversRuns,
    scripted,
    ...pinned,
    ...(capabilityList === undefined ? {} : { capabilities: capabilityList }),
    ...(serverStarts ? { serverStarts: true } : {}),
    pluginLoad,
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    autoWorkspace: options.autoWorkspace ?? false,
    ...(options.server === undefined ? {} : { server: options.server }),
    hot: options.hot === true,
  }
  const layerOf = (narrowed: ReadonlyArray<string> | undefined): Effect.Effect<ProfileLayer, never, CliRequirements> =>
    cliRuntimeLayer(
      narrowed !== undefined
        ? { ...baseOptions, onlyBuiltins: narrowed, recoverRuns: false }
        : options.onlyBuiltins === undefined
          ? baseOptions
          : { ...baseOptions, onlyBuiltins: options.onlyBuiltins, recoverRuns: false },
    )
  const derived = pluginLoad === 'off' ? yield* requested : Option.none()
  const environment = yield* Effect.context<CliRequirements>()
  const lifetime = {
    submitOnly: options.submitOnly ?? false,
    besideServer: takesOverServer ? undefined : Effect.provideContext(liveServerHoldsHome, environment),
    handedOver: options.handedOver,
    takesRuns: takesOverServer ? true : options.drivesRuns === true ? undefined : false,
    hostHeld: options.hostHeld,
  }
  if (Option.isNone(derived)) return yield* boot(yield* layerOf(undefined), project, use, lifetime)
  return yield* bootNarrowed({ boot: derived.value, narrowed: layerOf(derived.value.only), full: layerOf(undefined), project, lifetime, use })
})
