import { contribute } from '@notrecode/kernel/contribution'
import { type GenerationInfo, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import {
  Cause,
  Clock,
  Exit,
  type Duration,
  Effect,
  FiberMap,
  FileSystem,
  Latch,
  Option,
  Path,
  type PlatformError,
  PubSub,
  Random,
  Record,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect'
import { Host, type NetworkSandboxRefused, probeNetworkWrapper, refusedWrapper, resolveNetworkWrapper, unshareName } from '@notrecode/host'
import { ChildProcessSpawner } from 'effect/process'
import * as Digest from 'effect/crypto/Digest'
import { importClosure } from './closure.ts'
import { watchTree } from './watch-tree.ts'
import { type PluginEvent, pluginsForget, pluginsHistory, pluginsOutcomes, pluginsRevert, type ReloadOutcome, RevertUnavailable } from './contracts.ts'
import { loadVite, type ModuleGraph, makeModuleGraph, type PluginModuleLike, type ViteMissing, type ViteModule } from './module-graph.ts'
import { type BridgedCall, type CallAs, type IsolationSettings, makeIsolatedPlugin, type NetworkDenial } from './isolation/isolated-plugin.ts'
import { childFilesFor, isolationNode } from './isolation/child-files.ts'
import { BridgeFault, IsolatedSpec } from './isolation/protocol.ts'
import { makeDefectMeter } from './defect-meter.ts'
import {
  type EntryStatus,
  type FileHashes,
  type HistoryEntry,
  isPluginFile,
  makePluginHistory,
  type PluginSource,
  type PluginVersion,
  type ReadClosures,
  type Snapshot,
} from './history.ts'
import { type PluginApiChildModule, PluginApiShimFailed } from './plugin-api.ts'

export interface PluginHostOptions {
  readonly kernel: KernelShape
  /** Watched directories of `*.plugin.ts` modules, e.g. the installation's and the project's. Names must be unique. */
  readonly sources: ReadonlyArray<PluginSource>
  /** Where file contents (blobs) and the load history are kept. */
  readonly historyDirectory: string
  /** Entries the history keeps (default 200); older ones go with the blobs only they used. */
  readonly historyLimit?: number | undefined
  /** Plugins that never reload (contracts, defaults). */
  readonly base: ReadonlyArray<Plugin<unknown>>
  /** Apply the same setup services as the composition root gives its built-ins. */
  readonly servicesOf?: (plugin: Plugin<unknown>) => Plugin<unknown>
  /** A changed plugin version that throws `maxDefects` defects within `window` is reverted to its previous version. Off when omitted. */
  readonly probation?: { readonly window: Duration.Input; readonly maxDefects: number }
  /**
   * Which sources may load and be watched. Consulted before every reload and before a watcher starts; a source it
   * rejects is never read, hashed, watched or created. Default: every source is trusted. A failure counts as untrusted.
   */
  readonly sourceTrust?: (source: PluginSource) => Effect.Effect<boolean, unknown>
  /** Runs after `plugins.revert` served an older version, with the plugins it changed; a failure is logged, never the revert's. */
  readonly afterRevert?: (result: { readonly _tag: string; readonly plugins?: ReadonlyArray<string> | undefined }) => Effect.Effect<void, unknown>
  /**
   * Asked before a plugin file is imported: a returned reason refuses it (recorded as rejected in the history, nothing of
   * it runs); `undefined` admits it. A failure counts as a refusal. Default: every file is admitted.
   */
  readonly admit?: (file: string) => Effect.Effect<string | undefined, unknown>
  /** How long a module's `check` export may run before the version is kept out. Default 10 seconds. */
  readonly checkTimeout?: Duration.Input
  /** Coalesces the several events one editor save fires. Default 30 millis. */
  readonly debounce?: Duration.Input
  /**
   * Which files a plugin version is made of. `'file'` (default): a `*.plugin.ts` file's own content versions and reloads
   * it, and the files it imports by relative path stay the modules Node cached for the life of the process, so editing a
   * helper changes nothing until a restart. `'closure'`: every `.ts` file in a source is watched, a plugin is versioned by
   * its whole relative import graph, and each version loads through Vite's module runner so a helper edit answers on the
   * next call, in every plugin that imports it, as one generation. The history keeps the helpers of each version, so going
   * back runs the ones it had. Vite is loaded only when this is `'closure'` and a source holds a plugin file; a process
   * that can reach none loads them as `'file'` does and says so (`importsFallback`).
   */
  readonly imports?: 'file' | 'closure' | undefined
  /** Where `imports: 'closure'` gets Vite. Default: `loadVite`. */
  readonly vite?: Effect.Effect<ViteModule, ViteMissing> | undefined
  /** How plugin files that export `isolated` (installed, untrusted plugins) run: see the README's isolation section. */
  readonly isolation?: IsolationOptions
  /**
   * Loaders for plugin files that hold data instead of code: a file exporting `loader.export` (for example `polyglot`,
   * a plugin written in another language) is turned into a plugin by that loader. The host stamps its version with the
   * file hash and meters its contributions, like every hot plugin.
   */
  readonly loaders?: ReadonlyArray<ModuleLoader>
  /**
   * Runs once per plugin source directory before its files are imported: it writes the `node_modules` shims a plugin
   * file's bare imports (`@notrecode/kernel`, `effect`) resolve through, and answers what an isolated child imports to
   * register the same instances. A host without it resolves nothing, so a plugin file may import only its own files.
   */
  readonly prepareSource?: (directory: string) => Effect.Effect<ReadonlyArray<PluginApiChildModule>, PluginApiShimFailed, FileSystem.FileSystem | Path.Path>
  /**
   * What a plugin file declares beside its plugin, for the host that composes it (the runtime's notification kinds).
   * The host knows nothing of what it means: see `PluginDeclarations`.
   */
  readonly declarations?: PluginDeclarations
}

/**
 * A plugin file's declarations, read like a built-in entry's: a file that exports `export` (`notificationKinds`) beside
 * its plugin hands it to `accept` when it is imported, and the declarations of exactly the plugins a generation is built
 * from go to `compose` before the kernel builds it, so a setup that reads them (the inbox registering kinds) sees the
 * set it serves with; a rejected generation hands the set still serving back. An isolated or other-language plugin's
 * file is a shim holding data (M69): its export is read the same way, for the id that data names, and is the data its
 * manifest declared, since its own code never runs in this process.
 */
export interface PluginDeclarations {
  readonly export: string
  /** Checks one file's export for the plugin it defines; a refusal fails that load with the reason, like a bad export. */
  readonly accept: (request: { readonly key: string; readonly plugin: string; readonly value: unknown }) => Effect.Effect<unknown, { readonly reason: string }>
  /** The accepted declarations of every plugin the next generation serves, in load order. */
  readonly compose: (declared: ReadonlyArray<unknown>) => Effect.Effect<void>
  /**
   * Whose call each kernel call of an isolated plugin is, read against what `accept` kept for it (M73): a call that only
   * the plugin's own service may make (publishing the kinds it declared) runs as that service, never as its caller.
   * Absent, or answering `AsCaller`, the call is its caller's, as every call was before.
   */
  readonly bridged?: (request: {
    readonly plugin: string
    /** What `accept` returned for this plugin's file; `undefined` when it exports nothing. */
    readonly declared: unknown
    readonly operationId: string
    readonly input: Schema.Json
  }) => BridgedCall
}

/** Turns the data a plugin file exports under `export` into a plugin; see `PluginHostOptions.loaders`. */
export interface ModuleLoader {
  readonly export: string
  readonly load: (request: {
    /** `<source>/<file name>` */
    readonly key: string
    /** The plugin file: paths in `value` are relative to its directory. */
    readonly file: string
    /** Content hash of the file; a loader may use it to stamp what it builds. */
    readonly hash: string
    readonly value: unknown
    /**
     * Whose call each kernel call of the plugin it builds is (`PluginDeclarations.bridged`): a loader whose plugin runs
     * outside this process asks it before each call, and runs an `AsPlugin` one with `asPluginService`. Absent, every
     * call is its caller's.
     */
    readonly callAs?: CallAs
  }) => Effect.Effect<Plugin<unknown>, { readonly reason: string }>
}

export interface IsolationOptions {
  /** Node binary for isolated plugins. Default: the one running the host, or the `node` on `PATH` in a compiled binary. */
  readonly nodePath?: string
  /**
   * What every isolated child may read to import notrecode and Effect. Default: the installation root holding `effect`,
   * or the directory a compiled binary writes its child to.
   */
  readonly runtimeRoots?: ReadonlyArray<string>
  /**
   * Where a compiled binary writes the isolated child it carries (M73), since a `node` child cannot read the binary's
   * embedded files: the installation's data directory. Absent, a binary cannot start an isolated plugin.
   */
  readonly childDirectory?: string
  /** Default 30 seconds per phase call. */
  readonly callTimeout?: Duration.Input
  /** How long the child may take to import and set up. Default 15 seconds. */
  readonly readyTimeout?: Duration.Input
  /** Heap cap per child. Default 512. */
  readonly maxMemoryMb?: number
  /** Resolves a granted `secret:ALIAS`; without it no secret resolves for an isolated plugin. */
  readonly resolveSecret?: (ref: string) => Effect.Effect<string, unknown>
  /** A plugin's own config, for `PluginControl.settingsOf` in the child. */
  readonly settingsOf?: (id: string) => Effect.Effect<Schema.Json | undefined, unknown>
  /** How children not granted `net` lose the network; see the README's isolation section. */
  readonly network?: IsolationNetwork
}

export interface IsolationNetwork {
  /** Command prefix that denies the network to the command after it. Absent or null: `denyNetworkWrapper` for this platform. */
  readonly denyWrapper?: ReadonlyArray<string> | null
  /** With no wrapper available, run plugins not granted `net` with the network anyway. Default false: they are refused. */
  readonly allowUnenforced?: boolean
}

class PluginLoadFailed extends Schema.TaggedError<PluginLoadFailed>()('PluginLoadFailed', {
  reason: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Fix the plugin file the reason names and save it: the host loads it again on the next file event.')),
  ),
}) {}

interface LoadedPlugin {
  /** `<source>/<file name>` */
  readonly key: string
  readonly hash: string
  /** What its version is named after: the file's own hash, or its import graph's hash with `imports: 'closure'`. */
  readonly identity: string
  /** Version-stamped and defect-metered. */
  readonly plugin: Plugin<unknown>
  /** `id@version`, the key defects are counted under. */
  readonly owner: string
  readonly check: Option.Option<Effect.Effect<unknown, unknown>>
  /** What `PluginHostOptions.declarations` accepted from the file, if it declared anything. */
  readonly declared?: unknown
}

interface Serving {
  readonly entry: HistoryEntry
  readonly plugins: ReadonlyArray<LoadedPlugin>
}

interface Settle {
  readonly status: EntryStatus
  readonly reason?: string
  readonly refused?: FileHashes
}

/** The served version a changed plugin replaced, which a probation goes back to. */
type Previous = Option.Option<{ readonly hash: string; readonly identity: string | undefined }>

/** `a`, `a and b`, `a, b and c`. */
const listed = (names: ReadonlyArray<string>) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`)

const isPlugin = (value: unknown): value is Plugin<unknown> =>
  typeof value === 'object' &&
  value !== null &&
  'id' in value &&
  typeof value.id === 'string' &&
  'version' in value &&
  typeof value.version === 'string' &&
  'setup' in value &&
  Effect.isEffect(value.setup)

/** Process-wide, so two hosts in one process (a test simulating a restart) never share a cached module URL. */
let importCount = 0

const isCheck = (value: unknown): value is Effect.Effect<unknown, unknown> => Effect.isEffect(value)

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const reasonOf = (error: PluginLoadFailed | PlatformError.PlatformError | Schema.SchemaError) =>
  error._tag === 'PluginLoadFailed' ? error.reason : error.message

const hotChanges = (info: GenerationInfo, systemId: string) =>
  [...info.changes.added, ...info.changes.changed, ...info.changes.removed].filter(id => id !== systemId)

/**
 * Hot plugin loading with a safety net. Every attempt is recorded by content hash, so any version that once served
 * can be served again: in-process from the modules still in memory, or after a restart by restoring its files.
 * Only changed files are imported; a changed plugin is on probation, and its own defects (never another plugin's)
 * revert it alone to its previous version.
 */
export const makePluginHost = Effect.fn('plugin host make')(function* (options: PluginHostOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = new Set(options.sources.map(source => source.name))
  if (names.size !== options.sources.length || [...names].some(name => name === '' || name.includes('/')))
    return yield* Effect.die(
      new PluginLoadFailed({ reason: 'plugin sources need unique names without "/"', hint: 'Give every plugin source its own name, without a "/".' }),
    )
  /** The sources the caller offers; the trusted subset is what loads and is watched. */
  const candidates = yield* Ref.make<ReadonlyArray<PluginSource>>(options.sources)
  const trustOf = options.sourceTrust ?? (() => Effect.succeed(true))
  const evaluate = Effect.gen(function* () {
    const all = yield* Ref.get(candidates)
    const flags = yield* Effect.forEach(all, source => trustOf(source).pipe(Effect.catchCause(() => Effect.succeed(false))), {
      concurrency: 'unbounded',
    })

    return all.filter((_, index) => flags[index] === true)
  })
  const active = yield* evaluate
  /**
   * `plugins.imports: 'closure'`: a plugin is its whole relative import graph, loaded through Vite. Turned off for the life
   * of the process when the first plugin file is there to load and no Vite is (`settleImports`).
   */
  let followsImports = options.imports === 'closure'
  let vite: ViteModule | undefined
  let importsFallback: ViteMissing | undefined
  const encoder = new TextEncoder()
  const digest = yield* Digest.Digest
  /** One reading of plugin files' graphs. It keeps what it read, so ten plugins on a helper read it once. */
  const readGraphs = () => {
    const texts = new Map<string, Option.Option<string>>()
    const hashes = new Map<string, string>()
    const read = (file: string) =>
      Effect.suspend(() => {
        const known = texts.get(file)
        return known === undefined
          ? Effect.tap(Effect.option(fs.readFileString(file)), text => Effect.sync(() => texts.set(file, text)))
          : Effect.succeed(known)
      }).pipe(Effect.flatMap(text => Effect.fromOption(text)))
    const hash = (text: string) =>
      Effect.suspend(() => {
        const known = hashes.get(text)
        return known === undefined
          ? Effect.tap(digest.digestHex(Digest.sha256, encoder.encode(text)), made => Effect.sync(() => hashes.set(text, made)))
          : Effect.succeed(known)
      })

    return (entry: string, text?: string) =>
      importClosure({
        entry,
        read: file => (file === entry && text !== undefined ? Effect.succeed(text) : read(file)),
        hash,
        list: directory => fs.readDirectory(directory, { recursive: true }),
      }).pipe(
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => undefined),
      )
  }
  /** The plain loader versions a plugin by its own content, which the history hashes already. */
  const readClosures: ReadClosures = () => (followsImports ? readGraphs() : undefined)
  const history = yield* makePluginHistory({ root: options.historyDirectory, sources: active, limit: options.historyLimit, readClosures })
  const kernel = options.kernel
  /** The plugins that never reload; `reconfigure` replaces them (a built-in enabled, disabled or configured). */
  let base = options.base
  const meter = yield* makeDefectMeter
  const lock = yield* Semaphore.make(1)
  const debounce = options.debounce ?? '30 millis'
  const serving = yield* Ref.make<Option.Option<Serving>>(Option.none())
  /** Imported modules by `key@hash`, those that run from the history apart. Node never unloads them, so serving one again costs no import. */
  const cache = new Map<string, LoadedPlugin>()
  /** Source directories whose plugin API shims are written, so a reload prepares a directory once. */
  const prepared = new Set<string>()
  /**
   * One Vite module graph per source directory, created the first time `imports: 'closure'` loads a plugin there. The
   * graphs open servers, so they share one scope that closes with the host: a reload, a revert or a probation revert
   * holds no scope of its own, and a TUI or a serve that exits takes its dev servers with it.
   */
  const moduleGraphs = new Map<string, ModuleGraph>()
  const graphScope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(graphScope, Exit.void))
  const graphFor = (directory: string): Effect.Effect<ModuleGraph, PluginLoadFailed> =>
    Effect.gen(function* () {
      const existing = moduleGraphs.get(directory)
      if (existing !== undefined) return existing
      const graph = yield* makeModuleGraph({
        root: directory,
        cacheDir: path.join(options.historyDirectory, 'vite', path.basename(directory)),
        vite,
      }).pipe(
        Effect.provideService(Scope.Scope, graphScope),
        Effect.mapError(error => new PluginLoadFailed({ reason: error.message })),
      )

      moduleGraphs.set(directory, graph)
      return graph
    })
  /** Helper files outside every source that the plugins on disk import: `watch` follows them beside the sources. */
  const outside = yield* SubscriptionRef.make<ReadonlyArray<string>>([])
  /**
   * One plugin version as the history kept it, in a graph of its own: its helpers may differ from the ones on disk that
   * other plugins run, and a late `import()` in it must find its own too.
   */
  const importStored = (file: string, texts: ReadonlyMap<string, string>) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(graphScope)
      const revision = { has: (name: string) => texts.has(name), textOf: (name: string) => texts.get(name) ?? '' }
      const root = path.dirname(file)
      return yield* makeModuleGraph({ root, cacheDir: path.join(options.historyDirectory, 'vite', path.basename(root)), revision: () => revision, vite }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.flatMap(graph => graph.import(file)),
        Effect.mapError(error => new PluginLoadFailed({ reason: error.message })),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      )
    })
  /**
   * One plugin file as the history kept it, without Vite: Node resolves a module's imports from where its file lies, so
   * the text lies beside the plugin file while it is imported, under a hidden name that no source loads or watches and
   * that no other process uses. Its helpers are the ones on disk, as for every plugin of `imports: 'file'`.
   */
  const importBeside = (file: string, text: string) =>
    Effect.gen(function* () {
      const beside = path.join(path.dirname(file), `.${path.basename(file, '.ts')}.${(yield* Random.nextInt).toString(36)}.ts`)
      return yield* Effect.acquireUseRelease(
        fs.writeFileString(beside, text),
        () => Effect.flatMap(Effect.orDie(path.toFileUrl(beside)), url => importUrl(file, url.href)),
        () => Effect.ignore(fs.remove(beside)),
      )
    }).pipe(
      Effect.catchTag('PlatformError', error =>
        Effect.fail(new PluginLoadFailed({ reason: `the kept version of ${file} could not be written beside it: ${error.message}` })),
      ),
    )
  const importUrl = (file: string, url: string): Effect.Effect<PluginModuleLike, PluginLoadFailed> =>
    Effect.tryPromise({ try: () => import(url), catch: error => new PluginLoadFailed({ reason: `${file}: ${messageOf(error)}` }) })
  /** What an isolated child registers so its plugin resolves the same modules this process runs. */
  let pluginApiChild: ReadonlyArray<PluginApiChildModule> = []
  /** The one plugin API file a built child imports, once the isolation settings found one: every specifier names it. */
  let builtApiUrl: string | undefined
  /** The shim trees written so far: an isolated child may read them, and its plugin resolves through them. */
  let shimRoots: ReadonlyArray<string> = []
  const probations = yield* FiberMap.make<string>()
  /** The active sources, so `watch` can start and stop a watcher per source when trust changes. */
  const watching = yield* SubscriptionRef.make<ReadonlyArray<PluginSource>>(active)
  // audit-justified unbounded-queue: one outcome per plugin reload, at file-save speed
  const live = yield* PubSub.unbounded<ReloadOutcome>()
  /** Replays recent outcomes to `plugins.outcomes` subscribers, which restart on every generation change. */
  // audit-justified unbounded-queue: one event per plugin reload or revert, at file-save speed
  const recent = yield* PubSub.unbounded<PluginEvent>({ replay: 16 })
  let seq = 0

  const publish = <Outcome extends ReloadOutcome>(outcome: Outcome) =>
    Effect.suspend(() => {
      seq++
      return Effect.andThen(PubSub.publish(live, outcome), PubSub.publish(recent, { seq, outcome }))
    }).pipe(Effect.as(outcome))

  const lockedHistory = lock.withPermit(history.read)

  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
  const host = yield* Host
  /** Resolved on the first isolated plugin, so a host that never isolates never computes it. */
  let isolationSettings: IsolationSettings | undefined
  const settingsForIsolation = Effect.gen(function* () {
    if (isolationSettings !== undefined) return isolationSettings
    if (Option.isNone(spawner))
      return yield* new PluginLoadFailed({
        reason: 'isolated plugins need a process spawner, and this host has none; provide NodeServices.layer to the host',
      })
    const isolation = options.isolation ?? {}
    // A checkout runs the source; a bundle ships `dist/isolation/` beside itself, and a compiled binary carries it (see
    // apps/cli/build.ts), written under the data directory the first time it is needed.
    const child = yield* childFilesFor({
      fs,
      path,
      directory: isolation.childDirectory,
      embedded: Effect.promise(() => import('./isolation/embedded-child.ts')).pipe(Effect.map(module => module.embeddedChild)),
    }).pipe(Effect.mapError(error => new PluginLoadFailed({ reason: error.reason, hint: error.hint })))
    if (child === undefined)
      return yield* new PluginLoadFailed({
        reason:
          'the isolated plugin runner is missing: no isolation/isolate-runner.ts (a checkout) or isolation/isolate-runner.mjs (a build) was found beside this program, and it carries none, so a plugin cannot be started in its own process',
        hint: 'Rebuild the CLI (`node apps/cli/build.ts`), which writes the runner beside the bundle and into the binary; or run notrecode from a checkout.',
      })
    const runner = child.runner
    const node =
      isolation.nodePath ??
      (yield* isolationNode({ fs, path, bun: 'Bun' in globalThis, execPath: host.execPath, searchPath: (yield* host.env)['PATH'] }).pipe(
        Effect.orElseSucceed(() => undefined),
      ))
    if (node === undefined)
      return yield* new PluginLoadFailed({
        reason: 'an isolated plugin runs on Node.js, whose permission model confines it, and no `node` was found on PATH',
        hint: 'Install Node.js 24 or later on PATH, then reload; a plugin granted "trusted" runs in-process and needs no Node.',
      })
    // A built child imports one file for the whole plugin API, not each package's own.
    if (child.pluginApi !== undefined) builtApiUrl = (yield* Effect.orDie(path.toFileUrl(child.pluginApi))).href
    const runtimeRoots = isolation.runtimeRoots ?? child.roots ?? (yield* defaultRuntimeRoots(runner))
    isolationSettings = {
      spawner: spawner.value,
      node,
      runner,
      runtimeRoots,
      callTimeout: isolation.callTimeout ?? '30 seconds',
      readyTimeout: isolation.readyTimeout ?? '15 seconds',
      maxMemoryMb: isolation.maxMemoryMb ?? 512,
      resolveSecret:
        isolation.resolveSecret ??
        (ref =>
          Effect.fail(
            new BridgeFault({
              reason: `this host has no secret resolver, so ${ref} cannot resolve for an isolated plugin`,
              hint: 'Pass isolation.resolveSecret to makePluginHost.',
            }),
          )),
      settingsOf: isolation.settingsOf ?? (() => Effect.succeed(undefined)),
      network: yield* networkDenial(isolation.network ?? {}),
    }

    return isolationSettings
  })

  const networkDenial = (network: IsolationNetwork) =>
    Effect.gen(function* () {
      const allowUnenforced = network.allowUnenforced ?? false
      const configured = network.denyWrapper
      const unconfigured = configured === undefined || configured === null
      const unavailable = (refusal: NetworkSandboxRefused) =>
        ({ _tag: 'Unavailable', reason: refusal.reason, hint: refusal.hint, allowUnenforced }) satisfies NetworkDenial
      if (unconfigured && (yield* host.env)['NOTRECODE_TEST_NETWORK_SANDBOX'] === 'refused')
        return unavailable(refusedWrapper(unshareName, 'NOTRECODE_TEST_NETWORK_SANDBOX=refused'))
      const resolved = unconfigured
        ? yield* resolveNetworkWrapper(host.platform).pipe(Effect.provideService(FileSystem.FileSystem, fs))
        : { _tag: 'Wrapped' as const, prefix: configured }
      if (resolved._tag === 'Refused') return unavailable(resolved.refusal)
      const [program, ...rest] = resolved._tag === 'Wrapped' ? resolved.prefix : []
      if (program === undefined)
        return {
          _tag: 'Unavailable',
          reason: unconfigured
            ? `no network sandbox was found for ${host.platform} (sandbox-exec on macOS, unshare on Linux)`
            : 'the configured denyWrapper is empty',
          allowUnenforced,
        } satisfies NetworkDenial
      if (path.isAbsolute(program) && !(yield* fs.exists(program).pipe(Effect.orElseSucceed(() => false))))
        return { _tag: 'Unavailable', reason: `the network-deny wrapper ${program} does not exist`, allowUnenforced } satisfies NetworkDenial
      if (!unconfigured) {
        const refusal = yield* probeNetworkWrapper([program, ...rest])
        if (Option.isSome(refusal)) return unavailable(refusal.value)
      }

      return { _tag: 'Wrapped', prefix: [program, ...rest] } satisfies NetworkDenial
    })

  /** The installation root that holds `effect` (and with it the kernel): what an isolated child must read to import them. */
  const defaultRuntimeRoots = (runner: string) =>
    Effect.gen(function* () {
      const files = yield* Effect.forEach([import.meta.resolve('effect'), import.meta.resolve('@notrecode/kernel/operation')], url =>
        Effect.flatMap(Effect.orDie(path.fromFileUrl(new URL(url))), file => fs.realPath(file)),
      )

      const roots: Array<string> = []
      for (const file of [...files, runner]) {
        const at = file.indexOf(`${path.sep}node_modules${path.sep}`)
        const root = at < 0 ? path.dirname(path.dirname(file)) : file.slice(0, at)
        if (!roots.some(each => root === each || root.startsWith(`${each}${path.sep}`))) roots.push(root)
      }
      return roots.filter(root => !roots.some(other => other !== root && root.startsWith(`${other}${path.sep}`)))
    }).pipe(Effect.mapError(error => new PluginLoadFailed({ reason: `the isolation read roots could not be resolved: ${error.message}` })))

  /**
   * What one file declares beside its plugin (`PluginDeclarations`), checked for the plugin id it loads as: a refusal fails
   * that file's load with the reason, whether its plugin runs here, isolated or in another language.
   */
  const declaredBy = (request: { readonly key: string; readonly plugin: string; readonly module: PluginModuleLike }) => {
    const declarations = options.declarations
    const value = declarations === undefined ? undefined : request.module[declarations.export]
    return declarations === undefined || value === undefined
      ? Effect.succeed(undefined)
      : declarations
          .accept({ key: request.key, plugin: request.plugin, value })
          .pipe(Effect.mapError(error => new PluginLoadFailed({ reason: `${request.key}: ${declarations.export}: ${error.reason}` })))
  }

  /** A shim exporting `isolated`: no plugin code runs here; the plugin runs in its own permission-limited child. */
  const isolatedModule = (request: {
    readonly key: string
    readonly hash: string
    readonly identity: string
    readonly file: string
    readonly isolated: unknown
    readonly module: PluginModuleLike
  }) =>
    Effect.gen(function* () {
      const spec = yield* Schema.decodeUnknownEffect(IsolatedSpec)(request.isolated).pipe(
        Effect.mapError(error => new PluginLoadFailed({ reason: `${request.key}: the isolated export is invalid: ${error.message}; reinstall the plugin` })),
      )
      // The child reads the plugin API shims written next to its source, so its imports resolve the same modules.
      const settings = yield* settingsForIsolation
      // Node checks permissions against real paths (macOS temp directories live under the /var -> /private/var link), so
      // the shim roots are resolved like the plugin's own: an installation home under /tmp is otherwise read as denied.
      const real = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file))
      const childSettings = { ...settings, runtimeRoots: [...settings.runtimeRoots, ...(yield* Effect.forEach(shimRoots, real))] }
      const root = yield* real(path.resolve(path.dirname(request.file), spec.root))
      const grant = { ...spec.grant, read: yield* Effect.forEach(spec.grant.read, real), write: yield* Effect.forEach(spec.grant.write, real) }
      const entryUrl = (yield* Effect.orDie(path.toFileUrl(path.resolve(root, spec.entry)))).href

      const version = `${spec.version}+${request.identity.slice(0, 12)}`
      const owner = `${spec.id}@${version}`
      const declared = yield* declaredBy({ key: request.key, plugin: spec.id, module: request.module })
      const bridged = options.declarations?.bridged
      const api = builtApiUrl === undefined ? pluginApiChild : pluginApiChild.map(module => ({ specifier: module.specifier, url: builtApiUrl }))
      const isolated = makeIsolatedPlugin({
        spec: { ...spec, grant },
        version,
        entryUrl,
        root,
        settings: childSettings,
        api,
        ...(bridged === undefined ? {} : { callAs: call => bridged({ plugin: spec.id, declared, operationId: call.operationId, input: call.input }) }),
      })
      const setup = Effect.map(isolated.setup, contributions => contributions.map(contribution => meter.instrument(owner, contribution)))
      const stamped: Plugin<unknown> = {
        id: spec.id,
        version,
        get operations() {
          return isolated.operations ?? []
        },
        setup,
      }

      return { key: request.key, hash: request.hash, identity: request.identity, plugin: stamped, owner, check: Option.none(), declared } satisfies LoadedPlugin
    })

  /** A file whose export a `ModuleLoader` claims: stamped and metered like any hot plugin. */
  const loadedModule = (request: {
    readonly key: string
    readonly hash: string
    readonly identity: string
    readonly file: string
    readonly loader: ModuleLoader
    readonly value: unknown
    readonly module: PluginModuleLike
  }) =>
    Effect.gen(function* () {
      // Read only once the plugin is loaded: its id comes from what the loader built, and no call runs before then.
      let bridgedFor: { readonly plugin: string; readonly declared: unknown } | undefined
      const bridged = options.declarations?.bridged
      const callAs: CallAs | undefined =
        bridged === undefined
          ? undefined
          : call => (bridgedFor === undefined ? { _tag: 'AsCaller' } : bridged({ ...bridgedFor, operationId: call.operationId, input: call.input }))
      const plugin = yield* request.loader
        .load({ key: request.key, file: request.file, hash: request.hash, value: request.value, ...(callAs === undefined ? {} : { callAs }) })
        .pipe(Effect.mapError(error => new PluginLoadFailed({ reason: `${request.key}: ${error.reason}` })))

      const version = `${plugin.version}+${request.identity.slice(0, 12)}`
      const owner = `${plugin.id}@${version}`
      const setup = Effect.map(plugin.setup, contributions => contributions.map(contribution => meter.instrument(owner, contribution)))
      const stamped: Plugin<unknown> = {
        id: plugin.id,
        version,
        get operations() {
          return plugin.operations ?? []
        },
        setup,
      }
      const declared = yield* declaredBy({ key: request.key, plugin: plugin.id, module: request.module })
      bridgedFor = { plugin: plugin.id, declared }

      return { key: request.key, hash: request.hash, identity: request.identity, plugin: stamped, owner, check: Option.none(), declared } satisfies LoadedPlugin
    })

  /** Imports one plugin version: from disk, or with `stored` from the texts the history kept of it. */
  const importModule = (request: PluginVersion & { readonly stored: ReadonlyMap<string, string> | undefined }) =>
    Effect.gen(function* () {
      const { key, hash, identity, stored } = request
      const file = Option.getOrThrow(history.fileOf(key))
      if (options.admit !== undefined) {
        const refusal = yield* options.admit(file).pipe(Effect.catchCause(cause => Effect.succeed(`${key} was not checked: ${Cause.pretty(cause)}`)))
        if (refusal !== undefined) return yield* new PluginLoadFailed({ reason: refusal })
      }
      /**
       * `imports: 'closure'` goes through the source directory's Vite graph, which can drop a helper a plugin imports;
       * otherwise a fresh URL per attempt, since Node caches modules by URL and this host caches them by content.
       */
      const load: Effect.Effect<PluginModuleLike, PluginLoadFailed> =
        stored !== undefined
          ? followsImports
            ? importStored(file, stored)
            : importBeside(file, stored.get(file) ?? '')
          : followsImports
            ? graphFor(path.dirname(file)).pipe(
                Effect.flatMap(graph => graph.import(file)),
                Effect.mapError(error => new PluginLoadFailed({ reason: error.message })),
              )
            : Effect.gen(function* () {
                // A fresh URL per attempt: Node caches modules by URL, and this host caches them by verified content.
                importCount++
                const url = `${(yield* Effect.orDie(path.toFileUrl(file))).href}?v=${identity}&n=${importCount}`
                return yield* importUrl(key, url)
              })
      const module = yield* load
      // The file can change between hashing and importing; a module is never kept under content it did not come from.
      if (stored === undefined && (yield* history.store(file)) !== hash)
        return yield* new PluginLoadFailed({ reason: `${key} changed while loading; the next file event loads it` })
      if (module.isolated !== undefined) return yield* isolatedModule({ key, hash, identity, file, isolated: module.isolated, module })
      const loader = (options.loaders ?? []).find(each => module[each.export] !== undefined)
      if (loader !== undefined) return yield* loadedModule({ key, hash, identity, file, loader, value: module[loader.export], module })
      const plugin = module.default
      if (!isPlugin(plugin)) return yield* new PluginLoadFailed({ reason: `${key}: the default export must be a plugin (definePlugin)` })
      if (module.check !== undefined && !isCheck(module.check)) return yield* new PluginLoadFailed({ reason: `${key}: export check must be an Effect` })
      const declared = yield* declaredBy({ key, plugin: plugin.id, module })

      // The kernel's plan identity names plugins by version; an edit that keeps the declared version is still new behavior.
      const version = `${plugin.version}+${identity.slice(0, 12)}`
      const owner = `${plugin.id}@${version}`
      const setup = Effect.map(plugin.setup, contributions => contributions.map(contribution => meter.instrument(owner, contribution)))
      const stamped: Plugin<unknown> = plugin.operations ? { id: plugin.id, version, operations: plugin.operations, setup } : { id: plugin.id, version, setup }
      return { key, hash, identity, plugin: stamped, owner, check: Option.fromNullishOr(module.check), declared } satisfies LoadedPlugin
    }).pipe(Effect.withSpan('plugin import', { attributes: { key: request.key } }))

  const runCheck = (loaded: LoadedPlugin) =>
    Option.match(loaded.check, {
      onNone: () => Effect.void,
      onSome: check =>
        check.pipe(
          Effect.timeout(options.checkTimeout ?? '10 seconds'),
          Effect.catchCause(cause => Effect.fail(new PluginLoadFailed({ reason: `${loaded.key}: check failed: ${messageOf(Cause.squash(cause))}` }))),
        ),
    })

  // Annotated: its operations call back into the host, which loads this plugin.
  const systemPlugin: Plugin = definePlugin({
    id: 'plugin-host',
    version: '1.0.0',
    operations: [pluginsHistory, pluginsForget, pluginsRevert, pluginsOutcomes],
    setup: Effect.sync(() => [
      // Read under the lock so a caller never sees a swap whose history entry is not written yet.
      contribute(pluginsHistory).impl({ name: 'disk', run: () => Effect.orDie(lockedHistory) }),
      // Writes history.json, so it takes the same lock a load does: a prune never interleaves with a commit.
      contribute(pluginsForget).impl({ name: 'disk', run: () => lock.withPermit(Effect.orDie(history.forgetRejected)) }),
      contribute(pluginsRevert).impl({ name: 'disk', run: input => revert(input) }),
      contribute(pluginsOutcomes).impl({ name: 'events', run: () => Stream.fromPubSub(recent) }),
    ]),
  })

  const duplicateId = (plugins: ReadonlyArray<LoadedPlugin>) => {
    const owners = new Map<string, string>([...base.map(plugin => [plugin.id, 'a base plugin'] as const), [systemPlugin.id, 'the plugin host']])
    for (const loaded of plugins) {
      const other = owners.get(loaded.plugin.id)
      if (other !== undefined) return `${loaded.key} and ${other} both define plugin ${loaded.plugin.id}; rename one id or remove a file`
      owners.set(loaded.plugin.id, loaded.key)
    }
    return undefined
  }

  const everything = (plugins: ReadonlyArray<LoadedPlugin>) => [
    ...base,
    systemPlugin,
    ...plugins.map(loaded => options.servicesOf?.(loaded.plugin) ?? loaded.plugin),
  ]

  const declare = (plugins: ReadonlyArray<LoadedPlugin>) =>
    options.declarations === undefined
      ? Effect.void
      : options.declarations.compose(plugins.flatMap(loaded => (loaded.declared === undefined ? [] : [loaded.declared])))

  /**
   * Every generation the host asks for: the declarations of `plugins` first, so their setups read them, and those of the
   * plugins still serving again when the kernel rejects it, so the next build never starts from a set nobody serves.
   * Strict: the kernel rejects it before the swap when it would lose a serving plugin, so nobody sees a partial set.
   */
  const compose = (plugins: ReadonlyArray<LoadedPlugin>) =>
    declare(plugins).pipe(
      Effect.andThen(kernel.reload(everything(plugins), { strict: true })),
      Effect.tapError(() => Effect.flatMap(Ref.get(serving), current => declare(Option.isSome(current) ? current.value.plugins : []))),
    )

  /**
   * Prepares the directories of the files about to be imported, once each: the caller's preparation writes the plugin
   * API shims, so a plugin file importing `@notrecode/kernel` resolves the running copy instead of a missing package.
   * A directory whose shims cannot be written still loads: the plugin may import only its own files, and the import
   * error names the package it could not find.
   */
  const prepareSources = (directories: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const prepare = options.prepareSource
      if (prepare === undefined) return
      const todo = [...new Set(directories)].filter(directory => !prepared.has(directory))
      yield* Effect.forEach(
        todo,
        directory =>
          prepare(directory).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.tap(modules =>
              Effect.sync(() => {
                pluginApiChild = modules
                prepared.add(directory)
                shimRoots = [...shimRoots, path.join(directory, 'node_modules')]
              }),
            ),
            Effect.catchTag('PluginApiShimFailed', error =>
              Effect.logWarning(`${error.message}; a plugin in that folder imports notrecode's packages only if they are installed beside it`),
            ),
          ),
        // One directory at a time: the preparation also records what the first isolated child of this reload registers.
        { concurrency: 1, discard: true },
      )
    })

  /**
   * Drops the counters of plugin versions the new generation no longer serves: `owner` is `id@version`, and every reload
   * of a changed plugin is a new version, so without this the map grows by one key per reload for the life of the process.
   * A probation reads the counter of the version it is probing, which the generation it was started for still serves.
   */
  const retainDefectCounts = (plugins: ReadonlyArray<LoadedPlugin>) =>
    SubscriptionRef.update(meter.counts, counts => {
      const served = new Set(plugins.map(loaded => loaded.owner))
      const stale = [...counts.keys()].filter(owner => !served.has(owner))
      if (stale.length === 0) return counts
      const kept = new Map(counts)
      for (const owner of stale) kept.delete(owner)
      return kept
    })

  /** The hash a file key's version goes by: its import graph's when the host follows imports, else its own. */
  const versionIn = (set: { readonly files: FileHashes; readonly imports?: FileHashes | undefined }, key: string) => set.imports?.[key] ?? set.files[key]

  /**
   * Builds and swaps to a generation serving exactly `files`, importing only the ones not already in memory. Holds no
   * lock itself. `imports` is each plugin's import-graph hash when the host follows one (`imports: 'closure'`), so a
   * helper file's edit is a change even though the plugin file's own content did not move. `disk` is what the files hold
   * now: a changed plugin whose graph is another one runs from the history.
   */
  const load = (request: { readonly files: FileHashes; readonly imports: FileHashes; readonly disk: Snapshot; readonly settle?: Settle }) =>
    Effect.gen(function* () {
      const { imports, disk } = request
      const current = yield* Ref.get(serving)
      const before: { readonly files: FileHashes; readonly imports?: FileHashes | undefined } = Option.isSome(current)
        ? current.value.entry
        : { files: {}, imports: {} }
      const served = new Map(Option.isSome(current) ? current.value.plugins.map(loaded => [loaded.key, loaded] as const) : [])
      const keys = Object.keys(request.files).sort()
      const changed = keys.filter(key => before.files[key] !== request.files[key] || before.imports?.[key] !== imports[key])
      yield* prepareSources(changed.flatMap(key => Option.toArray(Option.map(history.fileOf(key), file => path.dirname(file)))))
      const versionOf = (key: string): PluginVersion => ({ key, hash: request.files[key] ?? '', identity: versionIn(request, key) ?? '' })
      /** The changed plugins that run from the history, with the texts they run. */
      const stored = new Map<string, ReadonlyMap<string, string>>()
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- empty unless a version goes back
      for (const key of changed.filter(each => versionIn(request, each) !== versionIn(disk, each))) {
        const version = versionOf(key)
        const texts = followsImports
          ? yield* history.textsOf(version)
          : Option.some(new Map([[Option.getOrThrow(history.fileOf(key)), yield* history.textOf(version.hash)]]))
        if (Option.isNone(texts)) return yield* new PluginLoadFailed({ reason: `${key}: the history does not hold the files this version imported` })
        // Alone in its graph, the module in memory is that version; with helpers it could still import today's late.
        if (texts.value.size > 1 || !cache.has(`${key}@${version.identity}`)) stored.set(key, texts.value)
      }
      const cacheKeyOf = (key: string) => `${key}@${versionOf(key).identity}${stored.has(key) ? '#history' : ''}`
      const inMemory = (key: string) => (changed.includes(key) ? undefined : served.get(key)) ?? cache.get(cacheKeyOf(key))
      const imported = keys.filter(key => inMemory(key) === undefined)
      const fromDisk = imported.filter(key => !stored.has(key))
      // A plugin whose content or graph changed must run what is on disk now: its source directory's graph drops what
      // it read first, so the import below reads the current files. A plugin that is not imported keeps its module.
      if (followsImports)
        yield* Effect.forEach(
          fromDisk,
          key =>
            Option.match(history.fileOf(key), {
              onNone: () => Effect.void,
              onSome: file => graphFor(path.dirname(file)).pipe(Effect.flatMap(graph => graph.invalidate)),
            }),
          { concurrency: 1, discard: true },
        )
      const plugins = yield* Effect.forEach(
        keys,
        key => {
          const known = inMemory(key)
          return known === undefined ? importModule({ ...versionOf(key), stored: stored.get(key) }) : Effect.succeed(known)
        },
        { concurrency: 'unbounded' },
      )
      // Like the plugin file itself (`importModule`): a helper saved while it loaded is not the version that was hashed.
      const read = yield* history.graphsOf(fromDisk)
      const moved = fromDisk.filter(key => read.imports[key] !== imports[key])
      if (moved.length > 0)
        return yield* new PluginLoadFailed({ reason: `a file that ${listed(moved)} imports changed while loading; the next file event loads it` })
      const clash = duplicateId(plugins)
      if (clash !== undefined) return yield* new PluginLoadFailed({ reason: clash })
      yield* Effect.forEach(
        plugins.filter(loaded => changed.includes(loaded.key)),
        runCheck,
        { concurrency: 'unbounded', discard: true },
      )
      const info = yield* compose(plugins).pipe(
        Effect.catchTag('GenerationRejected', error => {
          const failed = new Set(error.errors.flatMap(each => (each.kind === 'SetupFailed' ? each.involved : [])))
          const files = plugins.filter(loaded => failed.has(loaded.plugin.id)).map(loaded => loaded.key)
          const reasons = [...(files.length === 0 ? [] : [`setup failed for ${files.join(', ')}`]), ...error.errors.map(each => each.message)]
          return Effect.fail(new PluginLoadFailed({ reason: reasons.join('; ') }))
        }),
      )
      for (const loaded of plugins) if (changed.includes(loaded.key)) cache.set(cacheKeyOf(loaded.key), loaded)
      const append = {
        manifest: yield* history.manifestOf(request.files, imports),
        files: request.files,
        imports,
        status: 'active',
        generation: info.id,
        changed,
      } as const
      // A process's first load supersedes the entry the previous process left active; serving the same files again keeps it,
      // so one-shot commands that load plugins on every start do not grow the history.
      const restarted = Option.isSome(current) ? undefined : (yield* history.read).findLast(entry => entry.status === 'active')
      const entry =
        restarted !== undefined && restarted.manifest === append.manifest
          ? restarted
          : yield* history.commit(
              Option.isSome(current)
                ? { append, settle: { id: current.value.entry.id, patch: request.settle ?? { status: 'good' } } }
                : restarted === undefined
                  ? { append }
                  : { append, settle: { id: restarted.id, patch: { status: 'good' } } },
            )
      yield* Ref.set(serving, Option.some({ entry, plugins }))
      yield* retainDefectCounts(plugins)

      return { info, entry, changed, imported, before, plugins }
    })

  type Loaded = Effect.Success<ReturnType<typeof load>>

  const reject = (set: { readonly files: FileHashes; readonly imports: FileHashes }, reason: string) =>
    Effect.flatMap(history.manifestOf(set.files, set.imports), manifest =>
      history.commit({ append: { manifest, files: set.files, imports: set.imports, status: 'rejected', reason } }),
    )

  /** A helper as a person names it: `installation/lib/dates.ts`, or its path when it lies outside every source. */
  const helperName = (file: string) =>
    Effect.map(history.available, sources => {
      const source = sources.find(each => file.startsWith(`${each.directory}${path.sep}`))
      return source === undefined ? file : `${source.name}/${path.relative(source.directory, file)}`
    })

  const helpersOf = (set: { readonly files: FileHashes; readonly imports?: FileHashes | undefined }, key: string) =>
    history
      .helpersOf({ key, hash: set.files[key] ?? '', identity: versionIn(set, key) ?? '' })
      .pipe(Effect.map(Option.getOrElse((): ReadonlyMap<string, string> => new Map())))

  /** The helper files, not built views, whose content differs between one plugin's versions in two sets. */
  const movedHelpers = (left: Parameters<typeof helpersOf>[0], right: Parameters<typeof helpersOf>[0], key: string) =>
    Effect.gen(function* () {
      const [from, to] = [yield* helpersOf(left, key), yield* helpersOf(right, key)]

      return [...new Set([...from.keys(), ...to.keys()])].filter(file => from.get(file) !== to.get(file) && watchedFile(path.basename(file))).sort()
    })

  /** What a save that did not load adds to its reason: the helper that was saved and every plugin that waits for it. */
  const waitingFor = (from: HistoryEntry, to: { readonly files: FileHashes; readonly imports: FileHashes }) =>
    Effect.gen(function* () {
      const users = new Map<string, Array<string>>()
      const keys = Object.keys(to.files).filter(key => from.files[key] !== undefined && versionIn(from, key) !== versionIn(to, key))
      const moved = yield* Effect.forEach(keys, key => Effect.map(movedHelpers(from, to, key), files => [key, files] as const))
      for (const [key, files] of moved) for (const file of files) users.set(file, [...(users.get(file) ?? []), key])
      return yield* Effect.forEach(
        [...users].filter(([, waiting]) => waiting.length > 1),
        ([file, waiting]) =>
          Effect.map(
            helperName(file),
            name => `${listed(waiting)} import ${name}, which changed: they reload together, so all of them keep their earlier version until it loads`,
          ),
      )
    })

  /** Why one plugin went back alone, when what broke it is a helper file: which one, and who runs its new content. */
  const ownCopy = (request: {
    readonly loaded: LoadedPlugin
    readonly from: HistoryEntry
    readonly to: { readonly files: FileHashes; readonly imports: FileHashes }
    readonly plugins: ReadonlyArray<LoadedPlugin>
  }) =>
    Effect.gen(function* () {
      const { loaded, from, to } = request
      const moved = to.files[loaded.key] === undefined ? [] : yield* movedHelpers(from, to, loaded.key)
      if (moved.length === 0) return ''
      const others = yield* Effect.filter(
        request.plugins.filter(other => other.key !== loaded.key),
        other => Effect.map(helpersOf(from, other.key), helpers => moved.some(file => helpers.has(file))),
      )
      const names = listed(yield* Effect.forEach(moved, helperName))
      const keep = others.length === 0 ? '' : `, ${listed(others.map(other => other.plugin.id))} still ${others.length === 1 ? 'runs' : 'run'} the new content`

      return `; ${loaded.plugin.id} runs ${names} as it was before${keep}, and the files on disk are as you saved them. Change ${names} or ${loaded.key} to retry`
    })

  /** Condemns a changed plugin version that threw too many defects: serves its previous version (or drops a new plugin) and refuses that version. */
  const condemn = (loaded: LoadedPlugin, previous: Previous, defects: string) =>
    lock
      .withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const current = yield* Ref.get(serving)
            if (Option.isNone(current) || versionIn(current.value.entry, loaded.key) !== loaded.identity) return
            const from = current.value.entry
            const others = { files: Record.remove(from.files, loaded.key), imports: Record.remove(from.imports ?? {}, loaded.key) }
            const to = Option.match(previous, {
              onNone: () => others,
              onSome: ({ hash, identity }) => ({
                files: { ...others.files, [loaded.key]: hash },
                imports: identity === undefined ? others.imports : { ...others.imports, [loaded.key]: identity },
              }),
            })
            const reason = `${defects}${yield* ownCopy({ loaded, from, to, plugins: current.value.plugins })}`
            const settle = { status: 'reverted', reason, refused: { [loaded.key]: loaded.identity } } as const
            const attempt = yield* Effect.result(load({ ...to, disk: yield* history.snapshot, settle }))
            const generation = (yield* kernel.generation).id
            if (attempt._tag === 'Failure')
              return yield* publish({
                _tag: 'Kept',
                entry: from.id,
                generation,
                reason: `${defects}, but serving its previous version failed: ${reasonOf(attempt.failure)}`,
              })
            return yield* publish({ _tag: 'Reverted', from: from.id, entry: attempt.success.entry.id, generation, reason, plugins: [loaded.plugin.id] })
          }),
        ),
      )
      .pipe(Effect.withSpan('plugin condemn', { attributes: { plugin: loaded.owner } }))

  /** Event-driven: wakes on a defect count change or when the window closes, never polls. */
  const probe = (loaded: LoadedPlugin, previous: Previous, probation: NonNullable<PluginHostOptions['probation']>) =>
    Effect.gen(function* () {
      yield* SubscriptionRef.update(meter.counts, counts => new Map(counts).set(loaded.owner, 0))
      const tooManyDefects = SubscriptionRef.changes(meter.counts).pipe(
        Stream.filter(counts => (counts.get(loaded.owner) ?? 0) >= probation.maxDefects),
        Stream.runHead,
      )
      const condemned = yield* Effect.raceFirst(Effect.as(tooManyDefects, true), Effect.as(Effect.sleep(probation.window), false))
      if (condemned) yield* condemn(loaded, previous, `${probation.maxDefects} defects in ${loaded.plugin.id} during probation`)
    })

  const startProbations = (result: Loaded) => {
    const probation = options.probation
    if (!probation) return Effect.void
    return Effect.forEach(
      result.plugins.filter(loaded => result.changed.includes(loaded.key)),
      loaded => {
        const hash = result.before.files[loaded.key]
        const previous: Previous = hash === undefined ? Option.none() : Option.some({ hash, identity: result.before.imports?.[loaded.key] })
        return FiberMap.run(probations, loaded.plugin.id, Effect.orDie(probe(loaded, previous, probation)))
      },
      { discard: true },
    )
  }

  /** Keeps the recovery operations reachable when nothing hot has loaded yet. */
  const ensureSystem = Effect.gen(function* () {
    if ((yield* kernel.generation).plugins.some(plugin => plugin.id === systemPlugin.id)) return []
    const installed = yield* Effect.result(compose([]))

    return installed._tag === 'Failure' ? [`plugins.history and plugins.revert are unavailable: ${installed.failure.message}`] : []
  })

  /**
   * A file whose save can change what serves: a plugin file always, and with `imports: 'closure'` any TypeScript or
   * JavaScript file beside one, since a plugin's helpers are part of its version. The hash decides whether the file is in
   * a plugin's graph at all, so an edit that matters to no plugin reloads nothing.
   */
  const watchedFile = (name: string) => isPluginFile(name) || (followsImports && /\.(?:ts|tsx|mts|js|mjs)$/u.test(name) && !name.startsWith('.'))

  /**
   * With `imports: 'closure'` a plugin laid out as a package keeps its helpers in subdirectories (`src/`) and its built
   * views in `ui/`, so the source is watched recursively; dependencies and hidden directories (`node_modules`, `.git`, `.jj`) are never part of a graph.
   */
  const watchedPath = (relative: string) => {
    const segments = relative.split(/[\\/]/u)
    if (segments.length > 1 && !followsImports) return false
    if (!segments.every(segment => segment !== 'node_modules' && !segment.startsWith('.'))) return false
    // A plugin's built UI (`ui/**`) is part of its version under closure: a rebuilt island reloads its panel.
    return watchedFile(segments.at(-1) ?? '') || (followsImports && segments[0] === 'ui' && /\.(?:js|mjs|css|html)$/u.test(relative))
  }

  /**
   * One source's file events, reloading the host on each. Merged by `watch`, one stream per active source.
   *
   * An OS watcher only buffers events once it is installed, and the installation is not synchronous: a plugin file that
   * lands while it arms fires no event, so the person who dropped it in had to save it a second time (the pairing test,
   * 2026-12-14, and the reload tests' re-apply loop before it). The install is the signal (`onReady`), and one reload on
   * it reads what is already there — a no-op once the generation it builds matches the one serving.
   * A file that lands after that read but before events flow (macOS) is `watchTree`'s to report.
   */
  const watchDirectory = (request: { readonly directory: string; readonly recursive: boolean; readonly wanted: (relative: string) => boolean }) =>
    Stream.unwrap(
      Effect.map(Latch.make(false), armed => {
        const events = watchTree({ root: request.directory, recursive: request.recursive, onReady: () => armed.openUnsafe() }).pipe(
          Stream.provideService(FileSystem.FileSystem, fs),
          Stream.provideService(Path.Path, path),
          // Node's backend reports a path relative to the watched directory; another backend may report it absolute.
          Stream.filter(event => request.wanted(path.isAbsolute(event.path) ? path.relative(request.directory, event.path) : event.path)),
          Stream.debounce(debounce),
          Stream.mapEffect(() => reload),
        )
        return Stream.merge(events, Stream.fromEffect(Effect.andThen(armed.await, reconcileArmed)))
      }),
    )

  const watchSource = (source: PluginSource) => watchDirectory({ directory: source.directory, recursive: followsImports, wanted: watchedPath })

  /** The folders of helper files outside every source, each for those files alone. One that cannot be watched stops only itself. */
  const watchOutside = (files: ReadonlyArray<string>) =>
    [...new Set(files.map(file => path.dirname(file)))].map(directory =>
      watchDirectory({ directory, recursive: false, wanted: relative => files.includes(path.join(directory, relative)) }).pipe(
        Stream.catch(error =>
          Stream.fromEffectDrain(
            Effect.logWarning(`helper files in ${directory} are not watched: ${messageOf(error)}. Save a plugin that imports them to reload, or restart.`),
          ),
        ),
      ),
    )

  const sameSources = (left: ReadonlyArray<PluginSource>, right: ReadonlyArray<PluginSource>) =>
    left.length === right.length && left.every((source, index) => source.name === right[index]?.name && source.directory === right[index]?.directory)

  /** Re-reads the trust gate; a source that is no longer trusted stops loading and stops being watched. */
  const activate = Effect.gen(function* () {
    const next = yield* evaluate
    if (sameSources(yield* history.available, next)) return false
    yield* history.setSources(next)
    yield* SubscriptionRef.set(watching, next)

    return true
  })

  /**
   * Finds Vite before the first plugin file is hashed or imported, so an installation without one never loads it, and
   * decides once: a version is hashed the way it is loaded. Runs under the reload lock.
   */
  const settleImports = Effect.gen(function* () {
    if (!followsImports || vite !== undefined || !(yield* history.hasPlugins)) return
    const found = yield* Effect.result(options.vite ?? loadVite.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path)))
    if (found._tag === 'Success') {
      vite = found.success
      return
    }
    followsImports = false
    importsFallback = found.failure
  })

  /**
   * Whether the file on disk is a refused version. A version refused while the host did not follow imports goes by the
   * file's own hash, one refused while it did by its graph's, and the setting may have changed since: both are looked up.
   */
  const refusalOf = (disk: Snapshot, key: string, refused: ReadonlySet<string> | undefined) =>
    Effect.gen(function* () {
      if (refused === undefined) return undefined
      if (refused.has(disk.files[key] ?? '')) return 'file' as const
      const file = Option.getOrUndefined(history.fileOf(key))
      const graph = disk.imports[key] ?? (file === undefined ? undefined : (yield* readGraphs()(file))?.hash)

      return graph !== undefined && refused.has(graph) ? ('graph' as const) : undefined
    })

  const reloadNow = Effect.gen(function* () {
    yield* activate
    yield* settleImports
    const started = yield* Clock.currentTimeMillis
    const disk = yield* history.snapshot
    if (disk.outside.join('\n') !== (yield* SubscriptionRef.get(outside)).join('\n')) yield* SubscriptionRef.set(outside, disk.outside)
    const current = yield* Ref.get(serving)
    // A process that starts on refused files serves what the last one did: the history holds it, the disk does not.
    const last = Option.isSome(current) ? current.value.entry : (yield* history.read).findLast(entry => entry.status === 'active')
    const refusals = yield* history.refusals
    const files: { [key: string]: string } = {}
    const imports = { ...disk.imports }
    const refused: Array<string> = []
    /** Whether a helper's edit makes every refused version one to try. */
    let helpersCount = followsImports
    /** The refused plugins this process starts from the history. */
    const revived: Array<string> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- effects only for a plugin with a refused version
    for (const [key, hash] of Object.entries(disk.files)) {
      const refusal = yield* refusalOf(disk, key, refusals.get(key))
      if (refusal === undefined) {
        files[key] = hash
        continue
      }
      if (refusal === 'file') helpersCount = false
      // Keep serving what serves now; a refused file that never served stays out.
      refused.push(key)
      delete imports[key]
      const kept = last?.files[key]
      if (kept === undefined) continue
      // A version served before the host followed imports has no graph of its own: it ran with the helpers on disk.
      const identity = followsImports ? (last?.imports?.[key] ?? Option.getOrUndefined(yield* history.identityWithHelpersNow(key, kept))) : undefined
      if (Option.isNone(current)) {
        if (followsImports && (identity === undefined || Option.isNone(yield* history.helpersOf({ key, hash: kept, identity })))) continue
        revived.push(key)
      }
      files[key] = kept
      // Its graph on disk is the refused version's, so the hash that serves is the one its entry recorded.
      if (identity !== undefined) imports[key] = identity
    }
    const manifest = yield* history.manifestOf(files, imports)
    if (Option.isSome(current) && current.value.entry.manifest === manifest) {
      if (refused.length === 0) return { _tag: 'Unchanged', entry: current.value.entry.id } satisfies ReloadOutcome
      return {
        _tag: 'Kept',
        entry: current.value.entry.id,
        generation: (yield* kernel.generation).id,
        reason: `${refused.join(', ')} holds a version that was reverted; change the file${helpersCount ? ' or one it imports' : ''} to load it again, or call plugins.revert to serve it on purpose`,
      } satisfies ReloadOutcome
    }
    const all = yield* Effect.result(load({ files, imports, disk }))
    const onDisk = (set: FileHashes) => Record.filter(set, (_, key) => !revived.includes(key))
    // A kept version that does not load again must not keep the plugins on disk out with it.
    const attempt =
      all._tag === 'Failure' && revived.length > 0
        ? yield* Effect.logWarning(
            `${listed(revived)} did not load as before the last revert (${reasonOf(all.failure)}), so this process starts without. Change the file to load it again, or see \`notre plugins history\`.`,
          ).pipe(Effect.andThen(Effect.result(load({ files: onDisk(files), imports: onDisk(imports), disk }))))
        : all
    if (attempt._tag === 'Failure') {
      const unavailable = Option.isNone(current) ? yield* ensureSystem : []
      const waiting = Option.isSome(current) && followsImports ? yield* waitingFor(current.value.entry, { files, imports }) : []
      const reason = [reasonOf(attempt.failure), ...waiting, ...unavailable].join('; ')
      const rejected = yield* reject({ files, imports }, reason)
      return { _tag: 'Kept', entry: rejected.id, generation: (yield* kernel.generation).id, reason } satisfies ReloadOutcome
    }
    // The first load in a process is the baseline it booted with; only later edits are on probation.
    if (Option.isSome(current)) yield* startProbations(attempt.success)

    return {
      _tag: 'Reloaded',
      entry: attempt.success.entry.id,
      generation: attempt.success.info.id,
      millis: (yield* Clock.currentTimeMillis) - started,
      changes: attempt.success.info.changes,
      imported: attempt.success.imported,
    } satisfies ReloadOutcome
  })

  /**
   * Runs under the reload lock, then reports the outcome and never fails. `quietUnchanged` keeps an unchanged generation
   * out of the report, for the watcher's arm-time read (`reconcileArmed`).
   */
  const settle = <E, R>(program: Effect.Effect<ReloadOutcome, E, R>, options?: { readonly quietUnchanged?: boolean }) =>
    program.pipe(
      Effect.catch(error =>
        Effect.map(kernel.generation, (info): ReloadOutcome => ({
          _tag: 'Kept',
          generation: info.id,
          reason: `reload failed: ${messageOf(error)}; fix the cause and save again`,
        })),
      ),
      Effect.flatMap(outcome => (options?.quietUnchanged === true && outcome._tag === 'Unchanged' ? Effect.succeed(outcome) : publish(outcome))),
      Effect.withSpan('plugins reload'),
    )

  /** Loads the plugin files as they are on disk now. Never fails: a version that does not load is reported as Kept. */
  const reload = settle(lock.withPermit(reloadNow))

  /**
   * The watcher's read when it arms: `reload`, without an outcome when the generation it builds is the one serving.
   * "No outcome" has to keep meaning "nothing loaded" (the trust tests read it that way after a revoke stops a source's
   * watcher), while a file that landed before the watcher could buffer still reports what it loaded.
   */
  const reconcileArmed = settle(lock.withPermit(reloadNow), { quietUnchanged: true })

  /** Re-evaluates source trust and reloads, so a grant applies to this host without a restart. */
  const refreshSources = settle(lock.withPermit(reloadNow))

  /** Replaces the sources the host might load from; `refreshSources` then serves the trusted subset. */
  const setSources = (next: ReadonlyArray<PluginSource>) =>
    lock
      .withPermit(Effect.asVoid(Effect.andThen(Ref.set(candidates, next), activate)))
      .pipe(Effect.catch(error => Effect.logWarning(`plugin sources were not updated: ${messageOf(error)}; check the folder permissions and retry`)))

  /**
   * Replaces the base plugins and/or the candidate sources, then serves the result: a file change loads like `reload`;
   * with the same files, the generation is rebuilt on the new base. A rejected result restores the previous base and
   * sources and is reported as `Kept`.
   */
  const reconfigure = (next: { readonly base?: ReadonlyArray<Plugin<unknown>>; readonly sources?: ReadonlyArray<PluginSource> }) =>
    settle(
      lock.withPermit(
        Effect.gen(function* () {
          const previous = { base, sources: yield* Ref.get(candidates) }
          const restore = Effect.gen(function* () {
            base = previous.base
            yield* Ref.set(candidates, previous.sources)
            yield* Effect.ignore(activate)
          })
          if (next.base !== undefined) base = next.base
          if (next.sources !== undefined) yield* Ref.set(candidates, next.sources)
          const started = yield* Clock.currentTimeMillis
          const outcome = yield* reloadNow.pipe(Effect.onError(() => restore))
          if (outcome._tag === 'Kept') yield* restore
          if (outcome._tag !== 'Unchanged') return outcome
          const current = yield* Ref.get(serving)
          const rebuilt = yield* Effect.result(compose(Option.isSome(current) ? current.value.plugins : []))
          if (rebuilt._tag === 'Failure') {
            yield* restore
            return {
              _tag: 'Kept',
              generation: (yield* kernel.generation).id,
              reason: rebuilt.failure.errors.map(each => each.message).join('; '),
            } satisfies ReloadOutcome
          }

          return {
            _tag: 'Reloaded',
            entry: Option.isSome(current) ? current.value.entry.id : 0,
            generation: rebuilt.success.id,
            millis: (yield* Clock.currentTimeMillis) - started,
            changes: rebuilt.success.changes,
            imported: [],
          } satisfies ReloadOutcome
        }),
      ),
    )

  const revertNow = (input: { readonly to: number; readonly restoreFiles: boolean }) =>
    Effect.gen(function* () {
      const target = yield* history.find(input.to)
      if (Option.isNone(target)) return yield* new RevertUnavailable({ id: input.to, reason: 'no such version; list versions with plugins.history' })
      const files = target.value.files
      // The first boot of a fresh installation records a version of no plugin file at all, and history lists it like
      // any other: restoring it would delete every plugin installed after that boot.
      if (Object.keys(files).length === 0)
        return yield* new RevertUnavailable({
          id: input.to,
          reason: `version ${input.to} holds no plugin file: restoring it would delete every plugin file this installation has`,
          hint: 'Pick a version that served a plugin (`notre plugins history` lists them), or remove a plugin with `notre plugins remove <id>`.',
        })
      const foreign = Object.keys(files).filter(key => Option.isNone(history.fileOf(key)))
      if (foreign.length > 0)
        return yield* new RevertUnavailable({
          id: input.to,
          reason: `${foreign.join(', ')} come from sources this host does not watch; add the source or pick another version`,
        })
      yield* settleImports
      const current = yield* Ref.get(serving)
      const disk = yield* history.snapshot
      const missing = [...new Set([...Object.keys(Option.isSome(current) ? current.value.entry.files : {}), ...Object.keys(disk.files)])]
        .filter(key => !(key in files))
        .sort()
      if (missing.length > 0)
        return yield* new RevertUnavailable({
          id: input.to,
          reason: `version ${input.to} would remove plugin files: ${missing.join(', ')}`,
          hint: 'Use notre plugins history to pick a version that includes these plugins.',
        })
      const versions = yield* Effect.forEach(followsImports ? Object.keys(files) : [], key =>
        Effect.map(history.identityOf(target.value, key), identity => [key, Option.getOrUndefined(identity)] as const),
      )
      const unknown = versions.flatMap(([key, identity]) => (identity === undefined ? [key] : []))
      if (unknown.length > 0)
        return yield* new RevertUnavailable({
          id: input.to,
          reason: `version ${input.to} was recorded before the files that ${listed(unknown)} import were kept, so it cannot be served as it ran`,
          hint: 'Pick a newer version (`notre plugins history` lists them), or put those files back yourself and save.',
        })
      const imports = Object.fromEntries(versions.flatMap(([key, identity]) => (identity === undefined ? [] : [[key, identity]])))
      const to = { files, imports }
      const manifest = yield* history.manifestOf(files, imports)
      const already = Option.isSome(current) && current.value.entry.manifest === manifest ? current.value.entry : undefined
      const alreadyServing = (entry: HistoryEntry) =>
        Effect.map(
          kernel.generation,
          info => ({ _tag: 'Kept', entry: entry.id, generation: info.id, reason: `version ${input.to} is already serving` }) as const,
        )
      if (already !== undefined && (!input.restoreFiles || disk.manifest === manifest)) return yield* alreadyServing(already)
      if (!input.restoreFiles && !followsImports) {
        const missing = Object.entries(files)
          .filter(([key, hash]) => ![...cache.values()].some(loaded => loaded.key === key && loaded.hash === hash) && disk.files[key] !== hash)
          .map(([key]) => key)
        if (missing.length > 0)
          return yield* new RevertUnavailable({
            id: input.to,
            reason: `${missing.join(', ')} of version ${input.to} is not loaded in this process and differs on disk; pass restoreFiles: true to write it back to disk`,
          })
      }
      // What the files hold now is overwritten: a state no version recorded becomes one, so it can be brought back too.
      if (input.restoreFiles && !(yield* history.read).some(entry => entry.manifest === disk.manifest))
        yield* history.commit({
          append: {
            manifest: disk.manifest,
            files: disk.files,
            imports: disk.imports,
            status: 'reverted',
            reason: `what the files on disk held when version ${input.to} was written back`,
          },
        })
      // Transactional: the directories end up holding either the version that now serves or the files they held before.
      const attempt = yield* Effect.result(
        Effect.gen(function* () {
          const written = input.restoreFiles ? yield* history.restore(files, imports) : []
          const after = input.restoreFiles ? yield* history.snapshot : disk
          // What stays on disk beside the version that serves is refused, so the next file event does not undo the revert.
          const left = Object.keys(after.files).filter(key => versionIn(after, key) !== versionIn(to, key))
          if (already !== undefined && left.length === 0) return undefined
          const names = listed(yield* Effect.forEach(written, helperName))
          const users = yield* Effect.filter(Object.keys(files), key => Effect.map(helpersOf(to, key), helpers => written.some(file => helpers.has(file))))
          const reason = [
            `reverted to version ${input.to} on request`,
            ...(written.length === 0 ? [] : [`${names} written back, which ${listed(users)} ${users.length === 1 ? 'imports' : 'import'}`]),
            ...(input.restoreFiles && left.length > 0
              ? [
                  `${listed(left)} ${left.length === 1 ? 'runs' : 'run'} from the history: a file imported there was left as it is on disk, because it lies outside the plugin folders or two plugins of that version ran different contents of it`,
                ]
              : []),
          ].join('; ')
          const refused = Object.fromEntries(left.map(key => [key, versionIn(after, key) ?? '']))
          const settle: Settle = left.length === 0 ? { status: 'reverted', reason } : { status: 'reverted', reason, refused }

          return { ...(yield* load({ ...to, disk: after, settle })), reason }
        }),
      )
      if (attempt._tag === 'Failure') {
        if (input.restoreFiles) yield* history.restore(disk.files, disk.imports)
        const failure = `version ${input.to} did not load: ${reasonOf(attempt.failure)}${input.restoreFiles ? '; the previous files were written back' : ''}`
        const rejected = yield* reject(to, failure)
        return { _tag: 'Kept', entry: rejected.id, generation: (yield* kernel.generation).id, reason: failure } as const
      }
      if (attempt.success === undefined) return yield* alreadyServing(already ?? target.value)

      const reverted = {
        _tag: 'Reverted',
        target: input.to,
        entry: attempt.success.entry.id,
        generation: attempt.success.info.id,
        reason: attempt.success.reason,
        plugins: hotChanges(attempt.success.info, systemPlugin.id),
      } as const
      return Option.isSome(current) ? { ...reverted, from: current.value.entry.id } : reverted
    })

  const revert = (input: { readonly to: number; readonly restoreFiles: boolean }) =>
    lock.withPermit(revertNow(input)).pipe(
      Effect.catchTags({
        PlatformError: error => Effect.fail(new RevertUnavailable({ id: input.to, reason: `${error.message}; check the plugin and history folders` })),
        SchemaError: error => Effect.fail(new RevertUnavailable({ id: input.to, reason: `history is unreadable: ${error.message}` })),
      }),
      Effect.flatMap(publish),
      Effect.tap(result =>
        Effect.catchCause(options.afterRevert?.(result) ?? Effect.void, cause =>
          Effect.logWarning(`plugins.revert: the follow-up failed: ${Cause.pretty(cause)}`),
        ),
      ),
      Effect.withSpan('plugins revert', { attributes: { to: input.to, restoreFiles: input.restoreFiles } }),
    )

  /**
   * Watches every active source until interrupted. Trust changes publish a new active list, so switchMap starts a
   * watcher for a newly trusted source and stops a revoked one without recreating the host.
   */
  const watch: Effect.Effect<void> = SubscriptionRef.changes(watching).pipe(
    Stream.switchMap(sources => Stream.mergeAll(sources.map(watchSource), { concurrency: 'unbounded' })),
    Stream.merge(SubscriptionRef.changes(outside).pipe(Stream.switchMap(files => Stream.mergeAll(watchOutside(files), { concurrency: 'unbounded' })))),
    Stream.runDrain,
    Effect.catch(error => Effect.logWarning(`plugin watching stopped: ${messageOf(error)}. Fix the source folder, then restart the runtime.`)),
  )

  return {
    reload,
    watch,
    refreshSources,
    setSources,
    reconfigure,
    /** The sources currently trusted and served, in candidate order. */
    sources: history.available,
    /** Every outcome from now on (reloads, reverts, automatic reverts). Subscribe before acting to never miss one. */
    subscribe: PubSub.subscribe(live),
    history: lockedHistory,
    /** Why plugin files load as `imports: 'file'` although `'closure'` was asked for, with the one next step; else null. */
    importsFallback: Effect.sync(() => importsFallback ?? null),
    /** Defects counted per plugin version (`id@version`). */
    defects: SubscriptionRef.get(meter.counts),
  }
})

export type PluginHost = Effect.Success<ReturnType<typeof makePluginHost>>
