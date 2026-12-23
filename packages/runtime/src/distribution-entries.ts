import { Effect, Path, Schema } from 'effect'
import distributionFile from '../distribution.json' with { type: 'json' }
import { builtin } from './builtin.ts'
import { distributionProfile } from './config.ts'
import type { BuiltinPlugin } from './builtins.ts'
import { distributionDirectories } from './distribution-directories.ts'
import { bundledDistribution, type BundledEntryModule, type EntryModule } from './distribution-bundle.ts'
import { buildPluginIndex, type PluginIndex, type PluginIndexProfile, type PluginIndexSource } from './plugin-index.ts'
import { loadPluginIndex } from './plugin-index-cache.ts'
import { loadPluginEffect } from './plugin-load.ts'

/**
 * The built-in entries the distribution's plugin packages carry (`./builtin`), found through the plugin index
 * (tooling/composition/README.md, how a surface composes) instead of a table the runtime imports: a release build embeds the
 * entry chunks (`distribution-bundle.ts`), a source run indexes the checkout's `plugins/`, or the plugin packages
 * installed beside this one, and imports each entry module by file URL. The runtime names no plugin package, so it depends on none.
 */

const Distribution = Schema.Struct({ packages: Schema.Array(Schema.String) })
const distributionPackages = Schema.decodeUnknownSync(Distribution)(distributionFile).packages

/**
 * The built-in ids the distribution's default profile names, in order. A distribution is data: the plugin packages a
 * build ships, plus a default profile in the format `notre --profile` reads. The runtime and the plugin packages declare
 * the entries; that profile selects them.
 */
export const distributedBuiltinIds = Object.keys(distributionProfile.document.config?.plugins?.builtin ?? {})

/**
 * The sources a source run indexes: the folders that hold the plugin packages the distribution ships. A directory, not a
 * URL: a DOM test environment (happy-dom) hands out a URL that Node's file URL reader refuses.
 */
const distributionSources = Effect.fn('distribution sources')(function* () {
  const directories = yield* distributionDirectories(import.meta.dirname)

  return directories.map((directory): PluginIndexSource => ({ kind: 'distribution', directory, packages: distributionPackages }))
})

/** Every id the distribution names counts as enabled here: the catalogue declares every entry, on or off. */
const catalogueProfile = (ids: ReadonlyArray<string>): PluginIndexProfile => ({
  name: 'distribution',
  layers: [Object.fromEntries(ids.map(id => [id, {}]))],
})

/* oxlint-disable antislop/no-unknown-parameters, antislop/no-known-value-widening, antislop/no-unsafe-dictionary-type --
   the boundary of a module imported by path: its exports have no static type, so each is narrowed here before use. */

type EntryDeclaration = Parameters<typeof builtin>[0]

/** A built-in entry as a package declares it (`builtin.ts`): an id, a description, a config Schema and a load. */
const isEntryDeclaration = (value: unknown): value is EntryDeclaration =>
  typeof value === 'object' &&
  value !== null &&
  'id' in value &&
  typeof value.id === 'string' &&
  'description' in value &&
  typeof value.description === 'string' &&
  'config' in value &&
  Schema.isSchema(value.config) &&
  (('load' in value && typeof value.load === 'function') || ('plugins' in value && typeof value.plugins === 'function'))

const entriesOf = (module: EntryModule, named: ReadonlySet<string>): ReadonlyArray<BuiltinPlugin> =>
  Object.values(module).flatMap(value => (isEntryDeclaration(value) && named.has(value.id) ? [builtin(value)] : []))

/* oxlint-enable antislop/no-unknown-parameters, antislop/no-known-value-widening, antislop/no-unsafe-dictionary-type */

/**
 * The entry files of a source run: each indexed package with a `./builtin`, as its index row resolves it. `--hot` watches
 * the same files (`hot-plugins.ts`).
 */
export const distributionEntryFiles = Effect.fn('distribution entry files')(function* (options: {
  readonly home: string | undefined
  readonly ids: ReadonlyArray<string>
}) {
  const profile = catalogueProfile(options.ids)
  const sources = yield* distributionSources()
  const index: PluginIndex =
    options.home === undefined
      ? yield* buildPluginIndex({ profile, sources })
      : (yield* loadPluginIndex({ where: { home: options.home, project: null, buildId: 'source' }, profile, sources })).index

  return index.plugins.flatMap(row => (row.entryPath === undefined ? [] : [{ package: row.package ?? row.id, entryPath: row.entryPath }]))
})

/** The entry modules of a source run, each imported by file URL. */
const indexedModules = Effect.fn('distribution entries index')(function* (options: { readonly home: string | undefined; readonly ids: ReadonlyArray<string> }) {
  const path = yield* Path.Path
  const files = yield* distributionEntryFiles(options)

  return yield* Effect.forEach(files, file =>
    Effect.map(path.toFileUrl(file.entryPath), (url): BundledEntryModule => ({
      package: file.package,
      load: (): Promise<EntryModule> => import(url.href),
    })),
  )
})

/** One catalogue per process: the distribution a process runs from does not change under it (`--hot` swaps loads, not entries). */
const loaded = new Map<string, ReadonlyArray<BuiltinPlugin>>()

/**
 * The entries the distribution's packages carry whose ids `ids` names. A package whose entry cannot be imported is left
 * out with a warning: a build that lost a package still boots the rest (golden rule 1), and `plugins.list` reports what
 * the profile names but nothing serves. `home` keeps the index between boots (`plugin-index-cache.ts`).
 */
export const carriedBuiltins = Effect.fn('distribution entries load')(function* (options: { readonly home?: string; readonly ids: ReadonlyArray<string> }) {
  const key = options.ids.join(',')
  const cached = loaded.get(key)
  if (cached !== undefined) return cached
  const modules =
    bundledDistribution ??
    (yield* indexedModules({ home: options.home, ids: options.ids }).pipe(
      Effect.catch(cause => Effect.as(Effect.logWarning('the distribution plugin packages could not be indexed; booting the runtime entries only', cause), [])),
    ))
  const named = new Set(options.ids)
  const imported = yield* Effect.forEach(
    modules,
    module =>
      loadPluginEffect(module.package, module.load).pipe(
        Effect.map(exports => entriesOf(exports, named)),
        Effect.catch(missing => Effect.as(Effect.logWarning(`${missing.message}; its built-in entries are left out (${missing.hint})`), [])),
      ),
    { concurrency: 16 },
  )
  const entries = imported.flat()
  loaded.set(key, entries)

  return entries
})
