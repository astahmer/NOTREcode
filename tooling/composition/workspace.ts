import { Effect, FileSystem, Path, Schema } from 'effect'
import { type CompositionContext, type PluginPackage, type RuntimeAllowlist, RuntimeAllowlist as AllowlistSchema, type SourceFile } from './imports.ts'

/** A plugin's manifest, as this check needs it: the package name its imports are written with. */
const PluginManifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String }))

/** The CLI's own manifest: what it declares as a dev dependency is a test kit, never something `src/` may load. */
const CliManifest = Schema.fromJsonString(
  Schema.Struct({
    devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
)

/** One directory of sources, each path repository-relative: the imports of a file are all this check needs. */
const sourcesIn = Effect.fn('sources in')(function* (
  root: string,
  directory: string,
): Effect.fn.Return<ReadonlyArray<SourceFile>, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const absolute = path.join(root, directory)
  const names = (yield* fs.glob('**/*.ts', { root: absolute })).toSorted()
  return yield* Effect.forEach(names, name =>
    Effect.map(fs.readFileString(path.join(absolute, name)), text => ({ path: `${directory}/${name}`, text }) satisfies SourceFile),
  )
})

/** Every source of `apps/cli/src`: the client the distribution has to keep thin. */
const cliSources = (root: string) => sourcesIn(root, 'apps/cli/src')

/** Every source of `packages/runtime/src`: the core that assembles the built-ins. */
const runtimeSources = (root: string) => sourcesIn(root, 'packages/runtime/src')

/** One package's sources, split by the question a dependency classification asks: is it `src/` that names it, or the dev side. */
interface PackageSources {
  readonly src: ReadonlyArray<SourceFile>
  readonly other: ReadonlyArray<SourceFile>
}

/** Every `.ts` file of one package directory (`apps/cli`, `packages/runtime`), `src/` kept apart from the rest. */
const packageSources = (root: string, directory: string): Effect.Effect<PackageSources, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.map(sourcesIn(root, directory), files => ({
    src: files.filter(file => file.path.startsWith(`${directory}/src/`)),
    other: files.filter(file => !file.path.startsWith(`${directory}/src/`)),
  }))

/** Every plugin package of the workspace: `plugins/*`, by package name. A directory without a manifest is not a package. */
const pluginPackages = Effect.fn('plugin packages')(function* (
  root: string,
): Effect.fn.Return<ReadonlyArray<PluginPackage>, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directories = (yield* fs.readDirectory(path.join(root, 'plugins'))).toSorted()
  const packages = yield* Effect.forEach(directories, directory =>
    Effect.gen(function* () {
      const file = path.join(root, 'plugins', directory, 'package.json')
      if (!(yield* fs.exists(file))) return undefined
      const manifest = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(PluginManifest)))

      return { directory: `plugins/${directory}`, name: manifest.name } satisfies PluginPackage
    }),
  )

  return packages.filter((entry): entry is PluginPackage => entry !== undefined)
})

/** The packages `apps/cli` declares as dev dependencies: its test kit, which no `src/` module may import. */
const testKits = Effect.fn('test kits')(function* (root: string): Effect.fn.Return<ReadonlySet<string>, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const manifest = yield* fs.readFileString(path.join(root, 'apps/cli/package.json')).pipe(Effect.flatMap(Schema.decodeUnknownEffect(CliManifest)))

  return new Set(Object.keys(manifest.devDependencies ?? {}))
})

/** The workspace as this check reads it: the plugin packages, and the CLI's dev dependencies. */
const context = Effect.fn('composition context')(function* (root: string): Effect.fn.Return<CompositionContext, unknown, FileSystem.FileSystem | Path.Path> {
  const [plugins, kits] = yield* Effect.all([pluginPackages(root), testKits(root)])

  // A plugin the CLI's tests load (`@notrecode/storage-sqlite`) is still a plugin: its import elsewhere is runtime code.
  const pluginNames = new Set(plugins.map(plugin => plugin.name))
  return { plugins, testKits: new Set([...kits].filter(name => !pluginNames.has(name))) }
})

/** `tooling/composition/allow.json`: the reviewed runtime imports, and the distribution manifest they answer to. */
const allowlist = Effect.fn('composition allowlist')(function* (root: string): Effect.fn.Return<RuntimeAllowlist, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return yield* fs
    .readFileString(path.join(root, 'tooling/composition/allow.json'))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(AllowlistSchema))))
})

/** The composition workspace: what the inventory prints and the tree rules judge with. */
export class CompositionWorkspace {
  static readonly sources = cliSources
  static readonly runtimeSources = runtimeSources
  /** One package's whole source tree, `src/` apart from its tests and build scripts: what a dependency classification reads. */
  static readonly packageSources = packageSources
  static readonly packages = pluginPackages
  static readonly context = context
  static readonly allowlist = allowlist
}
