import type { PluginSource } from '@notrecode/plugin-host'
import { Array, Effect, FileSystem, Option, Path, Record, Schema, type Types } from 'effect'
import type { NotrecodeConfig } from './config.ts'
import { PluginManifest, requiredPlugins } from './manifest.ts'
import { loadPluginEffect } from './plugin-load.ts'

/**
 * The plugin index of one profile (tooling/composition/README.md, how a surface composes): every plugin the profile enables,
 * resolved through the sources in the boot's own order, with what a surface needs to list it without loading it. Built
 * from `package.json#notrecode` (or `notrecode.plugin.json`); the entry module is imported only to describe its config.
 */

const PluginIndexSourceKind = Schema.Literals(['distribution', 'installed', 'directory'])
type PluginIndexSourceKind = typeof PluginIndexSourceKind.Type

export interface PluginIndexSource {
  readonly kind: PluginIndexSourceKind
  /** One plugin package directory, or a directory of them. */
  readonly directory: string
  /** Only these package names (the distribution's `packages`); omitted, every package found. */
  readonly packages?: ReadonlyArray<string>
}

const PluginIndexSurface = Schema.Literals(['cli', 'tui', 'web', 'server'])
type PluginIndexSurface = typeof PluginIndexSurface.Type

const PluginIndexRow = Schema.Struct({
  id: Schema.String,
  package: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  source: PluginIndexSourceKind,
  directory: Schema.String,
  manifest: PluginManifest,
  /** The absolute file `entries.builtin` resolves to through the package's `exports`. */
  entryPath: Schema.optionalKey(Schema.String),
  /** The HTTP routes the manifest declares (`notrecode.mounts`), each with the absolute file its module resolves to. */
  mounts: Schema.Array(Schema.Struct({ prefix: Schema.String, path: Schema.String })),
  /** The absolute file the module of `notrecode.peerClient` resolves to. */
  peerClientPath: Schema.optionalKey(Schema.String),
  configJsonSchema: Schema.optionalKey(Schema.Json),
  operationIds: Schema.Array(Schema.String),
  surfaces: Schema.Array(PluginIndexSurface),
})
type PluginIndexRow = typeof PluginIndexRow.Type

/** A plugin the profile enables, or an enabled plugin requires, that no source holds. */
const PluginIndexMissing = Schema.Struct({
  id: Schema.String,
  requiredBy: Schema.Array(Schema.String),
  hint: Schema.String,
})

/** A package a source holds whose manifest or entry cannot be read. */
const PluginIndexInvalid = Schema.Struct({
  directory: Schema.String,
  problem: Schema.String,
  hint: Schema.String,
})
type PluginIndexInvalid = typeof PluginIndexInvalid.Type

export const PluginIndex = Schema.Struct({
  profile: Schema.String,
  /** Ordered by `requires.plugins`; plugins that do not depend on each other keep the profile's order. */
  plugins: Schema.Array(PluginIndexRow),
  missing: Schema.Array(PluginIndexMissing),
  invalid: Schema.Array(PluginIndexInvalid),
})
export type PluginIndex = typeof PluginIndex.Type

/** One profile layer's plugin switches, as `plugins.builtin` writes them. */
type PluginIndexLayer = Readonly<globalThis.Record<string, { readonly enabled?: boolean | undefined }>>

/** A profile as the index reads it: its name and its layers, distribution default first, project overlay last. */
export interface PluginIndexProfile {
  readonly name: string
  readonly layers: ReadonlyArray<PluginIndexLayer>
}

/**
 * The ids a profile enables, in the order they are first named: an id any layer names is in, unless the last layer that
 * sets its `enabled` sets it `false`.
 */
export const enabledPluginIds = (profile: PluginIndexProfile): ReadonlyArray<string> => {
  const named = [...new Set(profile.layers.flatMap(layer => Object.keys(layer)))]
  return named.filter(id => profile.layers.reduce((enabled, layer) => layer[id]?.enabled ?? enabled, true))
}

const isInstalledSource = (source: PluginSource) => source.name.startsWith('installed-')

const dedupeSources = (sources: ReadonlyArray<PluginSource>) =>
  sources.filter((source, index) => sources.findIndex(other => other.directory === source.directory) === index)

/** The plugin sources a boot reads, in the one order the plugin host and the index share. */
export class PluginSources {
  static readonly dedupe = dedupeSources

  /**
   * Installation sources, then the installed plugins the merged config enables (a trusted project may disable one), then
   * the project's own directories.
   */
  static readonly candidates = (options: {
    readonly merged: Pick<NotrecodeConfig, 'plugins'>
    readonly installation: Pick<NotrecodeConfig, 'plugins'>
    readonly projectSources: ReadonlyArray<PluginSource>
  }) =>
    dedupeSources([
      ...options.installation.plugins.sources.filter(source => !isInstalledSource(source)),
      ...options.merged.plugins.sources.filter(isInstalledSource),
      ...options.projectSources,
    ])

  static readonly installedIds = (sources: ReadonlyArray<PluginSource>) =>
    sources.filter(isInstalledSource).map(source => source.name.slice('installed-'.length))
}

export const PackageExports = Schema.Union([
  Schema.String,
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)])),
])

const PackageJson = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  exports: Schema.optionalKey(PackageExports),
  notrecode: Schema.optionalKey(PluginManifest),
})
type PackageJson = typeof PackageJson.Type

const decodePackageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PackageJson))
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginManifest))

/** What an index source holds for one package directory, before the profile picks. */
type Found = Omit<PluginIndexRow, 'configJsonSchema'>

/** `./builtin` → the file the package's `exports` map it to, preferring `import`, then `default`. */
export const exportTarget = (exports: PackageJson['exports'], subpath: string): string | undefined => {
  if (exports === undefined || typeof exports === 'string') return subpath === '.' && typeof exports === 'string' ? exports : undefined
  const target = exports[subpath]
  if (target === undefined || typeof target === 'string') return target
  return target['import'] ?? target['default']
}

const surfacesOf = (manifest: PluginManifest): ReadonlyArray<PluginIndexSurface> => [
  ...((manifest.cli ?? []).length + (manifest.cliGroups ?? []).length + (manifest.cliGuide ?? []).length > 0 ? ['cli' as const] : []),
  ...(Array.isReadonlyArrayNonEmpty(manifest.tui ?? []) ? ['tui' as const] : []),
  ...(manifest.ui === undefined && manifest.web === undefined ? [] : ['web' as const]),
  ...((manifest.serves ?? []).length + (manifest.mounts ?? []).length > 0 ? ['server' as const] : []),
]

const operationIdsOf = (manifest: PluginManifest): ReadonlyArray<string> =>
  [
    ...new Set([
      ...(manifest.capabilities?.operations ?? []),
      ...(manifest.cli ?? []).flatMap(command => command.operations),
      ...(manifest.tui ?? []).flatMap(screen => screen.operations),
      ...(manifest.serves ?? []).map(serve => serve.operation),
    ]),
  ].sort()

/** The subpath a package's built-in entry lives at when its manifest names none (`entries.builtin`). */
const builtinSubpath = './builtin'

/**
 * A package that exports `./builtin` and declares no manifest is still a plugin: its id is its short name
 * (`@notrecode/drop` → `drop`), the convention its entry module is named by.
 */
const conventionalManifest = (packageJson: PackageJson): Option.Option<PluginManifest> =>
  packageJson.name === undefined || exportTarget(packageJson.exports, builtinSubpath) === undefined
    ? Option.none()
    : Option.some({ id: packageJson.name.replace(/^.*\//u, '') })

const reinstallHint = (directory: string) =>
  `Reinstall the plugin in ${directory} (notre plugins add <its source>) or remove it (notre plugins remove <its id>), then run notre doctor.`

/** One package directory: its own `notrecode.plugin.json`, else the `notrecode` field of its `package.json`. */
const readPackage = Effect.fn('plugin index read package')(function* (options: { readonly kind: PluginIndexSourceKind; readonly directory: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const packageText = yield* fs.readFileString(path.join(options.directory, 'package.json')).pipe(Effect.option)
  const ownText = yield* fs.readFileString(path.join(options.directory, 'notrecode.plugin.json')).pipe(Effect.option)
  if (Option.isNone(packageText) && Option.isNone(ownText)) return Option.none<Found | PluginIndexInvalid>()
  const invalid = (problem: string) =>
    Option.some<Found | PluginIndexInvalid>({ directory: options.directory, problem, hint: reinstallHint(options.directory) })

  const packageJson = Option.isNone(packageText) ? Option.some<PackageJson>({}) : yield* decodePackageJson(packageText.value).pipe(Effect.option)
  if (Option.isNone(packageJson)) return invalid('its package.json is not a valid plugin package (the notrecode field does not match the manifest Schema)')
  const own = Option.isNone(ownText) ? Option.none<PluginManifest>() : yield* decodeManifest(ownText.value).pipe(Effect.option)
  if (Option.isSome(ownText) && Option.isNone(own)) return invalid('its notrecode.plugin.json does not match the manifest Schema')
  const conventional = conventionalManifest(packageJson.value)
  const manifest = Option.orElse(
    Option.orElse(own, () => Option.fromNullishOr(packageJson.value.notrecode)),
    () => conventional,
  )
  if (Option.isNone(manifest)) return Option.none<Found | PluginIndexInvalid>()

  const builtinExport =
    manifest.value.entries?.['builtin'] ?? (exportTarget(packageJson.value.exports, builtinSubpath) === undefined ? undefined : builtinSubpath)
  const builtinTarget = builtinExport === undefined ? undefined : exportTarget(packageJson.value.exports, builtinExport)
  if (builtinExport !== undefined && builtinTarget === undefined)
    return invalid(`its manifest names the builtin entry ${builtinExport}, which its package.json exports do not list`)

  const mounts = (manifest.value.mounts ?? []).map(mount => ({ ...mount, target: exportTarget(packageJson.value.exports, mount.module) }))
  const unresolved = mounts.find(mount => mount.target === undefined)
  if (unresolved !== undefined) return invalid(`its manifest serves ${unresolved.prefix} from ${unresolved.module}, which its package.json exports do not list`)

  const peerClient = manifest.value.peerClient
  const peerClientTarget = peerClient === undefined ? undefined : exportTarget(packageJson.value.exports, peerClient)
  if (peerClient !== undefined && peerClientTarget === undefined)
    return invalid(`its manifest names the peer client ${peerClient}, which its package.json exports do not list`)

  const version = manifest.value.version ?? packageJson.value.version
  const found: Types.Mutable<Found> = {
    id: manifest.value.id,
    source: options.kind,
    directory: options.directory,
    manifest: manifest.value,
    mounts: mounts.flatMap(({ prefix, target }) => (target === undefined ? [] : [{ prefix, path: path.resolve(options.directory, target) }])),
    operationIds: operationIdsOf(manifest.value),
    surfaces: surfacesOf(manifest.value),
  }
  if (packageJson.value.name !== undefined) found.package = packageJson.value.name
  if (version !== undefined) found.version = version
  if (peerClientTarget !== undefined) found.peerClientPath = path.resolve(options.directory, peerClientTarget)
  if (builtinTarget !== undefined) found.entryPath = path.resolve(options.directory, builtinTarget)
  return Option.some<Found | PluginIndexInvalid>(found)
})

const isInvalid = (read: Found | PluginIndexInvalid): read is PluginIndexInvalid => 'problem' in read

/** Every package a source holds: the directory itself when it is one, else each child directory. */
const readSource = Effect.fn('plugin index read source')(function* (source: PluginIndexSource) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const self = yield* readPackage({ kind: source.kind, directory: source.directory })
  const children = Option.isSome(self)
    ? []
    : yield* fs.readDirectory(source.directory).pipe(
        Effect.map(names => names.filter(name => !name.startsWith('.')).sort()),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
  const read = Option.isSome(self)
    ? [self.value]
    : (yield* Effect.forEach(children, name => readPackage({ kind: source.kind, directory: path.join(source.directory, name) }), { concurrency: 16 })).flatMap(
        each => (Option.isSome(each) ? [each.value] : []),
      )
  const wanted = source.packages === undefined ? undefined : new Set(source.packages)

  return read.filter(each => isInvalid(each) || wanted === undefined || (each.package !== undefined && wanted.has(each.package)))
})

/** The builtin entry's export, by the package-name convention: `@notrecode/drop` → `dropBuiltin`. */
const entryExportOf = (row: Found) =>
  `${(row.package ?? row.id).replace(/^.*\//u, '').replace(/-([a-z0-9])/gu, (_match, letter: string) => letter.toUpperCase())}Builtin`

const JsonObject = Schema.Record(Schema.String, Schema.Json)

/** What the index reads off a builtin entry export: its config Schema, when it declares one. */
interface BuiltinEntryModule {
  readonly config?: Schema.Top
}

/** The entry's config Schema as JSON Schema, read from its data module; the plugin module itself stays unloaded. */
const describeEntry = Effect.fn('plugin index describe entry')(function* (row: Found) {
  if (row.entryPath === undefined) return Option.none<Schema.Json>()
  const path = yield* Path.Path
  const url = yield* path.toFileUrl(row.entryPath)
  const module = yield* loadPluginEffect(
    row.package ?? row.id,
    (): Promise<Readonly<globalThis.Record<string, BuiltinEntryModule | undefined>>> => import(url.href),
  )
  const config = module[entryExportOf(row)]?.config
  if (!Schema.isSchema(config)) return Option.none<Schema.Json>()
  const document = Schema.toJsonSchemaDocument(config)
  const definitions = Record.isEmptyRecord(document.definitions) ? {} : { $defs: document.definitions }

  return Option.some<Schema.Json>(Schema.decodeUnknownSync(JsonObject)({ ...document.schema, ...definitions }))
})

/** An entry's row, and why its entry could not be read when it could not. */
interface Described {
  readonly row: PluginIndexRow
  readonly unreadable: ReadonlyArray<PluginIndexInvalid>
}

/** Ids in dependency order: each after what it requires; independent ones keep the order they came in. */
const inRequiresOrder = (rows: ReadonlyArray<Found>): ReadonlyArray<Found> => {
  const byId = new Map(rows.map(row => [row.id, row]))
  const placed = new Set<string>()
  const visiting = new Set<string>()
  const ordered: globalThis.Array<Found> = []
  const visit = (row: Found): void => {
    if (placed.has(row.id) || visiting.has(row.id)) return
    visiting.add(row.id)
    for (const required of requiredPlugins(row.manifest)) {
      const dependency = byId.get(required.id)
      if (dependency !== undefined) visit(dependency)
    }
    visiting.delete(row.id)
    placed.add(row.id)
    ordered.push(row)
  }
  rows.forEach(visit)
  return ordered
}

const missingHint = (id: string, requiredBy: ReadonlyArray<string>) =>
  Array.isReadonlyArrayEmpty(requiredBy)
    ? `No plugin source holds ${id}: install it with notre plugins add <its source>, or disable it with notre plugins disable ${id}.`
    : `${requiredBy.join(', ')} require${requiredBy.length === 1 ? 's' : ''} ${id}, which no plugin source holds: install it with notre plugins add <its source>, or turn ${requiredBy[0]} off with notre plugins disable ${requiredBy[0]}.`

/**
 * The index of one profile over `sources`, read in order (a later source's package replaces an earlier one with the same
 * id, so a project's copy wins over the distribution's). A plugin an enabled one requires is indexed too, as the boot
 * turns it on.
 */
export const buildPluginIndex = Effect.fn('plugin index build')(function* (options: {
  readonly profile: PluginIndexProfile
  readonly sources: ReadonlyArray<PluginIndexSource>
}) {
  const read = (yield* Effect.forEach(options.sources, readSource, { concurrency: 4 })).flat()
  const available = new Map<string, Found>()
  read.forEach(each => {
    if (!isInvalid(each)) available.set(each.id, each)
  })

  const picked = new Map<string, Found>()
  const missing = new Map<string, globalThis.Array<string>>()
  const pick = (id: string, requiredBy: string | undefined): void => {
    const found = available.get(id)
    if (found === undefined) {
      const requirers = missing.get(id) ?? []
      if (requiredBy !== undefined) requirers.push(requiredBy)
      missing.set(id, requirers)
      return
    }
    if (picked.has(id)) return
    picked.set(id, found)
    requiredPlugins(found.manifest).forEach(required => pick(required.id, id))
  }
  enabledPluginIds(options.profile).forEach(id => pick(id, undefined))

  // Side by side: each entry is its own import, and nothing one of them loads waits for another.
  const described = yield* Effect.forEach(
    inRequiresOrder([...picked.values()]),
    row =>
      describeEntry(row).pipe(
        Effect.map((schema): Described => ({ row: Option.isSome(schema) ? { ...row, configJsonSchema: schema.value } : row, unreadable: [] })),
        Effect.catch(cause =>
          Effect.succeed<Described>({
            row,
            unreadable: [{ directory: row.directory, problem: `its builtin entry could not be read: ${cause.message}`, hint: reinstallHint(row.directory) }],
          }),
        ),
      ),
    { concurrency: 'unbounded' },
  )

  return {
    profile: options.profile.name,
    plugins: described.map(each => each.row),
    missing: [...missing].map(([id, requiredBy]) => ({ id, requiredBy, hint: missingHint(id, requiredBy) })),
    invalid: [...read.filter(isInvalid), ...described.flatMap(each => each.unreadable)],
  } satisfies PluginIndex
})
