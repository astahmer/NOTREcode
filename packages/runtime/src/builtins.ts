import type { ConfigStore, FederationMount, LiveConfig, PluginControl, RuntimeConfig, TrustStore, WebAppMount } from '@notrecode/runtime-contracts/services'
import type { EventBus } from '@notrecode/events-bus'
import { BootTrace } from '@notrecode/kernel/boot-trace'
import type { AnyOperation } from '@notrecode/kernel/operation'
import type { Plugin } from '@notrecode/kernel/plugin'
import type { MentionObserver, NotificationInstallation, ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import type { ContributionOffer, Contributions } from '@notrecode/runtime-contracts/contributions'
import { Effect, type FileSystem, type Layer, type Path, Record, Result, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { SqlClient } from 'effect/sql'
import { distributionProfile, invalidConfig, type NotrecodeConfig } from './config.ts'
import { type BuiltinSource, LeftoverBuiltins } from './builtin-leftovers.ts'
import { type PluginManifest, requiredPlugins } from './manifest.ts'
import type { ServerConnections } from '@notrecode/runtime-contracts/server-connections'
import type { Secrets } from './secrets.ts'
import type { RelayPortals } from '@notrecode/runtime-contracts/relay-portals'
import { type BuiltinSwitches, isBuiltinEnabled } from './builtin-enabled.ts'
import { closeOverRequirements } from './builtin-closure.ts'
import type { SharingHold, SharingState } from './sharing.ts'
import { uiHostBuiltin } from '@notrecode/runtime-contracts/ui-host-builtin'

/** What every generation's plugin setups may use. A built-in needing another root service adds it here and to the profile. */
export type RuntimeServices =
  | SqlClient.SqlClient
  | FileSystem.FileSystem
  | Path.Path
  | Secrets
  | RuntimeConfig
  | FederationMount
  | TrustStore
  | ChildProcessSpawner.ChildProcessSpawner
  | PluginControl
  | ConfigStore
  | LiveConfig
  | ServerConnections
  | WebAppMount
  | RelayPortals
  | EventBus
  | NotificationInstallation
  | Contributions

/** What a built-in says about itself beyond its id, description and config: requirements, capabilities, onboarding. */
export type BuiltinManifest = Omit<PluginManifest, 'id' | 'entry' | 'config'>

/** A built-in plugin as data: its config Schema is decoded once at boot, from `plugins.builtin.<id>.config`. */
export interface BuiltinPlugin {
  readonly id: string
  readonly description: string
  readonly enabledByDefault: boolean
  /** When `enabled` is unset, the entry also loads if its config asks for it (budgets: once a budget is defined). */
  readonly enabledWhen?: (config: Schema.Json) => boolean
  /**
   * A feature for a second person (members, invitations, comments, shared drafts): off by default while the installation
   * is solo (`sharing`, solo-and-team M1, multiplayer M34). Switching one on turns that entry on and nothing else: only
   * Share turns sharing on (PR #82 review 2, point 1).
   */
  readonly people?: true
  readonly resolve: (config: Schema.Json) => Effect.Effect<ReadonlyArray<Plugin<RuntimeServices>>, Schema.SchemaError | BuiltinNotInstalled>
  /** The config Schema `resolve` decodes, as data: the settings registry (`@notrecode/config`) reads its fields, defaults and descriptions. */
  readonly configSchema?: Schema.Codec<unknown, unknown>
  /** Requirements, capabilities and onboarding steps, read by the plugin manager (`plugins.info`, `onboarding.status`). */
  readonly manifest?: BuiltinManifest
  /**
   * Top-level config fields a thread may override (`config.set --thread`): the plugin reads them per call through
   * `config.resolve { key: '<id>.<field>', threadId }`. Every other field applies to the whole installation or project.
   */
  readonly threadSettings?: ReadonlyArray<string>
  /**
   * The `threadSettings` only a thread may set: its own choice, never a default an installation or a project hands to
   * every thread (the thread's agent).
   */
  readonly threadOnlySettings?: ReadonlyArray<string>
  /**
   * Top-level config fields the plugin reads in each call through `config.resolve` and never at setup: a change to only
   * these builds no new generation, so no open stream restarts. The loaded config does not hold them, so a plugin cannot
   * keep an old value. A field that is not listed rebuilds the plugins. Each one needs a case in
   * `packages/runtime/test/live-settings.test.ts` that shows the new value counting at the next call.
   */
  readonly liveSettings?: ReadonlyArray<string>
  /**
   * Top-level config fields that describe this machine rather than the person (a theme, paired servers, a device's
   * regions): a write that names no scope keeps them in the installation instead of the person's profile.
   */
  readonly machineSettings?: ReadonlyArray<string>
  /**
   * Top-level config fields the page's views read: `config.values` answers them, value only, for every plugin that
   * declares them, so a page asks once for what it draws instead of one `config.get` per view and field. A name that is
   * not a field of this plugin, or a setting that is secret, fails a test.
   */
  readonly pageSettings?: ReadonlyArray<string>
  /**
   * What only a person changes, because it decides what a person is asked: `enabled` for the entry's switch, else a
   * top-level config field. An entry whose plugin asks before a call names its switch (`person-settings.ts`).
   */
  readonly personSettings?: ReadonlyArray<string>
  /** For a field of `personSettings` an agent can ask a person to change: the sentence that tells it how. */
  readonly personAsks?: Readonly<Record<string, string>>
  /**
   * Top-level config fields anyone may set, but only a person may loosen, each with what counts as looser between two
   * values of one configuration document (`undefined`: the field is not set there).
   */
  readonly personLoosens?: Readonly<Record<string, Loosens>>
  /** Settings of other entries this one relies on, while its own config says so (`AsksWhile`). */
  readonly asksWhile?: AsksWhile
  /**
   * The runtime profiles that host this entry (`server`: the fleet coordinator binds a port only there). Absent: every
   * profile. Elsewhere the entry stays declared, so its settings validate, and never loads.
   */
  readonly profiles?: ReadonlyArray<BuiltinProfile>
  /**
   * A server surface (`notre serve`, the CLI's full profile, the dev web app) turns this entry on, though the distribution
   * ships it off so a bare runtime (a plugin's own tests, a core CLI command) boots without it: `always`, or `with-project`
   * for an entry that reads the project's tree, which a surface serving no project leaves off. Absent: the entry's own
   * default on every surface. `ServerStarts` reads it, so no list of names says what a server starts.
   */
  readonly startsOnServer?: BuiltinServerStart
  /**
   * Long-lived streams the server profile keeps running while it serves and hands over on `notre serve --restart`
   * (`relay.serve`, `triggers.run`). `when` reads the entry's own config; `hint` is the recovery a stopped stream logs.
   */
  readonly serves?: ReadonlyArray<BuiltinServe>
  /**
   * Operation ids the server profile serves to clients while this entry is enabled, on top of `server.expose`: what
   * enrolling workers and `notre fleet …` clients call. Each resolves only while the entry's plugin is loaded.
   */
  readonly exposes?: ReadonlyArray<string>
  /**
   * The notification kinds the entry's plugin produces, each with the one owner the center accepts it from. Read whether
   * or not the entry is enabled, so the package declares them and the runtime names no plugin package.
   */
  readonly notificationKinds?: () => Promise<ReadonlyArray<ProducedNotificationKind>>
  /**
   * The observer that hands the inbox the texts the entry's plugin writes, whose `@name` mentions reach a person. Read
   * only while the entry is enabled, so a boot that leaves it off never evaluates its module.
   */
  readonly mentionWriter?: () => Promise<MentionObserver>
  /**
   * What the entry's package hands another package's contribution point (`Contributions`): read whether or not the entry
   * is enabled, before any setup, so the owner of the point imports no package that offers to it.
   */
  readonly offers?: () => Promise<ReadonlyArray<ContributionOffer>>
  /**
   * What a new value of the entry's config must also pass when `config.*` writes it, beyond its Schema: checked only for
   * a field the write changes, never at boot, so a value an older binary accepted keeps the installation booting and the
   * entry itself says what is wrong (multiplayer M67, D161: the chat bridge's plain-http relay address).
   */
  readonly writeProblems?: (config: Schema.Json) => ReadonlyArray<BuiltinWriteProblem>
  /**
   * Root service layers the entry provides while the runtime composes its services (decisions' SQL ring, usage's SQL
   * store): loaded through the entry's own package, so the runtime names no plugin dependency.
   */
  readonly provides?: () => Promise<Layer.Layer<never, unknown, never>>
}

/** Whether changing a config field from `before` to `after` asks a person less, or confines a command less. */
export type Loosens = (before: Schema.Json | undefined, after: Schema.Json | undefined) => boolean

/**
 * What an entry relies on beyond its own settings: while `when` holds for its running config, a change of one of `settings`
 * asks a person whatever the approval mode, and is refused where nobody was asked. `because` ends the sentence they read.
 */
export interface AsksWhile {
  readonly when: (config: Schema.Json) => boolean
  /** `<entry>.enabled` or `<entry>.<field>`, or a path of the configuration itself (`plugins.installed`). */
  readonly settings: ReadonlyArray<string>
  readonly because: string
}

/** One field a config write may not set as written: its top-level config field, why, and what to do instead. */
export interface BuiltinWriteProblem {
  readonly field: string
  readonly message: string
  readonly hint: string
}

/** A runtime profile, as `BuiltinPlugin.profiles` names it. */
export type BuiltinProfile = 'local' | 'server' | 'worker'

/** How a server surface turns an entry on (`BuiltinPlugin.startsOnServer`). */
export type BuiltinServerStart = 'always' | 'with-project'

/** One stream `notre serve` keeps running for an enabled entry. */
export interface BuiltinServe {
  readonly operation: string
  readonly hint: string
  readonly when?: (config: Schema.Json) => boolean
}

declare module '@notrecode/runtime-contracts/services' {
  interface PluginControlShape {
    /** Every built-in this runtime can load, enabled or not. */
    readonly catalog: ReadonlyArray<BuiltinPlugin>
    /** The configuration the current generation runs with; `read` is what the files say now. */
    readonly running: Effect.Effect<NotrecodeConfig>
    /**
     * The operations of the kernel's current generation, `[]` before the first one is live: what a built-in whose setup
     * runs before the kernel service exists reads the declared exposure audiences from.
     */
    readonly operations: Effect.Effect<ReadonlyArray<AnyOperation>>
    /** Whether the running generation shares, and why (`sharing.ts`): what the first Share reads before it writes. */
    readonly sharing: Effect.Effect<SharingState>
    /**
     * What switching back to solo would strand (`sharing.ts` `sharingHolds`): people rows and other people's tokens, read
     * from the files and the database as they are now, not as the running generation saw them.
     */
    readonly sharingHolds: Effect.Effect<ReadonlyArray<SharingHold>>
  }
}

export { builtin } from './builtin.ts'
import { builtin, type BuiltinNotInstalled } from './builtin.ts'
import { carriedBuiltins, distributedBuiltinIds } from './distribution-entries.ts'

/** The entries this package still declares itself; the distribution's plugin packages carry the rest (`distribution-entries.ts`). */
const declaredBuiltins: ReadonlyArray<BuiltinPlugin> = [
  builtin(uiHostBuiltin),
  // Last: block uses and hooks attach to operations every other built-in defines.
]

/**
 * The registry a distribution's default profile names: every entry it lists, each after the entries it requires
 * (`requires.plugins`) or boots after (`after`), otherwise in the profile's order. An id no entry declares is skipped, like an entry the profile
 * leaves out: a build that ships fewer packages boots the set it has instead of refusing to start over a plugin it does
 * not contain, and `plugins.list` names what is missing.
 */
export const fromDistribution = (options: {
  readonly declared: ReadonlyArray<BuiltinPlugin>
  /** The built-in ids the profile names, in its order. */
  readonly ids: ReadonlyArray<string>
  /**
   * The `enabled` the profile ships per id. It becomes the entry's default rather than a config switch: a shipped off is
   * not a person's choice, so another entry's `requires.plugins` still turns it on.
   */
  readonly shipped?: Readonly<Record<string, boolean>>
}): ReadonlyArray<BuiltinPlugin> => {
  const byId = new Map(options.declared.map(entry => [entry.id, entry]))
  const listed = options.ids.flatMap(id => {
    const entry = byId.get(id)
    const shipped = options.shipped?.[id]
    if (entry === undefined) return []
    return [shipped === undefined ? entry : { ...entry, enabledByDefault: shipped }]
  })
  return inRequiresOrder(listed)
}

/** Each entry after the entries it requires or names in `after`; independent ones keep the order they came in. */
const inRequiresOrder = (entries: ReadonlyArray<BuiltinPlugin>): ReadonlyArray<BuiltinPlugin> => {
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const placed = new Set<string>()
  const visiting = new Set<string>()
  const ordered: Array<BuiltinPlugin> = []
  const visit = (entry: BuiltinPlugin): void => {
    if (placed.has(entry.id) || visiting.has(entry.id)) return
    visiting.add(entry.id)
    for (const id of [...requiredPlugins(entry.manifest ?? {}).map(required => required.id), ...(entry.manifest?.after ?? [])]) {
      const dependency = byId.get(id)
      if (dependency !== undefined) visit(dependency)
    }
    visiting.delete(entry.id)
    placed.add(entry.id)
    ordered.push(entry)
  }
  entries.forEach(visit)
  return ordered
}

/**
 * The built-in entries this build ships: the runtime's own and those its plugin packages carry, in the order the
 * distribution's default profile and their requirements give. `home` caches the plugin index between boots.
 */
export const distributionBuiltins = Effect.fn('distribution builtins')(function* (options: { readonly home?: string } = {}) {
  const carried = yield* carriedBuiltins({ ...options, ids: distributedBuiltinIds })

  return fromDistribution({
    declared: [...declaredBuiltins, ...carried],
    ids: distributedBuiltinIds,
    shipped: Record.filterMap(distributionProfile.document.config?.plugins?.builtin ?? {}, settings =>
      settings.enabled === undefined ? Result.failVoid : Result.succeed(settings.enabled),
    ),
  })
})

/**
 * How requirements close a set of built-in ids over the entries a profile hosts: what turning some on brings along, and
 * what must stay out because a requirement is off. Shared by the boot and by the CLI's pre-boot guard, which asks whether
 * a people built-in loads on a solo home without composing anything.
 */
const builtinClosure = (options: { readonly hosted: ReadonlyArray<BuiltinPlugin>; readonly config: { readonly plugins: BuiltinSwitches } }) => {
  const hosted = options.hosted
  // `requires.plugins` is a dependency, not a note: enabling an entry enables the built-ins it needs, transitively,
  // so a runtime that contributes to `agent.run` never loads without the loop that defines it (the generation would be
  // rejected for everyone who boots this set). A required id this entry point does not ship stays a reported gap
  // (`plugins.list` missing), never a silent half-load.
  const byId = new Map(hosted.map(entry => [entry.id, entry]))
  // The closure itself lives in `builtin-closure.ts`, shared with the plugin manager's `configured` (one concern, one system).
  const withRequirements = (ids: Iterable<string>) => closeOverRequirements(hosted, ids, options.config.plugins)
  // An entry whose required built-in stays off is left out too, transitively: loaded, it would contribute to operations
  // nobody defines and the whole generation would be rejected, every surface and `notre plugins enable` with it (golden
  // rule 1). `plugins.list` reports such an entry as enabled but not serving.
  const withoutOrphans = (ids: Set<string>) => {
    const kept = new Set(ids)
    let dropped = true
    while (dropped) {
      dropped = false
      for (const id of kept) {
        const missing = requiredPlugins(byId.get(id)?.manifest ?? {}).some(required => byId.has(required.id) && !kept.has(required.id))
        if (!missing) continue
        kept.delete(id)
        dropped = true
      }
    }
    return kept
  }
  return { withRequirements, withoutOrphans }
}

/**
 * The ids of the built-ins a boot composes from these entries under this config: each entry's own switch or default
 * (`isBuiltinEnabled`, which reads `sharing` for the people entries), closed over `requires.plugins`. Pure: nothing
 * resolves, so the CLI's pre-boot guard can ask whether a command's plugin loads before anything boots.
 */
export const enabledBuiltinIds = (options: {
  readonly builtins: ReadonlyArray<BuiltinPlugin>
  readonly config: { readonly plugins: BuiltinSwitches; readonly sharing?: boolean }
}): ReadonlySet<string> => {
  const { withRequirements, withoutOrphans } = builtinClosure({ hosted: options.builtins, config: options.config })
  return withoutOrphans(withRequirements(options.builtins.filter(entry => isBuiltinEnabled(entry, options.config)).map(entry => entry.id)))
}

/**
 * The enabled built-ins' plugins, in list order. An id this build does not ship is skipped and logged once per start
 * (`unknownBuiltins`): a setting left for a removed plugin does not stop the start. An invalid plugin config still fails.
 */
export const resolveBuiltins = Effect.fn('builtins resolve')(function* (options: {
  readonly builtins: ReadonlyArray<BuiltinPlugin>
  readonly config: NotrecodeConfig
  /** Where each document names its built-in ids, for the warning about the ones this build does not ship. */
  readonly sources: ReadonlyArray<BuiltinSource>
  /**
   * Keep only these of the enabled entries, plus what they require: the CLI's one-shot query boot. An id the config
   * leaves off stays off; the catalog itself is unchanged, so config validation and the settings registry see every entry.
   */
  readonly only?: ReadonlyArray<string>
  /** The profile booting: an entry whose `profiles` leave it out stays declared and never loads. Absent: every entry. */
  readonly profile?: BuiltinProfile
}) {
  const profile = options.profile
  const hosted = options.builtins.filter(entry => profile === undefined || entry.profiles === undefined || entry.profiles.includes(profile))
  for (const entry of LeftoverBuiltins.unknownBuiltins({ builtins: options.builtins, sources: options.sources }))
    yield* Effect.logWarning(LeftoverBuiltins.unknownBuiltinMessage(entry))
  const { withRequirements, withoutOrphans } = builtinClosure({ hosted, config: options.config })
  const enabledIds = enabledBuiltinIds({ builtins: hosted, config: options.config })
  const only = options.only
  const kept = only === undefined ? enabledIds : withoutOrphans(withRequirements([...enabledIds].filter(id => only.includes(id))))
  const enabled = hosted.filter(entry => kept.has(entry.id))
  // Side by side: a load only imports its own package, and the list keeps its order.
  const attempted = yield* Effect.forEach(
    enabled,
    entry =>
      BootTrace.phase('plugin resolve', entry.resolve(options.config.plugins.builtin[entry.id]?.config ?? {}), entry.id).pipe(
        Effect.map(plugins => ({ id: entry.id, plugins, installed: true })),
        // A build that does not ship the entry's package boots without it (golden rule 1); `plugins.list` shows it as
        // not installed.
        Effect.catchTag('BuiltinNotInstalled', () => Effect.succeed({ id: entry.id, plugins: [], installed: false })),
        Effect.mapError(error =>
          invalidConfig({
            file: null,
            problem: `plugins.builtin.${entry.id}.config is invalid: ${error.message}`,
            hint: `Fix it with \`notre plugins configure ${entry.id}\`, or turn the entry off with \`notre plugins disable ${entry.id}\`.`,
          }),
        ),
      ),
    { concurrency: 'unbounded' },
  )

  // An entry that requires one left out is left out too, transitively, like a requirement switched off.
  const serving = withoutOrphans(new Set(attempted.filter(entry => entry.installed).map(entry => entry.id)))
  const resolved = attempted.filter(entry => serving.has(entry.id))
  return {
    ids: resolved.map(entry => entry.id),
    plugins: resolved.flatMap(entry => entry.plugins),
    /** Built-in id → the plugin ids it loaded (one entry may load several plugins). */
    members: Object.fromEntries(resolved.map(entry => [entry.id, entry.plugins.map(plugin => plugin.id)])),
    notInstalled: attempted.filter(entry => !entry.installed).map(entry => entry.id),
    definitions: () =>
      Object.fromEntries(resolved.map(entry => [entry.id, entry.plugins.flatMap(plugin => (plugin.operations ?? []).map(operation => operation.id))])),
  }
})
