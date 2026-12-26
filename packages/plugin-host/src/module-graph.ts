import { checkoutOf } from '@notrecode/kernel/checkout'
import { Effect, FileSystem, Option, Path, Schema, Scope } from 'effect'
import type * as Vite from 'vite'
import { ImportTree } from './closure.ts'

/**
 * The module loader one source directory needs but this process cannot provide: Vite is not installed, or it refused the
 * directory. The message carries the recovery step, since it is what a reload reports as `Kept`.
 */
export class ModuleGraphFailed extends Schema.TaggedError<ModuleGraphFailed>()('ModuleGraphFailed', {
  reason: Schema.String,
  hint: Schema.String,
}) {
  override get message() {
    return `${this.reason}. ${this.hint}`
  }
}

/** What a plugin file's module may hold, whichever loader read it; the host decides which export is a plugin. */
export interface PluginModuleLike {
  readonly default?: unknown
  readonly check?: unknown
  readonly isolated?: unknown
  // oxlint-disable-next-line antislop/no-unsafe-dictionary-type -- a dynamic import's namespace: the host checks every export it reads (isPlugin, isCheck, a loader)
  readonly [name: string]: unknown
}

/** One source directory's modules: every import runs the file as it is on disk now, once its helpers are invalidated. */
export interface ModuleGraph {
  /** Imports one plugin file through the graph. The module is the file's current content, helpers included. */
  readonly import: (file: string) => Effect.Effect<PluginModuleLike, ModuleGraphFailed>
  /**
   * Drops every module this graph read, so the next import runs the files as they are on disk now instead of the ones it
   * loaded the first time. Called before importing a plugin whose content or graph changed; the host only re-imports
   * those, so a plugin that did not change keeps the module it was loaded from.
   */
  readonly invalidate: Effect.Effect<void>
}

export interface ModuleGraphOptions {
  /** The plugin source directory Vite serves: a plugin file's relative imports resolve inside it. */
  readonly root: string
  /** Where Vite keeps its transform cache; never inside the source directory a person edits. */
  readonly cacheDir: string
  /**
   * Runs an installed package's JavaScript (`effect`) through Node's own loader, so the graph shares it with the process.
   * `notre serve --hot` sets it. Vite leaves only JavaScript files to Node (`canExternalizeFile`, Vite 8): a workspace
   * package's TypeScript, the package under `root` imported by its own name included, is a copy of this graph's.
   */
  readonly externalPackages?: boolean
  /**
   * The revision these modules come from, asked at each load; none reads the disk. A plugin imports part of its code long
   * after it was loaded, when an update may have changed or removed those files.
   */
  readonly revision?: (() => ModuleRevision | undefined) | undefined
  /** The Vite to load with (`loadVite`). Default: the one Node finds from this package, which a bundle may not have. */
  readonly vite?: ViteModule | undefined
}

/** The two entry points of Vite a graph needs. */
export type ViteModule = Pick<typeof Vite, 'createServer' | 'createServerModuleRunner'>

/** This process can reach no Vite, so plugin files load without following their imports; the hint is the one next step. */
export class ViteMissing extends Schema.TaggedError<ViteMissing>()('ViteMissing', { reason: Schema.String, hint: Schema.String }) {}

const isVite = (found: Partial<ViteModule>): found is ViteModule =>
  typeof found.createServer === 'function' && typeof found.createServerModuleRunner === 'function'

/** The Vite an import gives, or none when it fails or has no module runner. */
const viteFrom = (load: () => Promise<Partial<ViteModule>>) => Effect.tryPromise(load).pipe(Effect.option, Effect.map(Option.filter(isVite)))

/** What Vite's own manifest says about its entry. */
const ViteManifest = Schema.fromJsonString(Schema.Struct({ exports: Schema.Struct({ '.': Schema.String }) }))

const missing = "plugins.imports is 'closure', but this notre has no Vite, so it loads plugin files as 'file' does: a changed import needs a restart"

/**
 * The Vite plugin files load through. No bundle carries it (`tooling/build-externals.ts`), but a bundle built in a
 * checkout runs from inside it, where this package's own copy is installed: it is taken from there. One that is too old to
 * have a module runner counts as none.
 */
export const loadVite: Effect.Effect<ViteModule, ViteMissing, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const own = yield* viteFrom(() => import('vite'))
  if (Option.isSome(own)) return own.value
  const checkout = yield* checkoutOf(import.meta.url)
  if (checkout === null) return yield* new ViteMissing({ reason: missing, hint: 'Run `notre config set plugins.imports file` to keep it that way.' })
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(checkout, 'packages/plugin-host/node_modules/vite')
  const installed = yield* fs.readFileString(path.join(directory, 'package.json')).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ViteManifest)),
    Effect.flatMap(manifest => path.toFileUrl(path.join(directory, manifest.exports['.']))),
    Effect.map(url => url.href),
    Effect.option,
    Effect.flatMap(Option.match({ onNone: () => Effect.succeed(Option.none<ViteModule>()), onSome: href => viteFrom(() => import(href)) })),
  )
  if (Option.isSome(installed)) return installed.value

  return yield* new ViteMissing({ reason: missing, hint: `Run \`pnpm install\` in ${checkout}, then restart notre.` })
}).pipe(Effect.withSpan('vite find'))

/** One revision of the files a graph loads (`SourceRevision` in `@notrecode/host/source-revision`). */
export interface ModuleRevision {
  readonly has: (file: string) => boolean
  readonly textOf: (file: string) => string
}

/** Vite's own resolver and loader ask the disk; this one answers first for every file the revision holds. */
const fromRevision = (revision: () => ModuleRevision | undefined) => ({
  name: 'notrecode:revision',
  enforce: 'pre' as const,
  resolveId: (specifier: string, importer: string | undefined) => {
    const from = revision()
    if (from === undefined) return null
    // The entry itself, which the revision may hold after the file left the disk.
    if (importer === undefined) return from.has(specifier) ? specifier : null
    if (!/^\.{1,2}\//u.test(specifier)) return null
    const file = (name: string) => decodeURIComponent(new URL(name, `file://${encodeURI(importer)}`).pathname)

    return ImportTree.candidates(specifier).map(file).find(from.has) ?? null
  },
  load: (id: string) => {
    const from = revision()

    return from?.has(id) === true ? from.textOf(id) : null
  },
})

/**
 * `plugins.imports: 'closure'`: plugin files loaded through Vite's server-side module runner, so a plugin's relative
 * imports are re-read when they change. Node never unloads an ES module, so under the plain loader the same edit leaves
 * the plugin answering from the helper it imported first; Vite owns that graph and can drop a module, which is the only
 * reason it is here — Node's own `${url}?v=` cache-busting cannot reach a file a plugin imports by relative path.
 *
 * Loaded through a dynamic `import('vite')` that only runs when the setting asks for it (`tooling/build-externals.ts`
 * keeps Vite out of every bundle), so a process on the plain loader pays nothing. Invalidation is explicit and
 * deterministic — the host hashes the graph, and the loader drops the modules whose content moved before importing, so
 * no watcher or save debounce decides when a version lands.
 */
export const makeModuleGraph = Effect.fn('module graph make')(function* (
  options: ModuleGraphOptions,
): Effect.fn.Return<ModuleGraph, ModuleGraphFailed, Scope.Scope> {
  const shared = {
    root: options.root,
    // A `vite.config` beside plugin files is that project's own build: it must not change how its plugin loads here.
    configFile: false as const,
    cacheDir: options.cacheDir,
    appType: 'custom' as const,
    logLevel: 'silent' as const,
    // The host already watches every source, and its hash decides what reloads: a second watcher would only race it.
    // No browser connects to this Vite: without `ws: false` it listens on port 24678 of every network interface.
    server: { middlewareMode: true, watch: null, ws: false as const },
  }
  const plugins = options.revision === undefined ? [] : [fromRevision(options.revision)]
  const configuration = options.externalPackages === true ? { ...shared, plugins, ssr: { external: true as const } } : { ...shared, plugins }
  const vite: ViteModule =
    options.vite ??
    (yield* Effect.tryPromise({
      try: () => import('vite'),
      catch: failure =>
        new ModuleGraphFailed({
          reason: `plugins.imports is 'closure', which loads plugin files through Vite, and Vite could not be imported: ${failure instanceof Error ? failure.message : String(failure)}`,
          hint: "Install the workspace dependencies (`pnpm install`) and run notrecode from its checkout, or set plugins.imports to 'file'.",
        }),
    }))
  const server = yield* Effect.tryPromise({
    try: () => vite.createServer(configuration),
    catch: failure =>
      new ModuleGraphFailed({
        reason: `Vite could not serve the plugin directory ${options.root}: ${failure instanceof Error ? failure.message : String(failure)}`,
        hint: "Fix what Vite refused (often a permission), or set plugins.imports to 'file'.",
      }),
  })
  yield* Effect.addFinalizer(() => Effect.promise(() => server.close()).pipe(Effect.ignore))

  const runner = vite.createServerModuleRunner(server.environments.ssr)
  const modules = server.environments.ssr.moduleGraph
  return {
    import: (file: string) =>
      Effect.tryPromise({
        try: () => runner.import<PluginModuleLike>(file),
        catch: failure =>
          new ModuleGraphFailed({
            reason: `${file} could not be loaded through Vite's module runner: ${failure instanceof Error ? failure.message : String(failure)}`,
            hint: 'Fix that file and save it again; the plugins serving now keep serving until it loads.',
          }),
      }),
    invalidate: Effect.sync(() => modules.invalidateAll()),
  } satisfies ModuleGraph
})
