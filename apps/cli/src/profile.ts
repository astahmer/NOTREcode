import type { Plugin } from '@notrecode/kernel/plugin'
import { capabilities, type Capability, entriesOf } from './capabilities.ts'
import { installationReads } from './installation-reads.ts'
import { ProfileStorageDrivers } from './profile-storage-drivers.ts'
import { offlineModelFlag, type ScriptedModel } from '@notrecode/runtime/scripted'
import type { StorageDriver } from '@notrecode/storage'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import {
  distributionBuiltins,
  forSurface,
  local,
  server,
  ServerStarts,
  SurfaceConfig,
  type BuiltinPlugin,
  type RestartAsk,
  type RuntimeServices,
  type ServerHandoff,
  type SurfaceOverlay,
} from '@notrecode/runtime'
import { Array, Effect, type FileSystem, type Path, Record, Schema, type Types } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { ServeRestarted, ServeRestartFailed } from '@notrecode/runtime-contracts/serve-restart'

/** Optional capabilities: the ids live in `./capabilities.ts`, so a command that reads them never loads this profile. */
export { capabilities, type Capability } from './capabilities.ts'

/** The platform services the entry point provides once (`NodeServices.layer`). */
export type PlatformServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

export interface CliBuiltinsOptions {
  readonly enabled: ReadonlySet<Capability>
  /**
   * Also turn on what every server surface turns on: the entries that declare `startsOnServer` and the `config` entry,
   * whatever `enabled` lists. A command that loads plugin files boots them, so a plugin is never rejected because this
   * command did not need its target.
   */
  readonly serverStarts?: boolean
  /** The `NOTRECODE_SCRIPTED_MODEL` script: the models entry replays it, and a turn that names no model starts on it. */
  readonly scripted: ScriptedModel | undefined
  /** Turn on auto-workspace provisioning for the threads this profile creates. */
  readonly autoWorkspace: boolean
  /** Load the test-only offline demo model (`NOTRECODE_OFFLINE_MODEL=1`). */
  readonly offlineModel?: boolean
  /** Keep only these built-in entry ids (`ProfileBuiltins`); omitted means every entry. The `config` entry is always added. */
  readonly builtins?: ReadonlyArray<string>
}

/** What a person gets by default, whatever one command turns on: `notre serve` and the full profile switch every capability on. */
const fullSwitches: Readonly<Record<string, boolean>> = Object.fromEntries(capabilities.flatMap(entriesOf).map(id => [id, true]))

type EntryConfigs = Types.Mutable<NonNullable<SurfaceOverlay['config']>>

/**
 * What this boot hands the entries over the person's own config: the test-only models, a scripted turn that names no
 * model starting on the script's (`scripted/default` unless the file names one, or the turn fails with AgentModelMissing
 * before any provider is reached), and `--workspace`, which forces auto-workspace for this command.
 */
const entryConfigs = (options: CliBuiltinsOptions): EntryConfigs => {
  const models: Types.Mutable<Record<string, Schema.Json>> = {}
  const configs: EntryConfigs = {}
  if (options.scripted !== undefined) {
    models['scripted'] = { turns: Schema.decodeUnknownSync(Schema.Json)(options.scripted.turns) }
    configs['agent-loop'] = SurfaceConfig.defaults({ modelRoute: { model: options.scripted.model ?? 'scripted/default', account: null, effort: null } })
  }
  if (options.offlineModel === true) models['offline'] = true
  if (!Record.isEmptyRecord(models)) configs['models'] = SurfaceConfig.forced(models)
  if (options.autoWorkspace) configs['workspace'] = SurfaceConfig.forced({ autoWorkspace: true })
  return configs
}

/**
 * The runtime's built-ins as the CLI boots them. Every entry stays in the list even when the command does not turn it
 * on, so a config that enables one is honoured (and unknown built-in ids still fail); the command's capabilities decide
 * what is on by default, which is what keeps `notre ops` from loading model providers, the tools and the agent loop.
 */
export const cliBuiltins =
  (options: CliBuiltinsOptions) =>
  (distribution: ReadonlyArray<BuiltinPlugin>): ReadonlyArray<BuiltinPlugin> => {
    const listed = [...distribution, pluginManagerBuiltin]
    const enabled = Object.fromEntries([
      ...capabilities.flatMap(capability => entriesOf(capability).map(id => [id, options.enabled.has(capability)] as const)),
      ...(options.serverStarts === true ? ServerStarts.ids(listed, { project: true }).map(id => [id, true] as const) : []),
    ])
    const entries = forSurface(listed, { enabled, config: entryConfigs(options) })
    // `config` comes last: its settings registry covers every entry before it, so a pinned set narrows the registry too.
    const only = options.builtins
    return withConfigBuiltin(only === undefined ? entries : entries.filter(entry => only.includes(entry.id)), {
      enabledByDefault: options.enabled.has('config') || options.serverStarts === true,
      defaults: fullSwitches,
    })
  }

/** The CLI's built-in list over this build's distribution: the entries `notre config` reads its settings from. */
export const cliCatalog = (options: CliBuiltinsOptions) => Effect.map(distributionBuiltins(), cliBuiltins(options))

export interface CliRuntimeOptions {
  readonly project: string
  /** Capabilities the command turns on by default. Omitted: all of them. */
  readonly capabilities?: ReadonlyArray<Capability>
  /** Also turn on what every server surface turns on (`CliBuiltinsOptions.serverStarts`). */
  readonly serverStarts?: boolean
  /** Keep only these built-in entry ids; omitted means every entry (`ProfileBuiltins` feeds it). */
  readonly builtins?: ReadonlyArray<string>
  /** Boot only these of the enabled entries and what they require; the list keeps every entry for config and settings. */
  readonly onlyBuiltins?: ReadonlyArray<string>
  readonly recoverRuns?: boolean
  /** Extra plugins the runtime loads for every command (the ops registry, tests). */
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  /** Hot plugin loading. One-shot commands pass `off` so the plugin host is never imported; `config` keeps `plugins.load`. */
  readonly pluginLoad?: 'watch' | 'once' | 'off' | 'config'
  /** The `NOTRECODE_SCRIPTED_MODEL` script; turns on the scripted provider, and its turns start on the file's model. */
  readonly scripted: ScriptedModel | undefined
  /** `chat new --workspace`: new threads get their JJ workspace in `threads.create`. */
  readonly autoWorkspace?: boolean
  readonly mode?: 'local' | 'server'
  /** `notre serve --hot`: a built-in plugin's source saved in this checkout reloads in this process. */
  readonly hot?: boolean
  /** `server.host` / `server.port` override for the transport the server profile binds, and a takeover's handoff. */
  readonly server?: {
    readonly host?: string
    readonly port?: number | undefined
    readonly handoff?: ServerHandoff | undefined
    /** `serve.restart` in this process: the `notre serve` command starts its successor (`apps/cli/src/serve-handoff.ts`). */
    readonly restart?: ((ask: RestartAsk) => Effect.Effect<ServeRestarted, ServeRestartFailed>) | undefined
  }
  /** Storage drivers this boot adds beside `sqlite` (`ProfileStorageDrivers`): a counting driver in a budget test. */
  readonly storageDrivers?: ReadonlyArray<StorageDriver>
}

/**
 * The composition root of every command: the local (or server) runtime profile with the CLI's built-in list. It is an
 * effect because it reads the storage drivers and the offline switch from the caller's services.
 */
export const cliRuntimeLayer = Effect.fn('cli runtime layer')(function* (options: CliRuntimeOptions) {
  const onlyStorage = yield* ProfileStorageDrivers
  const storageDrivers: Pick<CliRuntimeOptions, 'storageDrivers'> = Array.isReadonlyArrayEmpty(onlyStorage) ? {} : { storageDrivers: onlyStorage }
  const enabled = new Set<Capability>(options.capabilities ?? capabilities)
  const pinned: Pick<CliBuiltinsOptions, 'builtins'> = options.builtins === undefined ? {} : { builtins: options.builtins }
  const narrowed: Pick<CliRuntimeOptions, 'onlyBuiltins'> = options.onlyBuiltins === undefined ? {} : { onlyBuiltins: options.onlyBuiltins }
  const builtins = cliBuiltins({
    enabled,
    scripted: options.scripted,
    offlineModel: yield* offlineModelFlag,
    autoWorkspace: options.autoWorkspace ?? false,
    ...(options.serverStarts === true ? { serverStarts: true } : {}),
    ...pinned,
  })

  const profileOptions = {
    project: options.project,
    builtins,
    ...narrowed,
    recoverRuns: options.recoverRuns ?? true,
    ...(options.pluginLoad === 'config' ? {} : { pluginLoad: options.pluginLoad ?? 'off' }),
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    ...(options.server === undefined ? {} : { server: options.server }),
    hot: options.hot === true,
    installationReads: yield* installationReads,
    ...storageDrivers,
  }

  return options.mode === 'server' ? server(profileOptions) : local(profileOptions)
})

/**
 * The services every profile layer provides: the kernel, the runtime and what a command handler may use. Read off
 * `cliRuntimeLayer`'s own answer so the CLI names no plugin for the services a plugin also provides (`UsageStore` and
 * `DecisionRing` are `@notrecode/usage`'s).
 */
export type ProfileLayer = Effect.Success<ReturnType<typeof cliRuntimeLayer>>
