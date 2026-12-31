import { Host } from '@notrecode/host'
import { readSourceRevision, SourcePin, type SourceRevision } from '@notrecode/host/source-revision'
import { importClosure, makeModuleGraph, watchTree, type ModuleGraph } from '@notrecode/plugin-host'
import type { HotChange } from '@notrecode/runtime-contracts/serve-restart'
import { Cause, Clock, Config, Deferred, Effect, Exit, FileSystem, Option, Path, Record, Ref, Schema, Scope, Semaphore, Stream, SubscriptionRef } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { reloadBuiltinLoad } from './builtin.ts'
import type { HotGate } from './hot-gate.ts'
import { otherHolders, readWorkspacePackage } from './hot-holders.ts'
import { makeUpdateFollower } from './hot-updates.ts'
import { isHotSourceFile, startHotTypecheck, typecheckSavedFile, typesSourcePrefix, watchHotTypecheck, type TypecheckedPackage } from './hot-typecheck.ts'
import { distributedBuiltinIds, distributionEntryFiles } from './distribution-entries.ts'
import { type PluginPackageName, pluginLoaders, reloadPlugin } from './plugin-loaders.gen.ts'

/**
 * `notre serve --hot` (docs/guide/hot-reload.md): a built-in plugin's server source edited in a checkout reloads in the
 * running process, make-before-break like a plugin file (architecture rule 6).
 *
 * A built-in's code comes from `loadPlugin(<package>)`, a native `import()` Node caches for the life of the process. Here
 * every built-in package's `src/` is watched; a save imports that package's entry afresh through Vite's module runner,
 * with installed packages such as Effect left to Node (`externalPackages`), so the new module shares the server's copy of
 * those; workspace packages it imports are read again beside the ones the server runs. Each plugin it makes is stamped `<version>+hot.<content hash>`, so a
 * generation names the code it runs and a durable run pinned on the old one keeps it. Then the configuration is applied
 * again (`apply`): every built-in is re-resolved, now through the fresh module, and the kernel swaps with `strict`, so an
 * edit whose setup fails keeps the generation that serves and is reported in `notre health list` with the file to fix.
 *
 * Only a checkout has sources to watch: a package whose entry is not a `.ts` file (a bundle) is skipped, and a bundle
 * with none answers nothing.
 */

export interface HotBuiltinsOptions {
  /** Re-resolves every built-in and swaps the kernel with `strict`; fails when the next generation was not built. */
  readonly apply: Effect.Effect<unknown, { readonly message: string }>
  /** Where Vite keeps each package's transform cache; never inside a source directory. */
  readonly cacheDir: string
  /** Called once per save with what happened, for the server's own output. */
  readonly report: (line: string) => Effect.Effect<void>
  /** Records a kept-out edit (and its recovery) where `notre health list` shows it; the runtime passes `health.report`'s. */
  readonly reportHealth: (input: {
    readonly source: string
    readonly problem: string
    readonly hint: string
    readonly error?: string
    readonly status?: 'recovered'
  }) => Effect.Effect<void>
  /** The `hot:` health entries nothing has answered, read once at the start: an earlier server's, which only this one can answer now. */
  readonly openHealth?: Effect.Effect<ReadonlyArray<{ readonly source: string; readonly problem: string }>> | undefined
  /**
   * A save that no plugin reload can serve: the kernel, the runtime, the CLI or another core package's source, or the
   * lockfile (a dependency bump). `notre serve` passes its make-before-break takeover (`serve.restart`): a successor on the
   * new code takes the port over, the open pages reconnect, and a successor that dies hands it back. Absent: reported only.
   */
  readonly onCoreEdit?: ((file: string) => Effect.Effect<string, { readonly message: string }>) | undefined
  /** Emits when a successor `onCoreEdit` started died and this server serves on: it watches core saves again. */
  readonly servingAgain?: Stream.Stream<void> | undefined
  /** This server is a takeover's successor, started then (epoch milliseconds): a save made since may have reached neither server, so it is served once this one watches. */
  readonly hotSince?: number | undefined
  /**
   * Held while an update rewrites this checkout (`PluginControl.hotSources`): saves made meanwhile are kept, not served,
   * and on release the built-in ones reload when the update says so; a core save is left to the update's own restart.
   */
  readonly gate?: HotGate | undefined
  /** Runs after each save whose reload served, once per save: the runtime counts it in `runtime.info.uptime`. */
  readonly onReload?: Effect.Effect<void> | undefined
  /** Records the last hot change (what changed and its result) for `serve.hot`. */
  readonly reportChange?: ((change: HotChange) => Effect.Effect<void>) | undefined
  /**
   * How many megabytes this server's JS heap may hold over its baseline, through `heapWindow` settled reloads in a row,
   * before it hands the address to a fresh one on the same code (`onCoreEdit`). The heap is what a reload can leak: post-GC
   * heap stays flat across saves on the real path (research/hmr-memory-2026-12-08.md §4) while RSS swings by
   * hundreds of MB with no trend. The baseline is the lowest heap of the `heapWindow` reloads after the first one (which
   * builds the module graph and its transform cache), and the lowest of the last `heapWindow` is what counts, so one
   * reload caught before a GC never trips it. Default 64; 0 turns it off. `NOTRECODE_HOT_MEMORY_BOUND_MB` overrides it.
   */
  readonly memoryBoundMb?: number | undefined
  /** The RSS (MB) past which a reload hands the server over whatever its heap does. Default 2048; 0 turns it off. `NOTRECODE_HOT_RSS_CEILING_MB` overrides it. */
  readonly rssCeilingMb?: number | undefined
}

/** How many settled reloads in a row the heap must stay past its bound: one sample caught before a GC never counts. */
const heapWindow = 3

const megabytes = (bytes: number) => Math.round(bytes / 1_048_576)

/** A non-negative number of megabytes from the option, else the variable, else `fallback`. */
const megabytesSetting = Effect.fn('hot megabytes setting read')(function* (option: number | undefined, variable: string, fallback: number) {
  const configured = option ?? Option.getOrUndefined(yield* Config.option(Config.Number(variable)).pipe(Effect.orElseSucceed(() => Option.none<number>())))

  return configured !== undefined && Number.isFinite(configured) && configured >= 0 ? configured : fallback
})

/**
 * A built-in package `--hot` reloads: one the runtime loads through `loadPlugin` (`loader`, its root module), or one that
 * carries its own built-in entry (`entry`, its `./builtin` module, whose `load` imports the plugin by relative path, so
 * the fresh entry reaches the fresh plugin through the same module graph).
 */
type HotPackage = {
  readonly name: string
  /** The module imported afresh on a save. */
  readonly entry: string
  readonly root: string
  readonly source: string
} & ({ readonly kind: 'loader'; readonly loader: PluginPackageName } | { readonly kind: 'entry' })

/* oxlint-disable antislop/no-unknown-parameters, antislop/no-unknown-returns, antislop/no-known-value-widening, antislop/no-unsafe-dictionary-type --
   this block is the boundary of a module imported at runtime by path: its exports have no static type. Each value is
   narrowed by the guards here before it is used, and anything they do not recognise is passed through untouched. */

/** A built-in entry as a package declares it: its id and the load the runtime calls (`builtin.ts`). */
const isBuiltinEntry = (value: unknown): value is { readonly id: string; readonly load: (config: never) => Promise<unknown> } =>
  typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string' && 'load' in value && typeof value.load === 'function'

const isPluginLike = (value: unknown): value is { readonly id: string; readonly version: string } =>
  typeof value === 'object' &&
  value !== null &&
  'id' in value &&
  typeof value.id === 'string' &&
  'version' in value &&
  typeof value.version === 'string' &&
  'setup' in value &&
  Effect.isEffect(value.setup)

/** A plugin, a list of plugins or a promise of either, each plugin stamped; anything else as it is. */
const stampResult = (value: unknown, stamp: string): unknown => {
  if (isPluginLike(value)) return { ...value, version: `${value.version}+hot.${stamp}` }
  if (Array.isArray(value)) return value.map(each => stampResult(each, stamp))
  if (value instanceof Promise) return value.then(each => stampResult(each, stamp))
  return value
}

/** An arrow function: callable, and no `prototype` of its own, so neither a class nor a constructor. */
const isArrow = (value: unknown): value is (...args: ReadonlyArray<unknown>) => unknown => typeof value === 'function' && !Object.hasOwn(value, 'prototype')

/**
 * The module with each plugin it exports, and each plugin its factories make, stamped with the package's content hash.
 * Only arrow functions are wrapped (they have no `prototype`): a class or a `function` keeps its identity, so `new` and
 * `instanceof` on what the module exports still work.
 */
const stampModule = (module: Record.ReadonlyRecord<string, unknown>, stamp: string): Record.ReadonlyRecord<string, unknown> =>
  Record.map(module, value => (isArrow(value) ? (...args: ReadonlyArray<unknown>) => stampResult(value(...args), stamp) : stampResult(value, stamp)))

/* oxlint-enable antislop/no-unknown-parameters, antislop/no-unknown-returns, antislop/no-known-value-widening, antislop/no-unsafe-dictionary-type */

/** Every built-in package this process imports from a checkout: its entry is a `.ts` file under a package with a `src/`. */
const hotPackages = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const found: Array<HotPackage> = []
  const resolveLoader = (specifier: string) =>
    Effect.try(() => import.meta.resolve(specifier)).pipe(
      Effect.option,
      Effect.flatMap(resolved =>
        Option.isNone(resolved) || !resolved.value.startsWith('file:')
          ? Effect.succeed(Option.none<string>())
          : path.fromFileUrl(new URL(resolved.value)).pipe(Effect.option),
      ),
    )
  const loaders = yield* Effect.forEach(
    Object.keys(pluginLoaders).filter((key): key is PluginPackageName => key in pluginLoaders),
    name => Effect.map(resolveLoader(name), file => ({ name, file, kind: { kind: 'loader' as const, loader: name } })),
  )
  // A built-in package's entry file comes from the plugin index; a bundle has no checkout to index and watches nothing.
  const indexed = yield* distributionEntryFiles({ home: undefined, ids: distributedBuiltinIds }).pipe(
    Effect.orElseSucceed((): ReadonlyArray<{ readonly package: string; readonly entryPath: string }> => []),
  )
  const entries = indexed.map(row => ({ name: row.package, file: Option.some(row.entryPath), kind: { kind: 'entry' as const } }))
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- once per boot, ~100 cheap stats; order is the tables'
  for (const { name, file: entry, kind } of [...loaders, ...entries]) {
    if (Option.isNone(entry) || !entry.value.endsWith('.ts')) continue
    let root = path.dirname(entry.value)
    while (!(yield* fs.exists(path.join(root, 'package.json'))) && path.dirname(root) !== root) root = path.dirname(root)
    const source = path.join(root, 'src')
    // A package both tables name is reloaded through `loadPlugin`, the path its other built-ins take too.
    if (found.some(each => each.root === root)) continue
    if (yield* fs.exists(source)) found.push({ name, entry: entry.value, root, source, ...kind })
  }

  return found
})

/**
 * What a save may touch that only a new process can serve: every package's `src/` that is not a built-in plugin's, the
 * CLI's, and the lockfile beside them. Watched from the checkout this module runs from.
 */
const coreSources = Effect.fn('hot core sources list')(function* (packages: ReadonlyArray<HotPackage>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('../../..', import.meta.url))
  const pluginRoots = new Set(packages.map(hot => hot.root))
  const names = yield* fs.readDirectory(path.join(root, 'packages')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const candidates = [...names.map(name => path.join(root, 'packages', name)), path.join(root, 'apps', 'cli')].filter(each => !pluginRoots.has(each))
  const sources = yield* Effect.filter(
    candidates.map(each => path.join(each, 'src')),
    directory => fs.exists(directory).pipe(Effect.orElseSucceed(() => false)),
  )
  const watched: Array<{ readonly directory: string; readonly recursive: boolean; readonly matches: (file: string) => boolean }> = sources.map(directory => ({
    directory,
    recursive: true,
    matches: file => isHotSourceFile(path.relative(directory, file)),
  }))
  if (yield* fs.exists(path.join(root, 'pnpm-lock.yaml')).pipe(Effect.orElseSucceed(() => false)))
    watched.push({ directory: root, recursive: false, matches: file => path.basename(file) === 'pnpm-lock.yaml' })

  return { root, watched }
})

/** What a handover started from: when, and every core file then (unknown to a successor its predecessor left none for). */
type Baseline = { readonly since: number; readonly paths: ReadonlyArray<string> | undefined }

/**
 * What a handing-over server leaves in the home for its successor, which removes it once read: when it stopped checking
 * types, every core file then, and the packages saved whose types it had not checked yet.
 */
const HandedOver = Schema.fromJsonString(
  Schema.Struct({
    since: Schema.Number,
    paths: Schema.Array(Schema.String),
    types: Schema.Array(Schema.Struct({ root: Schema.String, name: Schema.String })),
  }),
)

export const watchHotBuiltins = (options: HotBuiltinsOptions) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const digest = yield* Digest.Digest
    const packages = yield* hotPackages
    if (packages.length === 0) return yield* options.report('hot: no built-in plugin sources to watch (a bundle has none); edits need notre serve --restart')
    const graphs = yield* Ref.make(new Map<string, ModuleGraph>())
    /** The packages whose last save was kept out, with the problem their health entry is keyed on. */
    const failing = yield* Ref.make(new Map<string, string>())
    /** The hash of the server code each package runs, where it is known: what a save is compared with (`effectOf`). */
    const running = yield* Ref.make(new Map<string, string>())
    const scope = yield* Effect.scope
    /** Set when this process stays on one revision (`notre serve --pinned`): it follows updates and watches no file. */
    const booted = SourcePin.revision()
    /** The revision each package's graph loads from, under `booted`; a package with none was never reloaded. */
    const revisions = new Map<string, SourceRevision>()

    const graphOf = (hot: HotPackage) =>
      Effect.gen(function* () {
        const known = (yield* Ref.get(graphs)).get(hot.name)
        if (known !== undefined) return known
        const graph = yield* Scope.provide(
          makeModuleGraph({
            root: hot.root,
            cacheDir: path.join(options.cacheDir, hot.name.replace(/[@/]/gu, '_')),
            externalPackages: true,
            revision: booted === undefined ? undefined : () => revisions.get(hot.name),
          }),
          scope,
        )
        yield* Ref.update(graphs, all => new Map(all).set(hot.name, graph))

        return graph
      })

    /**
     * The package's server code: its entry and every file it imports by relative path or by its own name, with their
     * content address. A view under `src/ui/` the server never imports is the web build's to rebuild
     * (`apps/cli/src/hot-web.ts`), not a reason for a new generation.
     */
    const closureOf = (hot: HotPackage) =>
      Effect.flatMap(readWorkspacePackage(hot.root), own =>
        importClosure({
          entry: hot.entry,
          read: file => fs.readFileString(file),
          hash: text => digest.digestHex(Digest.sha256, new TextEncoder().encode(text)),
          own: own.resolve,
        }),
      )

    /** The absolute paths of files a package's closure names. */
    const filesIn = (hot: HotPackage, files: ReadonlyArray<string>) => files.map(file => path.join(path.dirname(hot.entry), file))

    /** Those of `files` saved at or after `since` (epoch milliseconds). */
    const savedSince = (files: ReadonlyArray<string>, since: number) =>
      Effect.filter(
        files,
        file =>
          fs.stat(file).pipe(
            Effect.map(info => Option.exists(info.mtime, mtime => mtime.getTime() >= since)),
            Effect.orElseSucceed(() => false),
          ),
        { concurrency: 16 },
      )

    /**
     * Records the code each package booted with, so the first save after a boot is compared too. Only a package none of
     * whose files was saved since the process started is known to run what its files hold (the two seconds allow for a
     * file system that keeps whole ones); any other reloads on its first save.
     */
    const recordBooted = Effect.forEach(
      packages,
      hot =>
        Effect.gen(function* () {
          const closure = yield* closureOf(hot)
          if ((yield* savedSince(filesIn(hot, closure.files), globalThis.performance.timeOrigin - 2_000)).length > 0) return
          yield* Ref.update(running, all => (all.has(hot.name) ? all : new Map(all).set(hot.name, closure.hash)))
        }).pipe(Effect.ignore),
      { concurrency: 2, discard: true },
    )

    /** The files of `hot` a save touched, for the hint: the ones a person fixes. */
    const filesOf = (hot: HotPackage, files: ReadonlyArray<string>) => {
      const own = files.filter(file => file.startsWith(`${path.relative(path.dirname(path.dirname(hot.root)), hot.root)}${path.sep}`))
      return own.length === 0 ? files : own
    }

    const reportChange = (change: Omit<HotChange, 'at'>) =>
      Effect.flatMap(Clock.currentTimeMillis, at => (options.reportChange === undefined ? Effect.void : options.reportChange({ ...change, at })))

    /** One package kept out: its own health entry (`hot:<package>`), so another package's next save never answers it. */
    const kept = (hot: HotPackage, files: ReadonlyArray<string>, reason: string) =>
      Effect.gen(function* () {
        const problem = `the edit to ${hot.name} was not loaded and the previous version keeps serving: ${reason}`
        yield* options.report(`hot: ${problem}`)
        yield* reportChange({
          kind: 'plugin',
          what: hot.name,
          file: filesOf(hot, files).join(', ') || null,
          result: 'failed',
          detail: reason,
        })
        const previous = (yield* Ref.get(failing)).get(hot.name)
        // A new problem replaces the old entry: the old one is answered, so health lists what is wrong now only.
        if (previous !== undefined && previous !== problem)
          yield* options.reportHealth({ source: `hot:${hot.name}`, problem: previous, hint: 'A later save changed the problem.', status: 'recovered' })
        yield* Ref.update(failing, all => new Map(all).set(hot.name, problem))
        yield* options.reportHealth({
          source: `hot:${hot.name}`,
          problem,
          hint:
            booted === undefined
              ? `Fix ${filesOf(hot, files).join(', ')} and save it again: the next save that loads replaces the version serving now.`
              : 'The next update tries it again; notre serve --restart loads it in a new server.',
          error: reason,
        })
      })

    /** Answers a package's health entry, if a save of it was kept out before; says whether there was one. */
    const answered = (hot: HotPackage, hint: string) =>
      Effect.gen(function* () {
        const problem = (yield* Ref.get(failing)).get(hot.name)
        if (problem === undefined) return false
        yield* Ref.update(failing, all => new Map([...all].filter(([each]) => each !== hot.name)))
        yield* options.reportHealth({ source: `hot:${hot.name}`, problem, hint, status: 'recovered' })

        return true
      })

    /** A save that left a package's code as it runs: nothing reloads, and an edit kept out before was put back. */
    const unchanged = (hot: HotPackage, files: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        yield* options.report(`hot: ${files.join(', ')} saved; ${hot.name} already runs this code, so nothing was reloaded`)
        if (!(yield* answered(hot, 'The edit was restored: the files hold the code that runs.'))) return
        // The open pages show the last change: without this one they would keep saying the edit failed.
        yield* reportChange({ kind: 'plugin', what: hot.name, file: files.join(', ') || null, result: 'reloaded', detail: null })
      })

    const restoreLoader = (name: PluginPackageName, previous: ReturnType<typeof reloadPlugin>) => () => void reloadPlugin(name, previous)
    const restoreEntry = (id: string, previous: ReturnType<typeof reloadBuiltinLoad>) => () => void reloadBuiltinLoad(id, previous)

    /** The package's entry imported afresh and stamped; a module that does not even evaluate fails here, before any swap. */
    const prepare = (hot: HotPackage) =>
      Effect.gen(function* () {
        const graph = yield* graphOf(hot)
        yield* graph.invalidate
        // Hashed before the import: a save landing in between is imported under the older hash, so its own event reloads.
        const { hash } = yield* closureOf(hot)
        const stamp = hash.slice(0, 12)
        const module = yield* graph.import(hot.entry)
        if (hot.kind === 'loader') {
          const fresh = stampModule(module, stamp)
          // SAFETY: the module is this package's own entry, imported from the same file `loadPlugin` names; only its plugins'
          // versions differ, which no caller reads through the module's type.
          return {
            hot,
            hash,
            stamp,
            install: () =>
              restoreLoader(
                hot.loader,
                reloadPlugin(hot.loader, () => Promise.resolve(fresh as never)),
              ),
          }
        }
        // A package may carry several entries (processes and its supervisor): each reloads under its own id.
        const declared = Object.values(module).filter(isBuiltinEntry)
        if (declared.length === 0) return yield* Effect.fail(`${hot.entry} exports no built-in entry (an object with an id and a load)`)

        const install = () => {
          const restores = declared.map(entry => {
            const load = (config: never) => Promise.resolve(stampResult(entry.load(config), stamp))
            // SAFETY: the stamped load answers what the entry's own load answers, plugins with a longer version.
            return restoreEntry(entry.id, reloadBuiltinLoad(entry.id, load as never))
          })
          return () => restores.forEach(restore => restore())
        }
        return { hot, hash, stamp, install }
      }).pipe(Effect.mapError(error => (error instanceof Error ? error.message : String(error))))

    type Prepared = Effect.Success<ReturnType<typeof prepare>>

    const host = yield* Host
    const memoryBoundMb = yield* megabytesSetting(options.memoryBoundMb, 'NOTRECODE_HOT_MEMORY_BOUND_MB', 64)
    const rssCeilingMb = yield* megabytesSetting(options.rssCeilingMb, 'NOTRECODE_HOT_RSS_CEILING_MB', 2048)
    /** The heap after each settled reload but the first, the last `heapWindow` of them; and the baseline (`memoryBoundMb`). */
    const heapSamples = yield* Ref.make<{ readonly reloads: number; readonly recent: ReadonlyArray<number>; readonly baseline: number | undefined }>({
      reloads: 0,
      recent: [],
      baseline: undefined,
    })
    const memoryHandedOver = yield* Ref.make(false)

    /** Why this server should hand over now, or nothing: its RSS past the ceiling, or its heap held past its bound. */
    const memoryVerdict = Effect.gen(function* () {
      const usage = yield* host.memory
      if (rssCeilingMb > 0 && megabytes(usage.rss) >= rssCeilingMb)
        return Option.some(`this server grew to ${megabytes(usage.rss)} MB of RSS (ceiling ${rssCeilingMb} MB)`)
      if (memoryBoundMb === 0) return Option.none<string>()
      const samples = yield* Ref.updateAndGet(heapSamples, previous => {
        const reloads = previous.reloads + 1
        // The first reload builds the module graph and its transform cache: not a leak.
        if (reloads === 1) return { ...previous, reloads }
        const recent = [...previous.recent, usage.heapUsed].slice(-heapWindow)
        const full = recent.length === heapWindow
        return { reloads, recent, baseline: previous.baseline ?? (full ? Math.min(...recent) : undefined) }
      })

      if (samples.baseline === undefined || samples.recent.length < heapWindow) return Option.none<string>()
      const grewMb = megabytes(Math.min(...samples.recent) - samples.baseline)
      if (grewMb < memoryBoundMb) return Option.none<string>()
      return Option.some(
        `this server's heap grew ${grewMb} MB over its ${megabytes(samples.baseline)} MB baseline and stayed there for ${heapWindow} reloads (bound +${memoryBoundMb} MB)`,
      )
    })

    /**
     * Hands the address to a fresh server on the same code once this one leaks past its bound. Node never unloads an ES
     * module, so what a reload leaves stays; a successor starts clean and the open pages reconnect (the S5 handoff),
     * keeping what they show.
     */
    const checkMemory = Effect.gen(function* () {
      if (options.onCoreEdit === undefined) return
      if (yield* Ref.get(memoryHandedOver)) return
      const verdict = yield* memoryVerdict
      if (Option.isNone(verdict)) return
      yield* Ref.set(memoryHandedOver, true)
      // A server on one revision watches no save and checks no types: its successor has nothing to take over.
      if (booted === undefined) yield* leaveRecord({ since: yield* Clock.currentTimeMillis, paths: yield* listCore })
      yield* options.report(`hot: ${verdict.value}; handing it over to a fresh one on the same code`)
      const outcome = yield* Effect.result(options.onCoreEdit('the memory bound'))
      if (outcome._tag === 'Success') return yield* options.report(`hot: ${outcome.success}`)
      yield* Ref.set(memoryHandedOver, false)
      if (booted === undefined) yield* servesOn
      yield* options.report(`hot: the server was not handed over (${outcome.failure.message}); it keeps serving the code it booted with`)
    })

    /** Serves `ready` in one generation, or fails with the apply's reason and leaves `loadPlugin` as it was. */
    const swap = (ready: ReadonlyArray<Prepared>) =>
      Effect.gen(function* () {
        const restores = ready.map(each => each.install())
        // A file the entry imports lazily evaluates only here, and its throw is a defect (B8): it is this save's failure too.
        const applied = yield* Effect.exit(options.apply)
        if (Exit.isSuccess(applied)) return true
        // The generation that serves still runs the modules it was built from; the next apply (a config edit) must too.
        for (const restore of restores) restore()
        const failure = Cause.squash(applied.cause)
        return yield* Effect.fail(failure instanceof Error ? failure.message : String(failure))
      })

    /**
     * One save's packages: those that import are swapped together (one generation); when that generation is rejected,
     * each is tried alone, so a good edit is served even when another package saved with it is broken, and only the
     * broken ones are kept out, each under its own health entry.
     */
    const reload = (changed: ReadonlyArray<HotPackage>, files: ReadonlyArray<string>, revision?: SourceRevision) =>
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis
        const before = new Map(revisions)
        if (revision !== undefined) for (const hot of changed) revisions.set(hot.name, revision)
        /** A package kept out still serves its earlier modules: what those load later comes from their revision again. */
        const keptOut = (hot: HotPackage, reason: string) =>
          Effect.gen(function* () {
            yield* kept(hot, files, reason)
            const earlier = before.get(hot.name)
            if (revision === undefined || earlier === undefined) return
            revisions.set(hot.name, earlier)
            yield* Effect.flatMap(graphOf(hot), graph => graph.invalidate).pipe(Effect.ignore)
          })
        const attempts = yield* Effect.forEach(changed, hot => Effect.result(prepare(hot)))
        const ready: Array<Prepared> = []
        for (const [index, attempt] of attempts.entries()) {
          const hot = changed[index]
          if (hot === undefined) continue
          if (attempt._tag === 'Success') ready.push(attempt.success)
          else yield* keptOut(hot, attempt.failure)
        }
        if (ready.length === 0) return
        const together = yield* Effect.result(swap(ready))
        const served: Array<Prepared> = []
        if (together._tag === 'Success') served.push(...ready)
        else if (ready.length === 1 && ready[0] !== undefined) yield* keptOut(ready[0].hot, together.failure)
        else
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each try swaps the kernel; one at a time
          for (const each of ready) {
            const alone = yield* Effect.result(swap([each]))
            if (alone._tag === 'Success') served.push(each)
            else yield* keptOut(each.hot, alone.failure)
          }
        if (served.length === 0) return
        yield* Ref.update(running, all => new Map([...all, ...served.map(each => [each.hot.name, each.hash] as const)]))
        const took = (yield* Clock.currentTimeMillis) - started
        yield* options.report(`hot: reloaded ${served.map(each => `${each.hot.name}@hot.${each.stamp}`).join(', ')} in ${took} ms, no restart`)
        yield* reportChange({
          kind: 'plugin',
          what: served.map(each => each.hot.name).join(', '),
          file: files.join(', ') || null,
          result: 'reloaded',
          detail: `${took} ms`,
        })
        yield* Effect.forEach(served, each => answered(each.hot, 'A later save loaded.'), { discard: true })
        yield* options.onReload ?? Effect.void
        yield* checkMemory
      })

    type Save = { readonly hot: HotPackage; readonly file: string }
    const nameOf = (event: Save) => path.relative(path.dirname(path.dirname(event.hot.root)), event.file)
    const namesOf = (batch: ReadonlyArray<Save>) => [...new Set(batch.map(nameOf))].join(', ')
    /** A view: the web build serves it and reports it (`apps/cli/src/hot-web.ts`). */
    const isView = (event: Save) => event.file.startsWith(`${path.join(event.hot.source, 'ui')}${path.sep}`)
    /** One reload at a time: a save the watcher hears and one a successor replays never swap the kernel together. */
    const serving: HotGate['serving'] = options.gate?.serving ?? (yield* Semaphore.make(1)).withPermit
    /** What the saves in `batch` did to `hot`: nothing it imports, the code it runs already, or an edit to load. */
    const effectOf = (hot: HotPackage, batch: ReadonlyArray<Save>) =>
      closureOf(hot).pipe(
        Effect.flatMap(closure =>
          Effect.map(Ref.get(running), known => {
            // A deleted file is no longer in the graph, but what imports it still names it: that is an edit, and it breaks.
            const graph = new Set(filesIn(hot, [...closure.files, ...closure.missing]))
            if (!batch.some(event => event.hot === hot && graph.has(event.file))) return 'not-imported' as const
            return known.get(hot.name) === closure.hash ? ('unchanged' as const) : ('edited' as const)
          }),
        ),
        // An entry that cannot be read is an edit in progress: the import reports it.
        Effect.orElseSucceed(() => 'edited' as const),
      )
    /**
     * The saves of one batch: only a package whose server code changed reloads; a file it does not import (a view, a
     * fixture), or one saved with the bytes that run already, leaves it be. Answers the saves that may have changed what
     * runs, for `tellHeld`. Its caller holds the turn (`serving`).
     */
    const serveSaves = (batch: ReadonlyArray<Save>, revision?: SourceRevision) =>
      Effect.gen(function* () {
        const touched = [...new Set(batch.map(event => event.hot))]
        const effects = new Map(yield* Effect.forEach(touched, hot => Effect.map(effectOf(hot, batch), effect => [hot, effect] as const)))
        const packagesWith = (effect: 'unchanged' | 'edited') => touched.filter(hot => effects.get(hot) === effect)
        const idle = batch.filter(event => effects.get(event.hot) === 'not-imported' && !isView(event))
        if (idle.length > 0) yield* options.report(`hot: ${namesOf(idle)} saved; the running plugin does not import it, so nothing was reloaded`)
        yield* Effect.forEach(packagesWith('unchanged'), hot => unchanged(hot, [...new Set(batch.filter(event => event.hot === hot).map(nameOf))]), {
          discard: true,
        })
        const changed = packagesWith('edited')
        if (changed.length > 0) yield* reload(changed, [...new Set(batch.filter(event => changed.includes(event.hot)).map(nameOf))], revision)

        return batch.filter(event => effects.get(event.hot) !== 'unchanged')
      })
    /**
     * Says which saved files another package loaded too: the reload replaced the plugin's own copy only, so that package
     * runs the earlier one until a restart.
     */
    const tellHeld = (batch: ReadonlyArray<Save>) =>
      Effect.gen(function* () {
        const saves = batch.filter(event => !isView(event))
        if (saves.length === 0) return
        const holders = yield* otherHolders(cores.root)
        const held = saves.filter(event => holders(event.file).length > 0)
        if (held.length === 0) return
        const by = [...new Set(held.flatMap(event => holders(event.file)))].sort()
        const others = by.length > 3 ? `${by.slice(0, 3).join(', ')} and ${by.length - 3} more` : by.join(', ')
        const detail = `${others} still run${by.length === 1 ? 's' : ''} the earlier copy`
        yield* options.report(`hot: ${namesOf(held)}: ${detail}; notre serve --restart applies it there`)
        yield* reportChange({
          kind: 'plugin',
          what: [...new Set(held.map(event => event.hot.name))].join(', '),
          file: namesOf(held),
          result: 'restart-needed',
          detail,
        })
      }).pipe(Effect.catch(error => options.report(`hot: whether another package holds the saved file is unknown (${error.message})`)))
    /** Every built-in source file saved at or after `since`. */
    const builtinsSavedSince = Effect.fn('hot builtin changes')(function* (since: number) {
      const saved = yield* Effect.forEach(
        packages,
        hot =>
          fs.readDirectory(hot.source, { recursive: true }).pipe(
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
            Effect.flatMap(names =>
              savedSince(
                names.filter(isHotSourceFile).map(name => path.join(hot.source, name)),
                since,
              ),
            ),
            Effect.map(files => files.map(file => ({ hot, file }))),
          ),
        { concurrency: 8 },
      )

      return saved.flat()
    })

    if (booted !== undefined) {
      const follow = yield* makeUpdateFollower({ booted, read: () => readSourceRevision({ root: booted.root }) })
      const serves = Effect.fn('hot update served')(function* (commit: string) {
        // Held again already: the next update answers when it lets go.
        if (options.gate !== undefined && !(yield* options.gate.held)) yield* SubscriptionRef.set(options.gate.serves, commit)
      })
      const update = Effect.fn('hot update serve')(function* (input: { readonly reload: boolean }) {
        const answer = yield* follow(input)
        if (answer.kind === 'nothing') return yield* serves(answer.commit)
        if (answer.kind === 'restart-due') return
        if (answer.kind === 'restart-owed')
          return yield* options.report(
            `hot: ${answer.files.length} updated files wait for the restart an earlier update needs; notre serve --restart does it now`,
          )
        const files = answer.files.map(file => path.join(booted.root, file))
        const held = yield* Ref.get(failing)
        const batch = packages.flatMap(hot => {
          const own = files.filter(file => file.startsWith(`${hot.source}${path.sep}`) && isHotSourceFile(path.relative(hot.source, file)))

          // A package an earlier update could not load is tried again with this one.
          return (own.length === 0 && held.has(hot.name) ? [hot.entry] : own).map(file => ({ hot, file }))
        })
        if (batch.length > 0) yield* serveSaves(batch, answer.revision)
        yield* serves(answer.revision.commit)
      })
      if (options.gate !== undefined) {
        yield* options.gate.onRelease(input =>
          serving(update(input)).pipe(
            // An update that breaks in an unforeseen way must not fail the operation that moved the checkout.
            Effect.catchCause(cause => options.report(`hot: the update was not loaded in place, notre serve --restart loads it: ${Cause.pretty(cause)}`)),
            Effect.provideService(Path.Path, path),
            Effect.provideService(FileSystem.FileSystem, fs),
          ),
        )
        yield* options.gate.watch({ directories: packages.map(hot => hot.source), sourceFiles: true })
        yield* serves(booted.commit)
      }
      // A server that watches saves may have left these: this one read every file when it started.
      yield* fs.remove(path.join(options.cacheDir, 'handed-over.json'), { force: true }).pipe(Effect.ignore)
      yield* Effect.forEach(
        options.openHealth === undefined ? [] : yield* options.openHealth,
        ({ source, problem }) => options.reportHealth({ source, problem, hint: 'A server started since on the files as they are now.', status: 'recovered' }),
        { discard: true },
      )
      yield* Effect.forkScoped(recordBooted)
      if (options.servingAgain !== undefined)
        yield* options.servingAgain.pipe(
          Stream.runForEach(() => Ref.set(memoryHandedOver, false)),
          Effect.forkScoped,
        )

      return yield* options.report(`hot: this server stays on revision ${booted.commit.slice(0, 12)} and loads the plugin changes of each update`)
    }

    const gateHeld = options.gate?.held ?? Effect.succeed(false)
    /** The built-in saves heard while an update held the watcher, served or dropped when it lets go. */
    const heldSaves = yield* Ref.make<ReadonlyArray<Save>>([])
    if (options.gate !== undefined)
      yield* options.gate.onRelease(input =>
        serving(
          Effect.flatMap(Ref.getAndSet(heldSaves, []), held =>
            input.reload && held.length > 0
              ? serveSaves(held).pipe(Effect.asVoid, Effect.provideService(Path.Path, path), Effect.provideService(FileSystem.FileSystem, fs))
              : Effect.void,
          ),
        ),
      )
    const cores = yield* coreSources(packages)
    const typecheck = yield* startHotTypecheck({ root: cores.root, report: options.report, reportHealth: options.reportHealth })
    /** The package a type check's health entry names, while the checkout still has it. */
    const packageNamed = (name: string) =>
      Effect.gen(function* () {
        const hot = packages.find(each => each.name === name)
        const found: TypecheckedPackage = { name, root: hot?.root ?? path.resolve(cores.root, name) }
        const present = yield* fs.exists(path.join(found.root, 'package.json')).pipe(Effect.orElseSucceed(() => false))

        return Option.liftPredicate(found, () => present)
      })
    // What an earlier server left open. Its type errors are checked again; a package's kept-out edit is over, because this
    // server read the files as they are now when it booted.
    const inherited = new Set<string>()
    yield* Effect.forEach(
      options.openHealth === undefined ? [] : yield* options.openHealth,
      ({ source, problem }) =>
        Effect.gen(function* () {
          const named = source.startsWith(typesSourcePrefix) ? yield* packageNamed(source.slice(typesSourcePrefix.length)) : Option.none<TypecheckedPackage>()
          // One problem per package, the newest: an older one is no longer what a check would answer.
          if (Option.isNone(named) || inherited.has(source))
            return yield* options.reportHealth({ source, problem, hint: 'A server started since on the files as they are now.', status: 'recovered' })
          inherited.add(source)
          yield* typecheck.inherit({ package: named.value, problem })
        }),
      { discard: true },
    )
    /** Serves the saves heard, or keeps them while an update holds: asked within the turn, so `hold` never misses a reload about to start. */
    const serveUnlessHeld = (batch: ReadonlyArray<Save>) =>
      serving(
        Effect.flatMap(gateHeld, held =>
          held
            ? Ref.update(heldSaves, saves => [...saves, ...batch]).pipe(Effect.as([]))
            : typecheck.queue([...new Set(batch.map(event => event.hot))]).pipe(Effect.andThen(serveSaves(batch))),
        ),
      )
    /** The web UI's own sources: the CLI's watch child rebuilds them (`apps/cli/src/hot-web.ts`), and their types are checked here. */
    const webSources = path.join(cores.root, 'apps', 'web', 'src')
    const hasWebSources = yield* fs.exists(webSources).pipe(Effect.orElseSucceed(() => false))
    // Every watcher is installed before this returns, so a save made once the server answers is never missed.
    const ready = yield* Deferred.make<void>()
    let installed = 0
    const onReady = () => {
      installed += 1
      if (installed === packages.length + cores.watched.length + (hasWebSources ? 1 : 0)) Deferred.doneUnsafe(ready, Effect.void)
    }
    /** Every core file there is now. */
    const listCore = Effect.map(
      Effect.forEach(cores.watched, core =>
        fs.readDirectory(core.directory, { recursive: core.recursive }).pipe(
          Effect.map(names => names.map(name => path.join(core.directory, name)).filter(core.matches)),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
      ),
      lists => lists.flat(),
    )
    const handedOverFile = path.join(options.cacheDir, 'handed-over.json')
    /** Set once a core edit handed the server over: this process drains now, and its successor watches the next save. */
    const handedOver = yield* Ref.make(false)
    /** What the last handover started from: when, and every core file then. */
    const baseline = yield* Ref.make<Baseline | undefined>(undefined)
    /** Stops checking types and leaves the successor what it needs to take over (`HandedOver`). */
    const leaveRecord = (from: { readonly since: number; readonly paths: ReadonlyArray<string> }) =>
      typecheck.pause.pipe(
        Effect.andThen(typecheck.unfinished),
        Effect.flatMap(types =>
          fs
            .makeDirectory(options.cacheDir, { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(handedOverFile, Schema.encodeSync(HandedOver)({ ...from, types })))),
        ),
        Effect.ignore,
      )
    /** This server serves on: what it left is void, and it checks types again. Not while its other reason to hand over still runs. */
    const servesOn = Effect.gen(function* () {
      if ((yield* Ref.get(handedOver)) || (yield* Ref.get(memoryHandedOver))) return
      yield* fs.remove(handedOverFile, { force: true }).pipe(Effect.ignore)
      yield* typecheck.resume
    })
    const handOver = (files: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const queueTypes = Effect.forEach(files, each => typecheckSavedFile({ root: cores.root, file: path.resolve(cores.root, each), typecheck }), {
          discard: true,
        })
        const [file = ''] = files
        if (options.onCoreEdit === undefined) {
          yield* queueTypes
          yield* options.report(`hot: ${file} is core code; it applies after notre serve --restart`)
          return yield* reportChange({ kind: 'core', what: 'Core', file: files.join(', ') || null, result: 'restart-needed', detail: null })
        }
        const already = yield* Ref.getAndSet(handedOver, true)
        // Paused first: this save's check is the successor's, and one started here would only make that one wait.
        if (!already) yield* typecheck.pause
        yield* queueTypes
        if (already) return
        const since = yield* Clock.currentTimeMillis
        const paths = yield* listCore
        yield* Ref.set(baseline, { since, paths })
        yield* leaveRecord({ since, paths })
        yield* options.report(`hot: ${file} is core code; handing this server over to one on the new code`)
        const outcome = yield* Effect.result(options.onCoreEdit(file))
        if (outcome._tag === 'Success') {
          yield* options.report(`hot: ${outcome.success}`)
          return yield* reportChange({ kind: 'core', what: 'Core', file: files.join(', ') || null, result: 'handed-over', detail: outcome.success })
        }
        yield* Ref.set(handedOver, false)
        yield* servesOn
        yield* options.report(`hot: the server was not handed over (${outcome.failure.message}); it keeps serving the code it booted with`)
        yield* reportChange({ kind: 'core', what: 'Core', file: files.join(', ') || null, result: 'failed', detail: outcome.failure.message })
      })
    /**
     * Every core file changed since `from`: its paths that are gone, and those saved at or after its time. A save a
     * handing-over server ignored and its successor was not yet watching (or a successor that died never served) is still
     * served, by one more takeover.
     */
    const changedSince = Effect.fn('hot core changes')(function* (from: Baseline) {
      const listed = yield* listCore
      const present = new Set(listed)
      const gone = from.paths?.filter(file => !present.has(file)) ?? []

      return [...gone, ...(yield* savedSince(listed, from.since))]
    })
    const replay = (from: Baseline) =>
      Effect.flatMap(changedSince(from), files => (files.length === 0 ? Effect.void : handOver(files.map(file => path.relative(cores.root, file)))))
    // A successor that died (or was rolled back) leaves this server serving: it watches core saves again, serves the ones it
    // ignored meanwhile, and its memory bound holds again (the next reload past it hands over once more).
    if (options.servingAgain !== undefined)
      yield* options.servingAgain.pipe(
        Stream.runForEach(() =>
          Effect.gen(function* () {
            const from = yield* Ref.get(baseline)
            yield* Ref.set(handedOver, false)
            yield* Ref.set(memoryHandedOver, false)
            yield* servesOn
            yield* options.report('hot: the next server did not take over; this one serves on and hands over on the next core save')
            if (from !== undefined) yield* replay(from)
          }),
        ),
        Effect.forkScoped,
      )
    yield* Stream.mergeAll(
      cores.watched.map(core =>
        watchTree({ root: core.directory, recursive: core.recursive, onReady }).pipe(
          Stream.map(event => (path.isAbsolute(event.path) ? event.path : path.join(core.directory, event.path))),
          Stream.filter(core.matches),
          Stream.catch(error =>
            Stream.fromEffect(options.report(`hot: ${core.directory} is not watched (${error.message}); its edits need notre serve --restart`)).pipe(
              Stream.tap(() => Effect.sync(onReady)),
              Stream.drain,
            ),
          ),
        ),
      ),
      { concurrency: 'unbounded' },
    ).pipe(
      Stream.groupedWithin(1_000, '300 millis'),
      Stream.runForEach(batch => Effect.flatMap(gateHeld, held => (held ? Effect.void : handOver(batch.map(file => path.relative(cores.root, file)))))),
      Effect.forkScoped,
    )
    yield* Stream.mergeAll(
      packages.map(hot =>
        watchTree({ root: hot.source, recursive: true, onReady }).pipe(
          Stream.map(event => ({ hot, file: path.isAbsolute(event.path) ? event.path : path.join(hot.source, event.path) })),
          Stream.filter(event => isHotSourceFile(path.relative(hot.source, event.file))),
          // A package whose directory cannot be watched is left out and said so; the others keep reloading.
          Stream.catch(error =>
            Stream.fromEffect(options.report(`hot: ${hot.name} is not watched (${error.message}); its edits need notre serve --restart`)).pipe(
              Stream.tap(() => Effect.sync(onReady)),
              Stream.drain,
            ),
          ),
        ),
      ),
      { concurrency: 'unbounded' },
    ).pipe(
      // One editor save fires several events, and a formatter rewrites several files: one reload for all of them.
      Stream.groupedWithin(1_000, '100 millis'),
      Stream.runForEach(batch =>
        serveUnlessHeld(batch).pipe(
          Effect.flatMap(tellHeld),
          // One save that breaks in an unforeseen way must not end the watch of every built-in (B8): say it, keep watching.
          Effect.catchCause(cause => options.report(`hot: a save could not be served, and later saves still are: ${Cause.pretty(cause)}`)),
        ),
      ),
      Effect.forkScoped,
    )
    if (hasWebSources)
      yield* watchHotTypecheck({ root: cores.root, directory: webSources, typecheck, onReady }).pipe(
        Effect.catch(error => Effect.andThen(Effect.sync(onReady), options.report(`hot: apps/web/src type checks stopped (${error.message})`))),
        Effect.forkScoped,
      )
    yield* Deferred.await(ready).pipe(Effect.timeoutOption('30 seconds'))
    if (options.gate !== undefined) yield* options.gate.watch({ directories: packages.map(hot => hot.source), sourceFiles: true })
    yield* options.report(`hot: watching the sources of ${packages.length} built-in plugin packages and ${cores.watched.length} core places`)
    yield* Effect.forkScoped(recordBooted)
    // A takeover's successor: a save made since it started may have reached neither server (R4, B5). A core save hands
    // over once more (that server imports every built-in afresh); a built-in saved after this one imported it reloads here.
    const since = options.hotSince
    if (since !== undefined) {
      const left = Option.getOrUndefined(yield* fs.readFileString(handedOverFile).pipe(Effect.flatMap(Schema.decodeUnknownEffect(HandedOver)), Effect.option))
      // Read once: a later takeover that leaves none (`notre serve --restart`) must not find this one's.
      yield* fs.remove(handedOverFile, { force: true }).pipe(Effect.ignore)
      yield* Effect.gen(function* () {
        // The types the server before this one left unchecked, and those of the saves it heard after it stopped checking.
        const typesSince = left?.since ?? since
        const webFiles = yield* fs.readDirectory(webSources, { recursive: true }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        const webSaves = yield* savedSince(
          webFiles.filter(isHotSourceFile).map(name => path.join(webSources, name)),
          typesSince,
        )
        yield* typecheck.queue([...(left?.types ?? []), ...(yield* builtinsSavedSince(typesSince)).map(each => each.hot)])
        yield* Effect.forEach(webSaves.slice(0, 1), file => typecheckSavedFile({ root: cores.root, file, typecheck }), { discard: true })
        yield* replay({ since, paths: left?.paths })
        if (yield* Ref.get(handedOver)) return
        yield* Effect.flatMap(builtinsSavedSince(since), serveUnlessHeld)
      }).pipe(Effect.forkScoped)
    }
  }).pipe(Effect.provide(Digest.layerWebCrypto))
