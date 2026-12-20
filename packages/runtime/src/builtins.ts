import type { ConfigStore, FederationMount, LiveConfig, PluginControl, RuntimeConfig, TrustStore, WebAppMount } from '@notrecode/runtime-contracts/services'
import type { EventBus } from '@notrecode/events-bus'
import { BootTrace } from '@notrecode/kernel/boot-trace'
import type { AnyOperation } from '@notrecode/kernel/operation'
import type { Plugin } from '@notrecode/kernel/plugin'
import type { NotificationInstallation, ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import type { DecisionRing, UsageStore } from '@notrecode/observability'
import { Effect, type FileSystem, type Path, Record, Result, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { SqlClient } from 'effect/sql'
import { distributionProfile, invalidConfig, type NotrecodeConfig } from './config.ts'
import { type PluginManifest, requiredPlugins } from './manifest.ts'
import type { ServerConnections } from '@notrecode/server-clients'
import type { Secrets } from './secrets.ts'
import { TriggersRuntime } from './triggers-builtin.ts'
import { reviewsBuiltin } from './reviews-builtin.ts'
import { relayBuiltin } from './relay-builtin.ts'
import { backlogBuiltin } from './backlog-builtin.ts'
import { plansBuiltin } from './plans-builtin.ts'
import { cacheBuiltin } from './cache-builtin.ts'
import { artifactsBuiltin } from './artifacts-builtin.ts'
import { backupBuiltin } from './backup-builtin.ts'
import { doctorBuiltin } from './doctor-builtin.ts'
import { secretsBuiltin } from './secrets-builtin.ts'
import { membersBuiltin } from './members-builtin.ts'
import { RelayPortals } from '@notrecode/relay/config'
import { portalsBuiltin } from './portals-builtin.ts'
import { shareLinksBuiltin } from './share-links-builtin.ts'
import { teamBuiltin } from './team-builtin.ts'
import { chatBridgeBuiltin } from './chat-bridge-builtin.ts'
import { type BuiltinSwitches, isBuiltinEnabled } from './builtin-enabled.ts'
import type { SharingHold, SharingState } from './sharing.ts'
import { compositionsBuiltin } from './compositions-builtin.ts'
import { externalHooksBuiltin } from './external-hooks-builtin.ts'
import { uiHostBuiltin } from '@notrecode/runtime-contracts/ui-host-builtin'
import { webBuiltin } from './web-builtin.ts'
import { webAppBuiltin } from './web-app-builtin.ts'
import { webAuthBuiltin } from './web-auth-builtin.ts'
import { osNotificationsBuiltin } from './os-notifications-builtin.ts'
import { draftsBuiltin } from './drafts-builtin.ts'
import { dshCompatBuiltin } from './dsh-compat-builtin.ts'
import { DshPortsRuntime } from './dsh-ports-builtins.ts'
import { ObservabilityCatalog } from './observability-catalog.ts'
import { healthBuiltin, tracingBuiltin } from './observability-builtin.ts'
import { startersBuiltin } from './starters-builtin.ts'
import { leftoversBuiltin } from './leftovers-builtin.ts'

/** What every generation's plugin setups may use. A built-in needing another root service adds it here and to the profile. */
export type RuntimeServices =
  | SqlClient.SqlClient
  | FileSystem.FileSystem
  | Path.Path
  | UsageStore
  | DecisionRing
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
   * is solo (`sharing`), and a sign that it shares when a person switches one on (solo-and-team M1, multiplayer M34).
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
   * Top-level config fields that describe this machine rather than the person (a theme, paired servers, a device's
   * regions): a write that names no scope keeps them in the installation instead of the person's profile.
   */
  readonly machineSettings?: ReadonlyArray<string>
  /**
   * The runtime profiles that host this entry (`server`: the fleet coordinator binds a port only there). Absent: every
   * profile. Elsewhere the entry stays declared, so its settings validate, and never loads.
   */
  readonly profiles?: ReadonlyArray<BuiltinProfile>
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
}

/** A runtime profile, as `BuiltinPlugin.profiles` names it. */
export type BuiltinProfile = 'local' | 'server' | 'worker'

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
import { settingUnitKey } from './settings.ts'
import { carriedBuiltins, distributedBuiltinIds } from './distribution-entries.ts'
import { loadPlugin } from './plugin-loader.ts'

const NoConfig = Schema.Struct({})

const DecisionsConfig = Schema.Struct({
  /** Also record `Allow` verdicts next to denials. Off by default: every guarded call would write a row. */
  allowed: Schema.optionalKey(
    Schema.Struct({
      /** Percent of calls whose admissions are kept, decided per call. Default 100. */
      samplePercent: Schema.optionalKey(
        Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })).annotate({
          description: 'Percent of guarded calls whose admissions are kept, decided per call.',
          default: 100,
          [settingUnitKey]: '%',
        }),
      ),
    }),
  ).annotate({ description: 'Also record `Allow` verdicts next to denials. Off by default: every guarded call would write a row.' }),
})

/** The entries this package still declares itself; the distribution's plugin packages carry the rest (`distribution-entries.ts`). */
const declaredBuiltins: ReadonlyArray<BuiltinPlugin> = [
  builtin({
    id: 'usage',
    description: 'usage.record and usage.report over SQLite.',
    enabledByDefault: true,
    manifest: { tags: ['observability'], area: 'data' },
    config: NoConfig,
    // Imported lazily: a boot never evaluates the observability store's module.
    load: async () => {
      const { usagePlugin } = await loadPlugin('@notrecode/observability')
      const { entries } = await import('@notrecode/observability/usage-exposures')

      return [ObservabilityCatalog.withRows('usage', entries, usagePlugin)]
    },
  }),
  builtin({
    id: 'decisions',
    description: 'decisions.recent: the last guard refusals, and sampled admissions when `allowed` is set.',
    enabledByDefault: true,
    // Settings names it apart from the judge's section (Decisions, the decide plugin): this one is the guard log.
    manifest: { tags: ['observability', 'security'], name: 'Decision log', area: 'data', capabilities: { operations: ['decisions.recent'] } },
    config: DecisionsConfig,
    load: async config => {
      const { makeDecisionsPlugin } = await loadPlugin('@notrecode/observability')
      const { entries } = await import('@notrecode/observability/decisions-exposures')
      const plugin = makeDecisionsPlugin(config.allowed === undefined ? {} : { allowed: { sampleRate: (config.allowed.samplePercent ?? 100) / 100 } })

      return [ObservabilityCatalog.withRows('decisions', entries, plugin)]
    },
  }),
  // `plugin-manager` boots runtimes itself, so hosts append `@notrecode/plugin-manager/builtin` (like `@notrecode/config`).
  // One span per operation call costs about 5x a direct call (observability bench); off until someone wants traces.
  tracingBuiltin(),
  healthBuiltin(),
  ...TriggersRuntime.builtins(),
  // After runs, threads, triggers and decide: a plan is a durable run of one kind, started by plans.start.
  plansBuiltin(),
  reviewsBuiltin(),
  relayBuiltin(),
  // After threads, runs and reviews: the backlog observes messages.send and the review decisions.
  backlogBuiltin(),
  // Off by default: a shared result cache serves the fleet from this installation, so a server opts in.
  cacheBuiltin(),
  // After threads: it stores messages.send attachments in a prepare step.
  artifactsBuiltin(),
  // Off by default: publishing a thread through /share/<token> is an opt-in; the route itself is always mounted.
  shareLinksBuiltin(),
  // Off by default: it opens a listener and forwards a local server, so a portal exists only when someone asks for one.
  portalsBuiltin(),
  // Off by default: a roster makes this installation visible to teammates, and a commit trailer writes its owner key
  // into a git history that may be pushed. Its `team.commitTrailers` setting is switchable per installation, project and
  // thread, and shows in `notre config` / Settings exactly like any built-in's config field.
  teamBuiltin(),
  // Off by default: when on it holds a resident Discord Gateway connection under the installation's bot token.
  chatBridgeBuiltin(),
  backupBuiltin(),
  doctorBuiltin(),
  secretsBuiltin(),
  // On by default: the thread composer binds to a shared draft once two people watch a thread (invite-collab C7).
  draftsBuiltin(),
  // After threads and runs: admit guards and stream wrappers on their operations. On by default, inert until the first
  // organization exists; also what keeps a guest (`guest:<inviteId>:<n>`) to its one granted thread.
  membersBuiltin(),
  builtin(uiHostBuiltin),
  webBuiltin(),
  // Not the theme's `web`: the served UI is its own built-in, so an installation can serve the page (`web-app`) without
  // changing the UI's theme. How a browser signs in to it is `web-auth`, which a loopback server may switch off.
  webAppBuiltin(),
  webAuthBuiltin(),
  // Off by default: OS popups with one-click actions for the person at this machine, after the inbox that accepts them.
  osNotificationsBuiltin(),
  // Last: block uses and hooks attach to operations every other built-in defines.
  compositionsBuiltin(),
  externalHooksBuiltin(),
  // Off by default: DSH/Cordis plugins loaded unmodified, each as an isolated stdio plugin through plugins.install.
  dshCompatBuiltin(),
  // References (off by default): stays here until PluginControl is a runtime-contracts service.
  ...DshPortsRuntime.builtins(),
  // After every owner: leftovers.list fans out over the kinds processes, workspace, runs and artifacts contribute.
  startersBuiltin(),
  leftoversBuiltin(),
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
  const withRequirements = (ids: Iterable<string>) => {
    const closed = new Set(ids)
    const pending = [...closed]
    while (pending.length > 0) {
      const entry = byId.get(pending.pop() ?? '')
      if (entry === undefined) continue
      for (const required of requiredPlugins(entry.manifest ?? {})) {
        if (!byId.has(required.id) || closed.has(required.id)) continue
        // An explicit `enabled: false` wins over another entry's requirement: the user turned that built-in off, and a
        // dependency must not turn it back on behind their back (`withoutOrphans` then leaves the dependent out).
        if (options.config.plugins.builtin[required.id]?.enabled === false) continue
        closed.add(required.id)
        pending.push(required.id)
      }
    }
    return closed
  }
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
 * The enabled built-ins' plugins, in list order. Unknown ids and invalid plugin configs fail with a recovery hint; an id
 * only the user profile names is skipped, since one profile serves entry points that ship different built-ins.
 */
export const resolveBuiltins = Effect.fn('builtins resolve')(function* (options: {
  readonly builtins: ReadonlyArray<BuiltinPlugin>
  readonly config: NotrecodeConfig
  /**
   * Keep only these of the enabled entries, plus what they require: the CLI's one-shot query boot. An id the config
   * leaves off stays off; the catalog itself is unchanged, so config validation and the settings registry see every entry.
   */
  readonly only?: ReadonlyArray<string>
  /** The profile booting: an entry whose `profiles` leave it out stays declared and never loads. Absent: every entry. */
  readonly profile?: BuiltinProfile
}) {
  const known = new Set(options.builtins.map(entry => entry.id))
  const profile = options.profile
  const hosted = options.builtins.filter(entry => profile === undefined || entry.profiles === undefined || entry.profiles.includes(profile))
  const fromProfile = new Set(options.config.profile?.builtinIds ?? [])
  const unknown = Object.keys(options.config.plugins.builtin).filter(id => !known.has(id) && !fromProfile.has(id))
  if (unknown.length > 0)
    return yield* invalidConfig({
      file: null,
      problem: `plugins.builtin names unknown plugins: ${unknown.join(', ')}`,
      hint: `Use one of ${[...known].join(', ')}; hot plugins go in a plugin directory instead.`,
    })
  const { withRequirements, withoutOrphans } = builtinClosure({ hosted, config: options.config })
  const enabledIds = enabledBuiltinIds({ builtins: hosted, config: options.config })
  const only = options.only
  const kept = only === undefined ? enabledIds : withoutOrphans(withRequirements([...enabledIds].filter(id => only.includes(id))))
  const enabled = hosted.filter(entry => kept.has(entry.id))
  const attempted = yield* Effect.forEach(enabled, entry =>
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
