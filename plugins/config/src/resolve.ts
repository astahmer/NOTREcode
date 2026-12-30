import { InstallationConfigFile, ProfileConfig, ProjectConfigFile, ThreadConfigFile } from '@notrecode/runtime'
import { Effect, Schema } from 'effect'
import { type ConfigScope, ConfigValueInvalid, type EffectiveSetting, type LayerValue, type ValueSource } from './contracts.ts'
import type { SettingDefinition, SettingsRegistry } from './registry.ts'
import type { JsonObject } from '@notrecode/runtime-contracts/services'

export interface FileLayer {
  readonly document: JsonObject
  readonly location: string
  /** False for a project the runtime does not load (untrusted). */
  readonly active: boolean
}

/** The selected user profile's settings (its `extends` chain applied), as one more file layer. */
export interface ProfileLayer extends FileLayer {
  readonly name: string
  /** A repository suggested it (`.notrecode/config.json` `profile.default`): its approval mode may only tighten. */
  readonly suggested: boolean
}

/** The documents one resolution reads: the installation file always, the selected profile, a project and a thread when asked. */
export interface Layers {
  readonly installation: FileLayer
  readonly profile: ProfileLayer | null
  readonly project: FileLayer | null
  readonly thread: FileLayer | null
  readonly env: (name: string) => string | undefined
}

const isObject = (value: Schema.Json | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

const getAt = (document: JsonObject, path: ReadonlyArray<string>): Schema.Json | undefined => {
  let current: Schema.Json | undefined = document
  for (const segment of path) {
    if (!isObject(current)) return undefined
    current = current[segment]
  }
  return current
}

const setAt = (document: JsonObject, path: ReadonlyArray<string>, value: Schema.Json): JsonObject => {
  const [head, ...rest] = path
  if (head === undefined) return document
  const child = document[head]
  return { ...document, [head]: rest.length === 0 ? value : setAt(isObject(child) ? child : {}, rest, value) }
}

/** Removes the key and every object it leaves empty, so an unset leaves no `{}` behind. */
const unsetAt = (document: JsonObject, path: ReadonlyArray<string>): JsonObject => {
  const [head, ...rest] = path
  if (head === undefined || !(head in document)) return document
  const { [head]: child, ...others } = document
  if (rest.length === 0) return others
  if (!isObject(child)) return document
  const next = unsetAt(child, rest)
  return Object.keys(next).length === 0 ? others : { ...others, [head]: next }
}

const sameJson = (left: Schema.Json | undefined, right: Schema.Json | undefined) => JSON.stringify(left) === JSON.stringify(right)

interface Candidate {
  readonly source: ValueSource
  readonly layer: FileLayer
}

/** The value a merge rule settled on and the layer it names; the fallback is the definition's default. */
type Chosen = Pick<EffectiveSetting, 'value' | 'source'>

const fileLayers = (definition: SettingDefinition, layers: Layers): ReadonlyArray<Candidate> => {
  const scopes = new Set<ConfigScope>(definition.info.scopes)
  return [
    { source: 'installation' as const, layer: layers.installation },
    // A profile carries what a project may carry, so it sits between them for every project-scoped key.
    ...(layers.profile !== null && scopes.has('project') ? [{ source: 'profile' as const, layer: layers.profile }] : []),
    ...(layers.project !== null && scopes.has('project') ? [{ source: 'project' as const, layer: layers.project }] : []),
    ...(layers.thread !== null && scopes.has('thread') ? [{ source: 'thread' as const, layer: layers.thread }] : []),
  ]
}

/** Strictest first. `full-auto` is the old name of `full-access`: the same rank. */
const approvalRank = new Map<string, number>([
  ['ask', 0],
  ['auto-edit', 1],
  ['auto-review', 2],
  ['full-access', 3],
  ['full-auto', 3],
])

const strictness = (value: Schema.Json | undefined) => (typeof value === 'string' ? (approvalRank.get(value) ?? -1) : -1)

/**
 * The effective value of one setting and where it came from, by the same rules `mergeConfig` applies at boot (see
 * `MergeRule`). Pure: the layers are documents already read from the store.
 */
export const resolveSetting = (definition: SettingDefinition, layers: Layers): EffectiveSetting => {
  const info = definition.info
  const candidates = fileLayers(definition, layers)
  const setting: Array<LayerValue> = candidates.flatMap(candidate => {
    const value = getAt(candidate.layer.document, info.path)
    return value === undefined ? [] : [{ source: candidate.source, active: candidate.layer.active, value, location: candidate.layer.location }]
  })
  const active = setting.filter(layer => layer.active)
  const fallback: Chosen = { value: info.default, source: 'default' }
  let note: string | null = null
  let effective = fallback

  switch (definition.merge) {
    case 'override': {
      const strongest = active.at(-1)
      if (strongest !== undefined) effective = { value: strongest.value, source: strongest.source }
      break
    }
    case 'stricter': {
      // A profile the person chose replaces the installation's mode; one a repository suggested may only tighten it.
      const chosen = layers.profile !== null && !layers.profile.suggested
      const owners = active.filter(layer => layer.source === 'installation' || (chosen && layer.source === 'profile'))
      const base = owners.at(-1) ?? fallback
      const contenders = [base, ...active.filter(layer => !owners.includes(layer))]
      // Ties go to the strongest layer that sets the value, so the source names who asked for it.
      const winner = contenders.reduce((best, next) => (strictness(next.value) <= strictness(best.value) ? next : best))
      effective = { value: winner.value, source: winner.source }
      const overruled = contenders.filter(layer => strictness(layer.value) > strictness(winner.value))
      if (overruled.length > 0)
        note = `${overruled.map(layer => `${layer.source} asks for ${JSON.stringify(layer.value)}`).join('; ')}; the stricter ${JSON.stringify(winner.value)} wins.`
      break
    }
    case 'installation-first': {
      const owner = active.find(layer => layer.source === 'installation') ?? active.at(-1)
      if (owner !== undefined) effective = { value: owner.value, source: owner.source }
      if (owner?.source === 'installation' && active.some(layer => layer.source === 'project'))
        note = 'The project suggests another value; your installation choice wins.'
      break
    }
    case 'concat': {
      const lists = active.map(layer => (Array.isArray(layer.value) ? layer.value : []))
      const strongest = active.at(-1)
      if (strongest !== undefined) effective = { value: lists.flat(), source: strongest.source }
      if (active.length > 1) note = `${active.map(layer => layer.source).join(' and ')} lists add up.`
      break
    }
    case 'builtin-config': {
      // A profile changes only the fields it names over the installation; a project's `config` object replaces both whole.
      const configPath = info.path.slice(0, -1)
      const shared = active.filter(layer => layer.source !== 'thread')
      const project = layers.project !== null && layers.project.active && isObject(getAt(layers.project.document, configPath))
      const strongest = project ? shared.find(layer => layer.source === 'project') : shared.at(-1)
      if (strongest !== undefined) effective = { value: strongest.value, source: strongest.source }
      const shadowed = project ? shared.filter(layer => layer.source !== 'project') : []
      if (shadowed.length > 0)
        note = `project sets ${configPath.join('.')}, which replaces ${shadowed.map(layer => layer.source).join(' and ')}'s whole: their ${info.key} does not apply.`
      break
    }
  }

  // A thread's own value wins for that thread, whatever the merge rule: it is local to one thread and only a person sets it.
  const threadValue = active.find(layer => layer.source === 'thread')
  if (threadValue !== undefined) {
    if (effective.source !== 'thread') note = `Set for this thread only; elsewhere ${JSON.stringify(effective.value)} from ${effective.source} applies.`
    effective = { value: threadValue.value, source: 'thread' }
  }

  if (info.env !== null && definition.fromEnv !== undefined) {
    const raw = layers.env(info.env)
    const fromEnv = raw === undefined ? undefined : definition.fromEnv(raw)
    if (fromEnv !== undefined) {
      setting.push({ source: 'env', active: true, value: fromEnv, location: null })
      effective = { value: fromEnv, source: 'env' }
      note = `${info.env}=${raw} overrides every file.`
    }
  }

  const inactive = setting.filter(layer => !layer.active)
  if (inactive.length > 0 && note === null) note = 'The project is not trusted, so its value does not load; `notre trust` loads it.'

  return {
    key: info.key,
    plugin: info.plugin,
    value: effective.value,
    source: effective.source,
    default: info.default,
    hasDefault: info.hasDefault,
    modified: setting.length > 0,
    layers: setting,
    apply: info.apply,
    scopes: info.scopes,
    secret: info.secret,
    description: info.description,
    note,
  }
}

const decodeOptions = { onExcessProperty: 'error', errors: 'all' } as const

const decodeFile = {
  installation: Schema.decodeUnknownEffect(InstallationConfigFile),
  profile: Schema.decodeUnknownEffect(ProfileConfig),
  project: Schema.decodeUnknownEffect(ProjectConfigFile),
  thread: Schema.decodeUnknownEffect(ThreadConfigFile),
}

/** Keys only the installation owner may set (`mergeConfig` rule 5). */
const installationOnlyKeys = ['participant', 'dataDir', 'sqlite', 'planCacheCapacity', 'server', 'secrets', 'trust']

const invalid = (options: { readonly key: string | null; readonly message: string; readonly hint: string }) => new ConfigValueInvalid(options)

/**
 * The checks the runtime applies at boot, before anything is written: the file Schema with unknown keys rejected,
 * project-only restrictions, known built-in ids and each built-in's own config Schema. A thread document may only hold
 * thread-scoped settings. With `before`, a write: each built-in's `writeProblems` also refuses a field the write changes.
 */
export const validateDocument = Effect.fn('config validate')(function* (options: {
  readonly registry: SettingsRegistry
  /** `profile`: a profile's `config` object (what a project may set, without `profile`). */
  readonly scope: ConfigScope | 'profile'
  readonly document: JsonObject
  /**
   * The same file before the write. A field it already held as written is not refused again (M67, D161): an installation
   * whose config.json an older binary accepted keeps saving its other settings, and the plugin itself says what is wrong.
   */
  readonly before?: JsonObject | undefined
}) {
  const document = options.document
  const registry = options.registry
  if (options.scope !== 'installation') {
    const misplaced = installationOnlyKeys.filter(key => key in document)
    if (misplaced.length > 0)
      return yield* invalid({
        key: misplaced[0] ?? null,
        message: `${misplaced.join(', ')} cannot be set by a ${options.scope}`,
        hint: 'Set it at the installation layer: where data lives, who may connect and where secrets come from belong to the installation owner.',
      })
  }
  if (options.scope === 'thread') {
    const threadKeys = registry.settings.filter(definition => definition.info.scopes.includes('thread'))
    const stray = leafPaths(document).filter(path => !threadKeys.some(definition => startsWith(path, definition.info.path)))
    if (stray.length > 0)
      return yield* invalid({
        key: stray[0]?.join('.') ?? null,
        message: `${stray.map(path => path.join('.')).join(', ')} cannot be set per thread`,
        hint: `Thread layer takes ${threadKeys.map(definition => definition.info.key).join(', ')}; set the others at the project or installation layer.`,
      })
  }
  yield* decodeFile[options.scope](document, decodeOptions).pipe(
    Effect.mapError(error =>
      invalid({ key: null, message: error.message, hint: 'Fix the reported keys; `notre config schema` lists every setting and its type.' }),
    ),
  )
  const builtin = getAt(document, ['plugins', 'builtin'])
  if (!isObject(builtin)) return
  const known = new Set(registry.builtins.map(entry => entry.id))
  for (const [id, entry] of Object.entries(builtin)) {
    // An entry the file already held as it is (a plugin this build no longer has) is not a new write: saving another
    // setting keeps it, and `config unset plugins.builtin.<id>` removes it.
    if (!known.has(id) && options.before !== undefined && sameJson(getAt(options.before, ['plugins', 'builtin', id]), entry)) continue
    if (!known.has(id))
      return yield* invalid({
        key: `plugins.builtin.${id}`,
        message: `plugins.builtin names an unknown plugin: ${id}`,
        hint: `Use one of ${[...known].join(', ')}; hot plugins go in a plugin folder instead.`,
      })
    const config = isObject(entry) ? entry['config'] : undefined
    const schema = registry.builtinSchemas.get(id)
    if (config === undefined || schema === undefined) continue
    yield* Schema.decodeUnknownEffect(schema)(config, decodeOptions).pipe(
      Effect.mapError(error =>
        invalid({
          key: `${id}.config`,
          message: `plugins.builtin.${id}.config is invalid: ${error.message}`,
          hint: `\`notre config schema --plugin ${id}\` shows what it accepts.`,
        }),
      ),
    )
    const before = options.before
    const problemsOf = registry.builtinWriteProblems.get(id)
    if (before === undefined || problemsOf === undefined) continue
    const path = ['plugins', 'builtin', id, 'config']
    const written = problemsOf(config).find(problem => !sameJson(getAt(before, [...path, problem.field]), getAt(document, [...path, problem.field])))
    if (written !== undefined) return yield* invalid({ key: `${id}.${written.field}`, message: written.message, hint: written.hint })
  }
})

const startsWith = (path: ReadonlyArray<string>, prefix: ReadonlyArray<string>) => prefix.every((segment, index) => path[index] === segment)

/** Every leaf key path a document sets. Arrays and records count as one value. */
const leafPaths = (document: JsonObject, prefix: ReadonlyArray<string> = []): ReadonlyArray<ReadonlyArray<string>> =>
  Object.entries(document).flatMap(([key, value]) =>
    isObject(value) && Object.keys(value).length > 0 ? leafPaths(value, [...prefix, key]) : [[...prefix, key]],
  )

/** Key paths inside a raw config document. */
export class ConfigDocument {
  static readonly getAt = getAt
  static readonly setAt = setAt
  static readonly unsetAt = unsetAt
  static readonly sameJson = sameJson
}
