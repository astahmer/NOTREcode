import type { JsonObject } from '@notrecode/runtime-contracts/services'
import { Record } from 'effect'

type Json = JsonObject[string]

const isObject = (value: Json | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** `fleet.compute.<provider>` before d01f656f, and the built-in entry that holds it now. */
const computeProviders = new Map([
  ['local', 'compute-local'],
  ['ssh', 'compute-ssh'],
  ['docker', 'compute-docker'],
  ['hetzner', 'compute-hetzner'],
  ['microvm', 'compute-microvm'],
])

/** One legacy section as a built-in entry: `enabled` stays the switch, every other key becomes the entry's `config`. */
const entryOf = (section: JsonObject): JsonObject => {
  const { enabled, ...config } = section
  const switched: JsonObject = enabled === undefined ? {} : { enabled }
  return Object.keys(config).length === 0 ? switched : { ...switched, config }
}

/** `base` with `extra` filled in where `base` has no value: a key already set at the new place wins over the legacy one. */
const fillIn = (base: JsonObject, extra: JsonObject): JsonObject => ({
  ...base,
  ...Record.map(extra, (value, key) => {
    const current = base[key]
    return current === undefined ? value : isObject(current) && isObject(value) ? fillIn(current, value) : current
  }),
})

/** The built-in entries a legacy top-level `fleet` (with its `compute`) and `federation` stand for. */
const entriesOf = (document: JsonObject): ReadonlyArray<readonly [string, JsonObject]> => {
  const entries: Array<readonly [string, JsonObject]> = []
  const fleet = document['fleet']
  if (isObject(fleet)) {
    const { compute, ...rest } = fleet
    entries.push(['fleet', entryOf(rest)])
    if (isObject(compute)) {
      const { microvmCloud, ...computeRest } = compute
      const providerOf = ([key, value]: readonly [string, Json]) => (isObject(value) ? computeProviders.get(key) : undefined)
      for (const [key, value] of Object.entries(computeRest)) {
        const provider = providerOf([key, value])
        if (provider !== undefined && isObject(value)) entries.push([provider, entryOf(value)])
      }
      entries.push(['compute', entryOf(Record.filter(computeRest, (value, key) => providerOf([key, value]) === undefined))])
      if (isObject(microvmCloud)) {
        const { enabled, ...cloud } = microvmCloud
        if (enabled !== false) entries.push(['compute-microvm', { ...(enabled === true ? { enabled } : {}), config: { cloud } }])
      }
    }
  }
  const federation = document['federation']
  if (isObject(federation)) entries.push(['federation', entryOf(federation)])
  return entries
}

/** Fields with a value, so an absent legacy key does not become an explicit `undefined`. */
const present = (fields: { readonly [key: string]: Json | undefined }): JsonObject => Record.filter(fields, (value): value is Json => value !== undefined)

/**
 * What an entry under a former id becomes: the entries it moves to (none drops it), or null to leave it where it is
 * because moving it would change what the current entry already means.
 */
type Rename = (entry: JsonObject, builtin: JsonObject) => ReadonlyArray<readonly [string, JsonObject]> | null

/**
 * `compute-docker` (provider `docker`) as compute-microvm's docker engine on this machine. Without a `dockerPath` it
 * never ran, so it is dropped rather than switching plain docker on. It stays put when compute-microvm already names
 * hosts, engines or allowPlainDocker: merging would widen the plain-docker fallback for hosts that refuse it today.
 */
const dockerAsMicrovm: Rename = (entry, builtin) => {
  const config = isObject(entry['config']) ? entry['config'] : {}
  if (typeof config['dockerPath'] !== 'string') return []
  const microvm = builtin['compute-microvm']
  const microvmConfig = isObject(microvm) && isObject(microvm['config']) ? microvm['config'] : {}
  if (['hosts', 'engines', 'allowPlainDocker'].some(key => key in microvmConfig)) return null
  const host = present({
    name: 'docker',
    transport: 'local',
    binaries: { docker: config['dockerPath'] },
    image: config['image'],
    engineArgs: config['runArgs'] === undefined ? undefined : { docker: config['runArgs'] },
    hostAlias: config['hostAlias'],
    costMicrosPerHour: config['costMicrosPerHour'],
  })
  const moved = present({
    hosts: [host],
    engines: ['docker'],
    allowPlainDocker: true,
    workerCommand: config['command'],
    tools: config['tools'],
    workerHome: config['workerHome'],
  })
  return [['compute-microvm', present({ enabled: entry['enabled'], config: moved })]]
}

/** Built-ins whose id changed and nothing else, by their former id. */
const formerIds: ReadonlyMap<string, string> = new Map([['discovery', 'federation-discovery']])

/** Built-in entries whose id changed, and what each one becomes under its current id. */
const renamedEntries: ReadonlyMap<string, Rename> = new Map<string, Rename>([
  ...[...formerIds].map(([former, current]): readonly [string, Rename] => [former, entry => [[current, entry]]]),
  ['compute-docker', dockerAsMicrovm],
])

const currentId = (id: string): string => formerIds.get(id) ?? id

/**
 * Settings keyed by built-in id, each under its current id: what a profile, a project file or a preset saved before a
 * rename still means. Read only, never written back; an entry already under the current id wins over its former one.
 */
const currentIds = <A>(byId: { readonly [id: string]: A }): { readonly [id: string]: A } =>
  Record.mapKeys(
    Record.filter(byId, (_, id) => currentId(id) === id || !(currentId(id) in byId)),
    currentId,
  )

/** `merged` with `entry` at `id`, where a value already set there wins. */
const mergeEntry = (merged: JsonObject, [id, entry]: readonly [string, JsonObject]): JsonObject => {
  const current = merged[id]
  return { ...merged, [id]: isObject(current) ? fillIn(current, entry) : entry }
}

/** The keys `web-app` kept for the paired servers before they became the `paired-servers` built-in. */
const pairedServerKeys = ['servers', 'serverThreads']

/** `plugins.builtin` of a document, or nothing. */
const builtinOf = (document: JsonObject): JsonObject => {
  const plugins = isObject(document['plugins']) ? document['plugins'] : {}
  return isObject(plugins['builtin']) ? plugins['builtin'] : {}
}

const withBuiltin = (document: JsonObject, builtin: JsonObject): JsonObject => ({
  ...document,
  plugins: { ...(isObject(document['plugins']) ? document['plugins'] : {}), builtin },
})

interface Migrated {
  readonly document: JsonObject
  /** The legacy keys that were moved (`fleet`, `plugins.builtin.discovery`, `web-app.servers`); empty when the document had none. */
  readonly moved: ReadonlyArray<string>
  /** The previous file's suffix, one per migration, so a later move never overwrites an earlier backup. */
  readonly backup?: string
}

/**
 * An installation document written before fleet, compute and federation became built-in entries (d01f656f): their
 * top-level sections move into `plugins.builtin.<id>`, each value kept, so the server still starts on it. An entry stored
 * under a built-in's former id moves to its current one the same way. A value already set at the new place wins.
 * Unchanged when the document has none of them.
 */
const moveBuiltinEntries = (document: JsonObject): Migrated => {
  const { fleet: _fleet, federation: _federation, ...kept } = document
  const builtin = builtinOf(kept)
  const legacy = ['fleet', 'federation'].filter(key => key in document)
  const merged = entriesOf(document).reduce(mergeEntry, builtin)
  const renamed = [...renamedEntries].flatMap(([id, rename]) => {
    const entry = merged[id]
    const entries = isObject(entry) ? rename(entry, merged) : null
    return entries === null ? [] : [{ id, entries }]
  })
  if (legacy.length === 0 && renamed.length === 0) return { document, moved: [] }
  const formerIds = renamed.map(each => each.id)
  const next = renamed
    .flatMap(each => each.entries)
    .reduce(
      mergeEntry,
      Record.filter(merged, (_, id) => !formerIds.includes(id)),
    )
  return { document: withBuiltin(kept, next), moved: [...legacy, ...formerIds.map(id => `plugins.builtin.${id}`)] }
}

/**
 * `web-app.servers` and `web-app.serverThreads` move to `paired-servers.*`; a value already set there wins. The rest of
 * the `web-app` entry (its switch) stays.
 */
const movePairedServers = (document: JsonObject): Migrated => {
  const builtin = builtinOf(document)
  const webApp = builtin['web-app']
  const config = isObject(webApp) && isObject(webApp['config']) ? webApp['config'] : undefined
  const keys = config === undefined ? [] : pairedServerKeys.filter(key => key in config)
  if (config === undefined || keys.length === 0 || !isObject(webApp)) return { document, moved: [] }
  const legacy = Record.filter(config, (_value, key) => keys.includes(key))
  const keptConfig = Record.filter(config, (_value, key) => !keys.includes(key))
  const { config: _config, ...keptEntry } = webApp
  const paired = builtin['paired-servers']
  const pairedEntry = isObject(paired) ? paired : {}
  const pairedConfig = isObject(pairedEntry['config']) ? pairedEntry['config'] : {}
  return {
    document: withBuiltin(document, {
      ...builtin,
      'web-app': Object.keys(keptConfig).length === 0 ? keptEntry : { ...keptEntry, config: keptConfig },
      'paired-servers': { ...pairedEntry, config: fillIn(pairedConfig, legacy) },
    }),
    moved: keys.map(key => `web-app.${key}`),
  }
}

/**
 * `doctor.toolchainUpgrade` moves to `toolchain.toolchainUpgrade`: the `doctor` built-in loaded the `toolchain.*`
 * operations and owned their setting until they became their own built-in, so a home that turned upgrades on keeps them
 * on. A value already set at the new place wins.
 */
const moveToolchainUpgrade = (document: JsonObject): Migrated => {
  const builtin = builtinOf(document)
  const doctor = builtin['doctor']
  if (!isObject(doctor)) return { document, moved: [] }
  const config = isObject(doctor['config']) ? doctor['config'] : undefined
  if (config === undefined || !('toolchainUpgrade' in config)) return { document, moved: [] }
  const { toolchainUpgrade, ...keptConfig } = config
  const { config: _config, ...keptEntry } = doctor
  const toolchain = builtin['toolchain']
  const toolchainEntry = isObject(toolchain) ? toolchain : {}
  const toolchainConfig = isObject(toolchainEntry['config']) ? toolchainEntry['config'] : {}
  return {
    document: withBuiltin(document, {
      ...builtin,
      doctor: Object.keys(keptConfig).length === 0 ? keptEntry : { ...keptEntry, config: keptConfig },
      toolchain: { ...toolchainEntry, config: fillIn(toolchainConfig, present({ toolchainUpgrade })) },
    }),
    moved: ['doctor.toolchainUpgrade'],
  }
}

/** Every move in order: the built-in entries first, then the paired servers out of `web-app`, then the toolchain setting out of `doctor`. */
const migrate = (document: JsonObject): Migrated => {
  const entries = moveBuiltinEntries(document)
  const paired = movePairedServers(entries.document)
  const toolchain = moveToolchainUpgrade(paired.document)
  const backup = entries.moved.length > 0 ? 'before-builtin-entries' : paired.moved.length > 0 ? 'before-paired-servers' : 'before-toolchain-setting'
  return { document: toolchain.document, moved: [...entries.moved, ...paired.moved, ...toolchain.moved], backup }
}

/** Settings written under a retired layout, a built-in's former id or before a built-in took them over, read the way they are kept now. */
export class LegacyConfig {
  static readonly migrate = migrate
  static readonly currentIds = currentIds
}
