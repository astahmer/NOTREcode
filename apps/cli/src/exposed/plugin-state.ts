import { ContentHash } from '@notrecode/kernel/hash'
import { kebab } from '@notrecode/runtime-contracts/kebab'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { commandEntryIds } from '../capabilities.ts'
import { projectPath } from '../project.ts'

/**
 * What this installation says about its plugins, read from the config files, the lock and this build's declarations: no
 * boot, and no manifest machinery. The pre-boot guards run this for a typed command line (`./manifest.ts` composes them
 * into `notre ops exposed` and the refusals), so it is a module of its own rather than part of the manifest a boot writes:
 * a command that only asks "is this plugin off?" must not compile the code that builds the command table.
 */

/**
 * One file per project: the same installation exposes different operations where a project adds plugins. The home is
 * resolved like `runtimePaths` does (and like the LKG store), without importing the runtime: `--help` must stay cheap.
 */
export const locate = Effect.gen(function* () {
  const path = yield* Path.Path
  const explicit = yield* Config.option(Config.String('NOTRECODE_HOME'))
  const userHome = yield* Config.option(Config.String('HOME'))
  const home = Option.isSome(explicit)
    ? path.resolve(explicit.value)
    : path.join(
        Option.getOrElse(userHome, () => '.'),
        '.notrecode',
      )
  const project = yield* projectPath

  return {
    home,
    project,
    // A short stable file name per project path.
    file: path.join(home, 'cache', 'cli-commands', `${ContentHash.short(project)}.json`),
  }
})

/**
 * What this installation says about one plugin id: installed and off, installed and on, a built-in of this build that is
 * off, or nothing. A people built-in a solo home leaves out is a built-in that is off like any other (PR #82 review 2,
 * point 1): its own switch turns it on alone, and `PluginStatus.reason` says why it is off and how sharing turns it on.
 */
export type PluginState = 'absent' | 'enabled' | 'disabled' | 'builtin-off'

/** The states a refusal names: the plugin is off, and the hint says how to bring it back. */
export type OffState = 'disabled' | 'builtin-off'

/**
 * Why a built-in is off beyond its own switch, and the command that changes that: a people built-in waits for sharing on
 * a solo home (multiplayer M34), which `notre sharing start` turns on for every people built-in at once; a built-in that
 * is on needs a plugin the person switched off by hand, which the boot leaves out with it (`enabledBuiltinIds`), and only
 * that plugin's own switch brings both back.
 */
export type OffReason =
  | {
      readonly kind: 'solo'
      /** The words a refusal says after "off while" (`only you use this installation`). */
      readonly why: string
      readonly command: string
    }
  | {
      readonly kind: 'requires'
      /** The plugin switched off by hand that this one requires, directly or through another requirement. */
      readonly plugin: string
      /** The words a refusal says after "off because" (`the threads plugin it requires is disabled`). */
      readonly why: string
      readonly command: string
    }

/** A people built-in a solo home leaves out. */
const soloReason: OffReason = { kind: 'solo', why: 'only you use this installation', command: 'notre sharing start' }

/** A built-in left out because `plugin`, which it requires, is switched off by hand. */
const requiresReason = (plugin: string): OffReason => ({
  kind: 'requires',
  plugin,
  why: `the ${plugin} plugin it requires is disabled`,
  command: `notre plugins enable ${plugin}`,
})

/** A plugin's state, with the reason a built-in is off when it is more than its switch. */
export interface PluginStatus {
  readonly state: PluginState
  readonly reason?: OffReason
}

/** Whether a state is one the guard refuses a command for. */
const isOffState = (state: PluginState): state is OffState => state === 'disabled' || state === 'builtin-off'

/** One plugin's config entry: its switch, and, for a built-in, the config its `enabledWhen` reads. */
const PluginEntry = Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean), config: Schema.optionalKey(Schema.Json) })

/**
 * `plugins.installed.<id>`, `plugins.builtin.<id>` and `plugins.lock.json`'s `plugins.<id>`: what an install records,
 * without a boot. Beside them, the other switch that changes which plugins a boot composes: a user profile the config
 * selects.
 */
const InstalledConfig = Schema.Struct({
  /** The installation's sharing setting (multiplayer M34), which Share writes: `true` loads the people built-ins. */
  sharing: Schema.optionalKey(Schema.Boolean),
  plugins: Schema.optionalKey(
    Schema.Struct({
      installed: Schema.optionalKey(Schema.Record(Schema.String, PluginEntry)),
      builtin: Schema.optionalKey(Schema.Record(Schema.String, PluginEntry)),
    }),
  ),
  profile: Schema.optionalKey(
    Schema.Struct({ default: Schema.optionalKey(Schema.String), projects: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
  ),
})
const PluginLock = Schema.Struct({ plugins: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) })

const readJson = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(file)
  }).pipe(Effect.option)

/**
 * The config layers that can install or switch a plugin, project last: a project entry overrides the installation's, and
 * the profile this invocation asks for (`NOTRECODE_PROFILE`) layers over both, its project copy last, as the runtime does.
 */
const installedConfigs = Effect.fn('installed configs')(function* (where: { readonly home: string; readonly project: string }) {
  const path = yield* Path.Path
  const profile = Option.getOrElse(yield* Config.option(Config.String('NOTRECODE_PROFILE')).pipe(Effect.orElseSucceed(() => Option.none())), () => '')
  const layers = [
    path.join(where.home, 'config.json'),
    path.join(where.project, '.notrecode', 'config.json'),
    ...(profile === '' ? [] : [path.join(where.home, 'profiles', `${profile}.json`), path.join(where.project, '.notrecode', 'profiles', `${profile}.json`)]),
  ]
  return yield* Effect.forEach(layers, file =>
    readJson(file).pipe(
      Effect.map(text =>
        Option.isSome(text) ? Schema.decodeUnknownOption(Schema.fromJsonString(InstalledConfig))(text.value) : Option.none<typeof InstalledConfig.Type>(),
      ),
    ),
  )
})

/**
 * One built-in entry of this build as the pre-boot guard reads it, written by `node --run regen` beside the exposed
 * snapshot (`builtinPlacements` in `./builtin-placements.gen.ts`): the runtime's catalogue is about a hundred chunks of
 * contracts and settings, and a guard that only asks "is this word a plugin that is off?" must not load them.
 */
export interface BuiltinPlacement {
  readonly id: string
  /** `isBuiltinEnabled` with nothing recorded for it: its default, or what its `enabledWhen` answers for an empty config. */
  readonly enabled: boolean
  /** It declares an `enabledWhen`: a recorded config can switch it on, which only the catalogue can decide. */
  readonly conditional: boolean
  /**
   * A people built-in (`BuiltinPlugin.people`): on by default, yet a solo home leaves it out (multiplayer M34), which only
   * the home's sharing decides (`./builtin-condition.ts`); its own switch still turns it on alone.
   */
  readonly people: boolean
  /** Its manifest's `capabilities.operations` prefixes (`traces.*`, `hooks.*`). */
  readonly operations: ReadonlyArray<string>
  /** The plugin ids its manifest's `requires.plugins` names: one switched off by hand leaves this one out of the boot. */
  readonly requires: ReadonlyArray<string>
}

/** One command group a built-in's exposed operations fill (`accounts` for `ai-accounts`), as `builtinGroups` lists it. */
export interface BuiltinGroup {
  readonly plugin: string
  /** The first segment of the operation ids, as the operations spell it (`accounts`, `chatBridge`). */
  readonly group: string
}

/** What `./builtin-placements.gen.ts` exports; empty when a build ships without it. */
interface GeneratedPlacements {
  readonly builtinPlacements: ReadonlyArray<BuiltinPlacement>
  readonly builtinGroups: ReadonlyArray<BuiltinGroup>
}

/**
 * The guard's generated slice (PR #82 review, should-fix 4): a few KiB, where the operations table beside it is 1.2 MB of
 * schemas. Every typed command that names a known line asks the guard, so only `notre ops` and the help that lists
 * every operation load the whole table.
 */
const generatedPlacements = Effect.promise(() => import('./builtin-placements.gen.ts')).pipe(
  Effect.orElseSucceed((): GeneratedPlacements => ({ builtinPlacements: [], builtinGroups: [] })),
)

const builtinPlacements = Effect.map(generatedPlacements, module => module.builtinPlacements)

/** The switches this installation records for one built-in, both config layers and the profile's, project last. */
const builtinSettings = (id: string, layers: ReadonlyArray<Option.Option<typeof InstalledConfig.Type>>): typeof PluginEntry.Type => {
  let settings: typeof PluginEntry.Type = {}
  for (const layer of layers) {
    if (Option.isNone(layer)) continue
    const entry = layer.value.plugins?.builtin?.[id]
    if (entry !== undefined) settings = { ...settings, ...entry }
  }
  return settings
}

/**
 * The first built-in `id` requires, directly or through another requirement, that this installation switched off by hand:
 * the boot turns on every other requirement (`closeOverRequirements`) and leaves out an entry whose requirement stays off
 * (`enabledBuiltinIds`), so this one is off too, and only that plugin's own switch brings it back. `undefined` when every
 * requirement this build ships can load.
 */
const requirementSwitchedOff = (id: string, placements: ReadonlyArray<BuiltinPlacement>, layers: ReadonlyArray<Option.Option<typeof InstalledConfig.Type>>) => {
  const byId = new Map(placements.map(each => [each.id, each]))
  const seen = new Set([id])
  const pending = [id]
  while (pending.length > 0) {
    for (const required of byId.get(pending.shift() ?? '')?.requires ?? []) {
      if (seen.has(required) || !byId.has(required)) continue
      if (builtinSettings(required, layers).enabled === false) return required
      seen.add(required)
      pending.push(required)
    }
  }
  return undefined
}

/**
 * Whether `id` is a built-in of this build that is off by its own switch or default: a switch this installation records
 * for it first, else the default of the entry this build declares (`isBuiltinEnabled`, the boot's own decision). A recorded switch answers alone, which is
 * how a built-in the CLI profile composes is named without loading it; the rest is the generated placements, and only a
 * conditional entry with a recorded config asks the runtime's catalogue (`./builtin-condition.ts`). An entry that is on,
 * or an id nothing declares, answers `absent`, so the caller keeps its generic line.
 */
const ownBuiltinState = Effect.fn('own builtin state')(function* (options: {
  readonly id: string
  readonly settings: typeof PluginEntry.Type
  /** The config layers, read for the sharing setting a people built-in answers to without the runtime. */
  readonly layers: ReadonlyArray<Option.Option<typeof InstalledConfig.Type>>
  readonly project: string
}): Effect.fn.Return<PluginStatus, never, FileSystem.FileSystem | Path.Path> {
  // A recorded switch is the whole answer: on means a missing command is a load failure, off is this build's entry
  // turned off, which no reinstall fixes.
  if (options.settings.enabled !== undefined) return { state: options.settings.enabled ? 'enabled' : 'builtin-off' }
  // A command switches this entry on for itself and nothing is recorded: the boot decides, not this table.
  if (commandEntryIds.has(options.id)) return { state: 'absent' }
  const placement = (yield* builtinPlacements).find(each => each.id === options.id)
  if (placement === undefined) return { state: 'absent' }
  const config = options.settings.config
  const enabled =
    placement.conditional && config !== undefined
      ? yield* Effect.flatMap(
          Effect.promise(() => import('./builtin-condition.ts')),
          module => module.enabledUnderConfig({ id: options.id, config }),
        )
      : placement.enabled
  if (enabled === false) return { state: 'builtin-off' }
  if (!placement.people) return { state: 'absent' }
  // A people built-in on by default still waits for sharing (M34). The setting answers the common shared home without the
  // runtime; another people built-in switched on is no sign (PR #82 review 2, point 1). Anything else (tokens, the answer
  // the first boot kept, a requirement of another entry) is the boot's own decision, asked of the runtime.
  if (options.layers.some(layer => Option.isSome(layer) && layer.value.sharing === true)) return { state: 'absent' }
  const loads = yield* Effect.flatMap(
    Effect.promise(() => import('./builtin-condition.ts')),
    module => module.loadsOnThisHome({ id: options.id, project: options.project }),
  )

  return loads ? { state: 'absent' } : { state: 'builtin-off', reason: soloReason }
})

/**
 * Whether `id` is a built-in of this build that is off, its own switch first and then its requirements: one that is on
 * still is off while a plugin it requires is switched off by hand (`requirementSwitchedOff`), with that plugin as the
 * reason.
 */
const builtinPluginState = Effect.fn('builtin plugin state')(function* (options: {
  readonly id: string
  readonly settings: typeof PluginEntry.Type
  readonly layers: ReadonlyArray<Option.Option<typeof InstalledConfig.Type>>
  readonly project: string
}): Effect.fn.Return<PluginStatus, never, FileSystem.FileSystem | Path.Path> {
  const own = yield* ownBuiltinState(options)
  if (own.state === 'builtin-off') return own
  const blocked = requirementSwitchedOff(options.id, yield* builtinPlacements, options.layers)

  return blocked === undefined ? own : { state: 'builtin-off', reason: requiresReason(blocked) }
})

/**
 * What this installation says about one plugin id, as the files and this build's declarations say it: `disabled`
 * (installed and switched off), `enabled` (installed and on, so a missing command is a load failure), `builtin-off` (a
 * built-in of this build, off, with the reason when its switch is not the whole story) or `absent`. Read, never booted:
 * a command a turned-off plugin used to add is refused before any runtime exists.
 */
export const pluginState = (id: string): Effect.Effect<PluginStatus, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const where = yield* locate
    const path = yield* Path.Path
    const layers = yield* installedConfigs(where)
    const lockText = yield* readJson(path.join(where.home, 'plugins.lock.json'))
    const locked =
      Option.isSome(lockText) &&
      Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(PluginLock))(lockText.value), {
        onNone: () => false,
        onSome: lock => lock.plugins?.[id] !== undefined,
      })
    let state: 'absent' | 'disabled' | 'enabled' = locked ? 'enabled' : 'absent'
    for (const layer of layers) {
      if (Option.isNone(layer)) continue
      const entry = layer.value.plugins?.installed?.[id]
      if (entry !== undefined) state = entry.enabled === false ? 'disabled' : 'enabled'
    }
    if (state !== 'absent') return { state }
    return yield* builtinPluginState({ id, settings: builtinSettings(id, layers), layers, project: where.project })
  }).pipe(Effect.orElseSucceed((): PluginStatus => ({ state: 'absent' })))

/** One built-in's command placement, as data a refusal reads: the plugin and the command words it would serve. */
interface Placement {
  readonly plugin: string
  /** The command words: a typed line that spells these, or starts with them, is this placement's (`traces`, `codemode run`). */
  readonly words: ReadonlyArray<string>
}

/**
 * The command words of a declared operation prefix: a group prefix (`traces.*`) names the group (`traces`), and a single
 * operation names its own command (`runs.inspect` → `runs inspect`).
 */
const wordsOfPrefix = (prefix: string) => (prefix.endsWith('.*') ? [kebab(prefix.slice(0, -2))] : prefix.split('.').map(kebab))

/**
 * Whether a typed command line belongs to a placement: the line starts with the placement's own words, so `notre traces`
 * and `notre traces list` are the tracing plugin's group and `notre runs inspect` is tracing's command. The reverse (`notre runs`
 * for a placement spelled `runs inspect`) is no evidence: that word belongs to the plugin whose group it is.
 */
const spells = (placement: ReadonlyArray<string>, words: ReadonlyArray<string>): boolean =>
  placement.length > 0 && placement.length <= words.length && placement.every((word, index) => words[index] === word)

/**
 * Every command placement this build declares, read as data: the generated built-in placements (`traces.*` is the tracing
 * plugin's, `hooks.*` the external-hooks one), the operations a default installation exposes (`accounts.list` is
 * `ai-accounts`'s). Nothing here is a list of words: a group word is a plugin's because that
 * plugin's manifest or exposure spells it.
 */
const placements = Effect.gen(function* () {
  const generated = yield* generatedPlacements

  const declared = generated.builtinPlacements.flatMap(entry =>
    entry.operations.map(prefix => ({ plugin: entry.id, words: wordsOfPrefix(prefix) })),
  ) satisfies ReadonlyArray<Placement>
  // One placement per group an exposed operation names (`accounts.list` → the `accounts` group of `ai-accounts`): the word a
  // person types when the plugin is off is the group, and the operation ids of a default installation are the declaration
  // that says whose group it is. The generator lists each pair once, so the operations table itself stays unloaded.
  const exposedBy = generated.builtinGroups.map(each => ({ plugin: each.plugin, words: [kebab(each.group)] }))
  return [...declared, ...exposedBy] satisfies ReadonlyArray<Placement>
})

/**
 * The plugin this installation has off that would answer this command line, or `undefined` when that cannot be proven:
 * no placement spells the words, the plugins it spells are on, or more than one of them is off. A refusal that cannot name
 * one plugin leaves the existing answer alone rather than guessing.
 */
export const offOwnerOf = (
  words: ReadonlyArray<string>,
): Effect.Effect<{ readonly plugin: string; readonly state: OffState; readonly reason?: OffReason } | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const spelled = (yield* placements).filter(placement => spells(placement.words, words))
    // The most specific placement owns the line (`runs inspect` is tracing's, not the `runs` group's), and two plugins that
    // spell it equally share it (`workstream.*` is workstream's and workstream-github's): one of them on serves it.
    const longest = Math.max(0, ...spelled.map(placement => placement.words.length))
    const matched = spelled.filter(placement => placement.words.length === longest)
    const states = yield* Effect.forEach(
      [...new Set(matched.map(placement => placement.plugin))],
      plugin => Effect.map(pluginState(plugin), status => ({ plugin, ...status })),
      { concurrency: 4 },
    )

    const off: ReadonlyArray<{ readonly plugin: string; readonly state: OffState; readonly reason?: OffReason }> = states.flatMap(owner =>
      isOffState(owner.state) ? [{ plugin: owner.plugin, state: owner.state, ...(owner.reason === undefined ? {} : { reason: owner.reason }) }] : [],
    )
    // No placement, a plugin it names is on, or more than one is off: nothing proves who owns the word, so the caller
    // keeps the answer it already had rather than guessing one.
    if (off.length !== 1 || off.length !== states.length) return undefined
    return off[0]
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * Whether a typed line belongs to a people built-in alone (`notre invites list`, `notre orgs list`): every most specific
 * placement that spells it is a people plugin's. Read from the generated placements, so a line another plugin also spells
 * (`notre threads list`: threads' group, where members exposes `threads.share`) reads no config and asks nothing of the
 * home's sharing. Only these lines pay for the solo check a known command otherwise skips (multiplayer M36).
 */
export const spellsAPeoplePlugin = Effect.fn('spells a people plugin')(function* (words: ReadonlyArray<string>): Effect.fn.Return<boolean> {
  const people = new Set((yield* builtinPlacements).filter(each => each.people).map(each => each.id))
  if (people.size === 0) return false
  const spelled = (yield* placements).filter(placement => spells(placement.words, words))
  const longest = Math.max(0, ...spelled.map(placement => placement.words.length))
  const matched = spelled.filter(placement => placement.words.length === longest)

  return matched.length > 0 && matched.every(placement => people.has(placement.plugin))
})

/**
 * Whether this installation's config names a plugin of its own: any `plugins.builtin.<id>` or `plugins.installed.<id>`
 * entry, a user profile selected (its file switches built-ins), or a `plugins.lock.json` that
 * holds one. A default installation's config names none, which is what makes the built-in snapshot a default
 * installation's command list and no one else's. Read, never booted.
 */
export const configNamesPlugins = Effect.gen(function* () {
  const where = yield* locate
  const path = yield* Path.Path
  const layers = yield* installedConfigs(where)
  const named = layers.some(layer =>
    Option.match(layer, {
      onNone: () => false,
      onSome: config =>
        Object.keys(config.plugins?.builtin ?? {}).length > 0 ||
        Object.keys(config.plugins?.installed ?? {}).length > 0 ||
        config.profile?.default !== undefined ||
        Object.keys(config.profile?.projects ?? {}).length > 0,
    }),
  )
  if (named) return true
  const lockText = yield* readJson(path.join(where.home, 'plugins.lock.json'))

  return (
    Option.isSome(lockText) &&
    Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(PluginLock))(lockText.value), {
      onNone: () => false,
      onSome: lock => Object.keys(lock.plugins ?? {}).length > 0,
    })
  )
}).pipe(Effect.orElseSucceed(() => false))

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The `config.<field>` a built-in's entry holds in one document: its own `plugins.builtin`, or an embedded snapshot's. */
const namesField = (document: Schema.Json | undefined, id: string, field: string): boolean => {
  if (!isObject(document)) return false
  const settings = (config: Schema.Json | undefined) => {
    if (!isObject(config) || !isObject(config['plugins']) || !isObject(config['plugins']['builtin'])) return false
    const entry = config['plugins']['builtin'][id]
    return isObject(entry) && isObject(entry['config']) && entry['config'][field] !== undefined && entry['config'][field] !== null
  }
  // A config file holds `plugins` at its root, a profile under `config`, and a profile's imports under each snapshot's.
  return (
    settings(document) ||
    settings(document['config']) ||
    (isObject(document['imports']) && Object.values(document['imports']).some(snapshot => isObject(snapshot) && settings(snapshot['config'])))
  )
}

/** The profile names a document picks: a config file's `profile.default` and `profile.projects`. */
const picksOf = (document: Schema.Json | undefined): ReadonlyArray<Schema.Json | undefined> =>
  isObject(document) && isObject(document['profile'])
    ? [document['profile']['default'], ...(isObject(document['profile']['projects']) ? Object.values(document['profile']['projects']) : [])]
    : []

/**
 * The profiles a profile document composes: its `extends`, and its `use` entries without a `[part]` suffix. A
 * `<origin>/<name>` entry names one of its own embedded snapshots, which `namesField` already reads.
 */
const composedOf = (document: Schema.Json | undefined): ReadonlyArray<Schema.Json | undefined> =>
  isObject(document)
    ? [
        document['extends'],
        ...(Array.isArray(document['use']) ? document['use'].map(entry => (typeof entry === 'string' ? entry.replace(/\[.*\]$/u, '') : entry)) : []),
      ]
    : []

/** A name a profile file may carry (`ProfileName`): anything else is never a file this read opens. */
const profileName = (name: unknown): name is string => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(name)

/**
 * Whether any config layer this installation could boot with names `plugins.builtin.<id>.config.<field>`: the home and
 * project files, the profile `NOTRECODE_PROFILE` asks for, the ones `profile.default` / `profile.projects` pick, and
 * every profile those compose (`extends`, `use`), each as raw JSON so a value the boot would refuse still counts. Asked
 * for a line a built-in serves only once its settings name it (`notre inbox email …`, M56): a `true` lets the boot
 * answer, so the refusal is only ever for an installation where nothing could have loaded it. A relay kept in a profile
 * the chosen one only extends loads at boot as well, so the walk follows the composition rather than refuse it. Read,
 * never booted.
 */
export const builtinConfigNames = Effect.fn('builtin config names')(
  function* (options: { readonly id: string; readonly field: string }) {
    const where = yield* locate
    const path = yield* Path.Path
    const parse = (file: string) =>
      Effect.map(readJson(file), text =>
        Option.isNone(text) ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text.value)),
      )
    const installation = yield* parse(path.join(where.home, 'config.json'))
    const project = yield* parse(path.join(where.project, '.notrecode', 'config.json'))
    const documents: Array<Schema.Json | undefined> = [installation, project]
    const seen = new Set<string>()
    let next = [
      ...(yield* Config.option(Config.String('NOTRECODE_PROFILE')).pipe(Effect.orElseSucceed(() => Option.none<string>()))).pipe(Option.toArray),
      ...picksOf(installation),
      ...picksOf(project),
    ].filter(profileName)
    // Bounded: a composition is a few names deep, and a cycle or a long chain stops here and lets the boot answer.
    while (next.length > 0 && seen.size < 32) {
      const names = next.filter(name => !seen.has(name))
      names.forEach(name => seen.add(name))
      const read = yield* Effect.forEach(names, name =>
        Effect.all([parse(path.join(where.home, 'profiles', `${name}.json`)), parse(path.join(where.project, '.notrecode', 'profiles', `${name}.json`))]),
      )
      const profiles = read.flat()
      documents.push(...profiles)
      next = profiles.flatMap(composedOf).filter(profileName)
    }
    if (next.some(name => !seen.has(name))) return true

    return documents.some(document => namesField(document, options.id, options.field))
  },
  Effect.orElseSucceed(() => true),
)
