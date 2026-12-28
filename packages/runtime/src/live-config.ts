import type { ConfigStoreShape, CopySettings, JsonObject } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Schema } from 'effect'
import { isBuiltinEnabled } from './builtin-enabled.ts'
import type { BuiltinPlugin } from './builtins.ts'
import type { NotrecodeConfig } from './config.ts'
import { ConfigResolveFailed, type ResolvedSetting, type ResolvedSource } from './config-resolve.ts'
import type { SettingApply } from '@notrecode/runtime-contracts/config-resolve'
import { PersonSettings } from './person-settings.ts'
import { runtimeSettingOf, runtimeSettings } from './settings.ts'

/** The configuration the running generation was built from, and the raw documents it came from. */
export interface LiveState {
  readonly config: NotrecodeConfig
  readonly installation: JsonObject
  /** `null` without a project or while it is untrusted. */
  readonly project: JsonObject | null
  /** The selected user profile's settings (`extends` applied), so `config.resolve` can name it; `null` without one. */
  readonly profile: JsonObject | null
}

const isRecord = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One value inside a config document, or `undefined` where the path meets no value of that shape. */
const getAt = <A>(root: A, path: ReadonlyArray<string>): Schema.Json | undefined =>
  path.reduce<Schema.Json | undefined>((current, segment) => (isRecord(current) ? current[segment] : undefined), isRecord(root) ? root : undefined)

const asJson = (value: unknown): Schema.Json | undefined =>
  value === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Json)(value))

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

interface KeyInfo {
  /** Path inside a config document (installation, project or thread). */
  readonly path: ReadonlyArray<string>
  readonly apply: SettingApply
  readonly thread: boolean
  /** The value the running configuration holds for this key, as the JSON a caller can see. */
  readonly effective: (config: NotrecodeConfig) => Schema.Json | undefined
}

/**
 * Where a key lives: a runtime key keeps its file path (`approvals.mode`), a built-in's `<id>.enabled` and `<id>.<field>`
 * live under `plugins.builtin.<id>`, the same keys `@notrecode/config` registers.
 */
const keyInfoOf = (key: string, catalog: ReadonlyArray<BuiltinPlugin>): KeyInfo | undefined => {
  const segments = key.split('.')
  const runtimeKey = runtimeSettingOf(segments)
  const setting = runtimeKey === undefined ? undefined : runtimeSettings[runtimeKey]
  if (setting !== undefined) return { path: segments, apply: setting.apply, thread: setting.thread === true, effective: config => getAt(config, segments) }
  const [id, ...field] = segments
  const entry = catalog.find(candidate => candidate.id === id)
  if (entry === undefined || id === undefined || field.length === 0) return undefined
  if (field.length === 1 && field[0] === 'enabled')
    return {
      path: ['plugins', 'builtin', id, 'enabled'],
      apply: 'live',
      thread: false,
      effective: config => isBuiltinEnabled(entry, config),
    }
  return {
    path: ['plugins', 'builtin', id, 'config', ...field],
    apply: 'live',
    thread: field.length === 1 && (entry.threadSettings ?? []).some(name => name === field[0]),
    effective: config => getAt(config.plugins.builtin[id]?.config, field),
  }
}

/** Which layer a resolved value came from, strongest first: the thread, the project, the profile, the installation, the default. */
const liveSource = (options: { readonly info: KeyInfo; readonly effective: Schema.Json | undefined; readonly state: LiveState }): ResolvedSource => {
  const projectValue = options.state.project === null ? undefined : getAt(options.state.project, options.info.path)
  const profileValue = options.state.profile === null ? undefined : getAt(options.state.profile, options.info.path)
  const installationValue = getAt(options.state.installation, options.info.path)
  const sets = <A>(value: A) => value !== undefined && sameJson(value, options.effective)
  if (sets(projectValue)) return 'project'
  if (sets(profileValue)) return 'profile'
  if (installationValue !== undefined) return 'installation'
  if (projectValue !== undefined) return 'project'
  if (profileValue !== undefined) return 'profile'
  return 'default'
}

/** `config.resolve` over the live state and the thread documents of the store. */
const makeResolver =
  (options: { readonly catalog: ReadonlyArray<BuiltinPlugin>; readonly state: Effect.Effect<LiveState>; readonly store: ConfigStoreShape }) =>
  (input: { readonly key: string; readonly threadId?: string | undefined }) =>
    Effect.gen(function* () {
      const info = keyInfoOf(input.key, options.catalog)
      if (info === undefined)
        return yield* new ConfigResolveFailed({
          key: input.key,
          message: `no setting is named ${input.key}`,
          hint: '`notre config search <words>` finds a setting; built-in keys are `<plugin>.<field>` and `<plugin>.enabled`.',
        })
      const result = <A>(value: A, source: ResolvedSource): ResolvedSetting => ({
        key: input.key,
        value: asJson(value) ?? null,
        source,
        apply: info.apply,
        threadScoped: info.thread,
      })
      if (input.threadId !== undefined && info.thread) {
        const document = yield* options.store.read({ scope: 'thread', thread: input.threadId }).pipe(
          Effect.mapError(
            error =>
              new ConfigResolveFailed({
                key: input.key,
                message: `the settings of thread ${input.threadId} could not be read: ${error.message}`,
                hint: error.hint,
              }),
          ),
        )
        const own = Option.getOrUndefined(Option.map(document, each => getAt(each, info.path)))
        if (own !== undefined) return result(own, 'thread')
      }
      const state = yield* options.state

      return result(info.effective(state.config), liveSource({ info, effective: info.effective(state.config), state }))
    })

/** Writes `approvals.onlyReads` into a thread's own document, keeping everything else it says. */
const holdReads = (options: { readonly store: ConfigStoreShape; readonly threadId: string }) => {
  const target = { scope: 'thread' as const, thread: options.threadId }

  return options.store.exclusive(
    Effect.gen(function* () {
      const document = Option.getOrElse(yield* options.store.read(target), (): JsonObject => ({}))
      const approvals = document['approvals']
      yield* options.store.write(target, { ...document, approvals: { ...(isRecord(approvals) ? approvals : {}), onlyReads: true } })
    }),
  )
}

/**
 * `root` with `value` at `path`, everything else kept; `null` takes the key out, and a parent it leaves empty with it: an
 * empty `approvals` is no setting, and `config.set` would refuse every later write to that thread because of it.
 */
const setAt = (root: JsonObject, path: ReadonlyArray<string>, value: Schema.Json): JsonObject => {
  const [head, ...rest] = path
  if (head === undefined) return root
  const { [head]: current, ...others } = root
  if (rest.length === 0) return value === null ? others : { ...others, [head]: value }
  const next = setAt(isRecord(current) ? current : {}, rest, value)

  return Object.keys(next).length === 0 ? others : { ...others, [head]: next }
}

/**
 * Writes what thread `from` holds itself into thread `to`. A key no loaded plugin has is left out. The copy only reads
 * when asked, when `from` is set to, or when `to` already is; else nothing is written about it, never `false`: that is a
 * person's word, and it would free the copy from a thread above it that only reads.
 */
const copySettings = (options: CopySettings & { readonly store: ConfigStoreShape; readonly catalog: ReadonlyArray<BuiltinPlugin> }) =>
  options.store.exclusive(
    Effect.gen(function* () {
      const source = Option.getOrElse(yield* options.store.read({ scope: 'thread', thread: options.from }), (): JsonObject => ({}))
      const target = { scope: 'thread' as const, thread: options.to }
      const before = Option.getOrElse(yield* options.store.read(target), (): JsonObject => ({}))
      const onlyReads = ['approvals', 'onlyReads']
      const held = options.onlyReads === true || getAt(source, onlyReads) === true || getAt(before, onlyReads) === true
      const changed = Object.entries(options.settings ?? {}).reduce((document, [key, value]) => {
        const info = keyInfoOf(key, options.catalog)
        return info === undefined ? document : setAt(document, info.path, value)
      }, source)
      const after = setAt(changed, onlyReads, held ? true : null)
      // This writes the store itself, so whose choice the copy is gets settled here, as the guarded store does.
      const kept = yield* PersonSettings.storable({ catalog: options.catalog, profile: false, before: Effect.succeedSome(before), after })
      yield* options.store.write(target, kept)
    }),
  )

/** The runtime keys whose effective value differs between two configurations, by the table in `settings.ts`. */
const changedRuntimeKeys = (before: NotrecodeConfig, after: NotrecodeConfig) =>
  Object.keys(runtimeSettings).filter(key => !sameJson(getAt(before, key.split('.')), getAt(after, key.split('.'))))

/** Built-in ids whose switch or config differs. */
const changedBuiltins = (before: NotrecodeConfig, after: NotrecodeConfig) => {
  const ids = new Set([...Object.keys(before.plugins.builtin), ...Object.keys(after.plugins.builtin)])
  return [...ids].filter(id => !sameJson(before.plugins.builtin[id], after.plugins.builtin[id]))
}

/**
 * A config document without the `liveSettings` of its built-ins; an entry, and a `plugins` part, left with nothing equals
 * one never written, because taking the last setting back removes the parents it leaves empty.
 */
const withoutLiveSettings = <A>(document: A, catalog: ReadonlyArray<BuiltinPlugin>): A | JsonObject => {
  // Never through `asJson`: a decoded config is not always JSON, and two that fail to convert would read as equal.
  if (!isRecord(document) || !isRecord(document['plugins'])) return document
  const { plugins, ...outside } = document
  const { builtin, ...otherPlugins } = plugins
  if (builtin !== undefined && !isRecord(builtin)) return document
  const live = new Map(catalog.map(entry => [entry.id, new Set(entry.liveSettings ?? [])]))
  const rest = Object.entries(builtin ?? {}).flatMap(([id, entry]) => {
    const fields = live.get(id)
    if (fields === undefined || fields.size === 0 || !isRecord(entry) || !isRecord(entry['config'])) return [[id, entry] as const]
    const { config, ...others } = entry
    const kept = Object.entries(config).filter(([field]) => !fields.has(field))
    const next = kept.length === 0 ? others : { ...others, config: Object.fromEntries(kept) }
    return Object.keys(next).length === 0 ? [] : [[id, next] as const]
  })
  const nextPlugins = rest.length === 0 ? otherPlugins : { ...otherPlugins, builtin: Object.fromEntries(rest) }
  return Object.keys(nextPlugins).length === 0 ? outside : { ...outside, plugins: nextPlugins }
}

/** Whether two config documents differ in nothing a running generation could hold a copy of. */
const onlyLiveSettingsDiffer = <A>(options: { readonly before: A; readonly after: A; readonly catalog: ReadonlyArray<BuiltinPlugin> }) =>
  sameJson(withoutLiveSettings(options.before, options.catalog), withoutLiveSettings(options.after, options.catalog))

/**
 * The next configuration with every `restart` key kept at its running value, and what was held back. Applying a new
 * database path to a running process would split its state across two files; the change waits for a restart instead.
 */
const holdRestartKeys = (options: {
  /** What the process runs with (process-local overrides included). */
  readonly running: NotrecodeConfig
  /** The documents as last applied and as read now, before process-local overrides: only a real edit is reported. */
  readonly previous: NotrecodeConfig
  readonly next: NotrecodeConfig
}) => {
  const running = options.running
  const next = options.next
  const held = changedRuntimeKeys(options.previous, next).flatMap(key => {
    const setting = runtimeSettings[key]
    return setting?.apply === 'restart' && setting.restart !== undefined ? [{ key, reason: setting.restart.reason, hint: setting.restart.hint }] : []
  })
  const keep = new Set(held.map(each => each.key))
  const config: NotrecodeConfig = {
    ...next,
    dataDir: keep.has('dataDir') ? running.dataDir : next.dataDir,
    sqlite: keep.has('sqlite') || keep.has('dataDir') ? running.sqlite : next.sqlite,
    participant: keep.has('participant') ? running.participant : next.participant,
    storage: keep.has('storage') ? running.storage : next.storage,
    planCacheCapacity: running.planCacheCapacity,
    plugins: {
      ...next.plugins,
      load: running.plugins.load,
      probation: keep.has('plugins.probation') ? running.plugins.probation : next.plugins.probation,
      isolationNetwork: keep.has('plugins.isolationNetwork') ? running.plugins.isolationNetwork : next.plugins.isolationNetwork,
      historyDirectory: running.plugins.historyDirectory,
    },
  }
  return { config, held }
}

/** How the runtime turns documents into a live configuration: key lookup, diffs, and the restart-only hold. */
export class LiveConfigRules {
  static readonly resolver = makeResolver
  static readonly holdReads = holdReads
  static readonly copySettings = copySettings
  static readonly changedRuntimeKeys = changedRuntimeKeys
  static readonly changedBuiltins = changedBuiltins
  static readonly onlyLiveSettingsDiffer = onlyLiveSettingsDiffer
  static readonly holdRestartKeys = holdRestartKeys
}
