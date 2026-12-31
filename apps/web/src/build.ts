import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Option, Path, Queue, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { build } from 'vite'
import { BuildInputs, inputsFile } from './build-inputs.ts'
import { OldAssets } from './old-assets.ts'
import { TransformMemo } from './transform-memo.ts'
import { hotBuildDefine, webViteConfig } from './vite-config.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { HeavyRuns } from '@notrecode/host'

const packageDirectory = `${import.meta.dirname}/..`
const repositoryRoot = `${import.meta.dirname}/../../..`

interface BuiltAsset {
  readonly fileName: string
  readonly kind: 'asset'
  readonly text: string
}

/** A JavaScript chunk, with what decides when the page loads it and which modules it holds. */
export interface BuiltChunk {
  readonly fileName: string
  readonly kind: 'chunk'
  readonly text: string
  readonly isEntry: boolean
  /** Loaded by an `import()`, not with the page. */
  readonly isDynamicEntry: boolean
  /** The chunks this one imports statically: the page loads them with it. */
  readonly imports: ReadonlyArray<string>
  /** Each module's id and its rendered length before minification. */
  readonly modules: ReadonlyArray<{ readonly id: string; readonly renderedBytes: number }>
}

export type BuiltFile = BuiltAsset | BuiltChunk

/**
 * The production build of the web UI, with the dev server's plugins. `write: false` keeps the output in memory, so a
 * test can read what would ship without touching `dist/`.
 *
 * "Production" is pinned for the build's own run: Vite decides `isProduction` from `process.env.NODE_ENV` (it ignores
 * `mode` for it), and a test runner sets that to `test`. A build under `test` is not the artifact anyone downloads, and
 * it is bigger rather than smaller: measured 2026-11-30 on this commit, the chunk text is 3 406 325 B against
 * 3 235 106 B in one extra chunk, because xstate picks its `development` build and `@effect/ui-devtools` stays in the
 * graph — which `test/bundle-budget.test.ts` fails on. The script, the budget test and the CLI's embedded assets now
 * measure the same artifact, whichever process runs the build.
 *
 * `outDir` writes somewhere other than `apps/web/dist`, which is what `tooling/cache/build-bundle.ts` restores into: a
 * staging directory nobody else reads, so a cached build and the shared `dist/` never race. The path is resolved by Vite
 * against the app's root, like `dist` is.
 */
export const buildWeb = Effect.fn('web build')(function* (options: {
  readonly write: boolean
  readonly outDir?: string | undefined
  /** `false` keeps names, for a CPU profile of the built page (`verification/bench/web-frame`); the shipped build is minified. */
  readonly minify?: boolean
}) {
  // A web build is heavy work on the machine its owner is using (orchestrator's decision, 2026-12-22; the owner may
  // veto): it takes a slot, or inherits the one a test run around it holds. It waits for that slot rather than failing:
  // an auto-update and the CLI's own embedded assets are builds nobody can retry by hand, so a queue must never be the
  // reason an update does not happen. Its own Node services, because a build never takes them from a test's scope.
  //
  // The slot goes back the moment this build ends, and `--watch` (`notre serve --hot`) holds none between builds: it
  // rebuilds through `watchWeb`, which asks the machine for nothing.
  const admission = yield* HeavyRuns.admit({
    env: globalThis.process?.env ?? {},
    command: 'web build',
    workspace: packageDirectory,
    fleet: 'node --run test:remote -- unit --changed',
    // No deadline: a build waits as long as the machine is busy, and the slot owner in front of it is a live run.
    waitMs: Number.POSITIVE_INFINITY,
  }).pipe(Effect.provide(NodeServices.layer))
  const env = globalThis.process?.env
  const mine = admission._tag === 'Admitted' ? admission.token : undefined
  const before = env?.[HeavyRuns.heavySlotVariable]
  if (mine !== undefined && env !== undefined) env[HeavyRuns.heavySlotVariable] = mine
  const freed =
    mine === undefined
      ? Effect.void
      : Effect.gen(function* () {
          // Released by token, not by pid: this process outlives the build (a script that builds twice, an update that keeps
          // serving), and a slot held in between would block the queue for a build that already ended.
          yield* HeavyRuns.release({ env: env ?? {}, token: mine }).pipe(Effect.provide(NodeServices.layer), Effect.ignore)
          if (env === undefined) return
          if (before === undefined) delete env[HeavyRuns.heavySlotVariable]
          else env[HeavyRuns.heavySlotVariable] = before
        })
  const config = webViteConfig({ root: packageDirectory })
  const result = yield* Effect.promise(async () => {
    const previous = globalThis.process.env['NODE_ENV']
    globalThis.process.env['NODE_ENV'] = 'production'
    try {
      return await build({
        ...config,
        build: {
          ...config.build,
          outDir: options.outDir ?? 'dist',
          emptyOutDir: true,
          write: options.write,
          // `true` is Vite's default minifier (`oxc`).
          minify: options.minify ?? true,
        },
      })
    } finally {
      if (previous === undefined) delete globalThis.process.env['NODE_ENV']
      else globalThis.process.env['NODE_ENV'] = previous
    }
  }).pipe(Effect.ensuring(freed))

  const outputs = Array.isArray(result) ? result : 'output' in result ? [result] : []
  return outputs.flatMap(output =>
    output.output.map((file): BuiltFile =>
      file.type === 'asset'
        ? { fileName: file.fileName, kind: 'asset', text: typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source) }
        : {
            fileName: file.fileName,
            kind: 'chunk',
            text: file.code,
            isEntry: file.isEntry,
            isDynamicEntry: file.isDynamicEntry,
            imports: file.imports,
            modules: Object.entries(file.modules).map(([id, module]) => ({ id, renderedBytes: module.renderedLength })),
          },
    ),
  )
})

/**
 * `--watch` (`notre serve --hot`): the production build unminified (a local page; minifying every chunk cost a few tenths
 * of a second per save), rebuilt on every source save into `outDir`. The chunks of the last builds stay
 * (`emptyOutDir: false`, `old-assets.ts`), so a page still drawing an earlier build loads its lazy chunks until it swaps;
 * the server serves the new build once a line says it is complete. Each build prints `web build started` on stdout, then one line:
 * `web build ready <ms>`, or `web build failed: <reason>` (the previous build stays served). Runs while its stdin stays open (a terminal, or the
 * pipe `notre serve --hot` holds), so it never outlives the server that started it.
 */
/** Where a build error points, when Rolldown says: its module and position. An aggregate ("Build failed with 1 error")
 * carries the real ones in `errors`. */
const ErrorPlace = Schema.Struct({
  message: Schema.String,
  id: Schema.optionalKey(Schema.String),
  loc: Schema.optionalKey(Schema.Struct({ file: Schema.optionalKey(Schema.String), line: Schema.Number, column: Schema.Number })),
})
const BuildFailure = Schema.Struct({ message: Schema.String, errors: Schema.optionalKey(Schema.Array(ErrorPlace)) })
const decodeFailure = Schema.decodeUnknownOption(BuildFailure)
const decodePlace = Schema.decodeUnknownOption(ErrorPlace)
const PackageManifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String, exports: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }))
const decodePackageManifest = Schema.decodeUnknownOption(PackageManifest)
const unresolvedIslandImport = /^\[vite\]: Rolldown failed to resolve import "([^"]+)" from "([^"]+)"\.?$/u

/** The source file an unresolved import from the generated table names, through its package's `exports`. */
const pluginIslandSourcePath = Effect.fn('web build plugin island source')(function* (input: { readonly specifier: string; readonly importer: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const table = path.join('apps', 'web', 'src', 'web', 'plugin-islands.gen.ts')
  if (!input.importer.endsWith(`${path.sep}${table}`)) return undefined
  const root = input.importer.slice(0, -(table.length + 1))
  const parts = input.specifier.split('/')
  const nameLength = input.specifier.startsWith('@') ? 2 : 1
  if (parts.length <= nameLength) return undefined
  const packageName = parts.slice(0, nameLength).join('/')
  const exportKey = `./${parts.slice(nameLength).join('/')}`
  for (const folder of ['plugins', 'packages']) {
    const directory = path.join(root, folder)
    const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    for (const entry of entries) {
      const json = yield* fs.readFileString(path.join(directory, entry, 'package.json')).pipe(Effect.option)
      if (Option.isNone(json)) continue
      const manifest = decodePackageManifest(json.value)
      if (Option.isNone(manifest) || manifest.value.name !== packageName) continue
      const target = manifest.value.exports?.[exportKey]
      return typeof target === 'string' ? path.relative(root, path.join(directory, entry, target)) : undefined
    }
  }

  return undefined
})

/** `<file>:<line>:<column> <first line of the message>`, the place first so a terminal makes it a link. */
export const describeBuildError = Effect.fn('web build describe error')(function* (error: Error) {
  const aggregate = decodeFailure(error)
  const first = aggregate._tag === 'Some' ? aggregate.value.errors?.[0] : undefined
  const place = first ?? Option.getOrUndefined(decodePlace(error))
  const text = (place?.message ?? error.message).split('\n')[0] ?? ''
  const file = place?.loc?.file ?? place?.id
  const at = place?.loc === undefined ? '' : `:${place.loc.line}:${place.loc.column}`
  const described = file === undefined ? text : `${file}${at} ${text}`
  const unresolved = unresolvedIslandImport.exec(text)
  if (unresolved === null) return described
  const source = yield* pluginIslandSourcePath({ specifier: unresolved[1] ?? '', importer: unresolved[2] ?? '' })

  return source === undefined ? described : `${source}: ${described}`
})

/** Vite answered a one-shot build where `build.watch` asked for a watcher: a Vite that no longer watches this way. */
class WebWatchUnavailable extends Schema.TaggedError<WebWatchUnavailable>()('WebWatchUnavailable', { hint: Schema.String }) {}

const watchWeb = (options: { readonly outDir: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // A watch build rewrites the directory in place: the one-shot build's record no longer describes it.
    yield* fs.remove(path.join(path.resolve(packageDirectory, options.outDir), inputsFile), { force: true }).pipe(Effect.ignore)
    const config = webViteConfig({ root: packageDirectory })
    globalThis.process.env['NODE_ENV'] = 'production'
    // yumcss's transform was ~8 s of a ~9 s rebuild: unchanged modules keep its last answer (`transform-memo.ts`).
    const plugins = (config.plugins ?? []).map(plugin =>
      plugin !== null && typeof plugin === 'object' && 'name' in plugin && plugin.name === 'yumcss:extract-css' ? TransformMemo.wrap(plugin) : plugin,
    )
    const relative = (file: string) => path.relative(repositoryRoot, file)
    const prune = yield* OldAssets.track({ outDir: path.resolve(packageDirectory, options.outDir) })
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    /** `prune` for Rolldown, whose hook waits on a promise. */
    const pruneAfterWrite = (written: ReadonlyArray<string>) => Effect.runPromiseWith(services)(prune(written))
    /**
     * One watcher, running until it has to be closed and started afresh; its answer is why. Rolldown watches a file only once
     * its first run is done (breaker F1), so a first run that read a file saved since it started has missed that save. And it
     * watches a directory by path once (breaker W-B1, Linux): one deleted and recreated is a new directory it never watches, so
     * a build that read a file in a directory made since starts afresh. ext4 hands the new directory the old inode number, so
     * a directory is its inode and its birth time.
     */
    const watchRun = Effect.gen(function* () {
      const startedAt = WallClock.currentTimeMillis()
      const parsed = new Set<string>()
      const directoryIdentities = new Map<string, string>()
      /** When each run ended. */
      const ends = yield* Queue.unbounded<number>()
      const failures = yield* Queue.unbounded<Error>()
      yield* Stream.fromQueue(failures).pipe(
        Stream.runForEach(error => describeBuildError(error).pipe(Effect.flatMap(line => Effect.sync(() => console.log(`web build failed: ${line}`))))),
        Effect.forkScoped,
      )
      const watcher = yield* Effect.promise(() =>
        build({
          ...config,
          plugins: [
            ...plugins,
            {
              name: 'notrecode:watch-inputs',
              moduleParsed: info => void parsed.add(info.id),
            },
            {
              name: 'notrecode:old-assets',
              // Before the build counts as written, so no prune runs beside the next build's writes.
              writeBundle: (_output, bundle) => pruneAfterWrite(Object.keys(bundle)),
            },
          ],
          // Views are swapped while open in this build only: it keeps each drawn instance's Model across a swap.
          define: { ...config.define, [hotBuildDefine]: 'true' },
          build: { ...config.build, outDir: options.outDir, emptyOutDir: false, write: true, minify: false, watch: {} },
        }),
      )
      if (!('on' in watcher))
        return yield* new WebWatchUnavailable({
          hint: 'vite build returned no watcher for build.watch: check the Vite version, then restart notre serve --hot',
        })
      yield* Effect.addFinalizer(() => Effect.promise(() => watcher.close()))
      let started = startedAt
      // Rolldown ends a failed run with END too: only a run without an ERROR is a build the server may serve.
      let failed = false
      watcher.on('event', event => {
        if (event.code === 'START') {
          started = WallClock.currentTimeMillis()
          failed = false
          console.log('web build started')
        }
        if (event.code === 'BUNDLE_END') return event.result.close()
        if (event.code === 'END') {
          if (!failed) console.log(`web build ready ${WallClock.currentTimeMillis() - started}`)
          Queue.offerUnsafe(ends, WallClock.currentTimeMillis())
        }
        if (event.code === 'ERROR') {
          failed = true
          Queue.offerUnsafe(failures, event.error)
          return event.result.close()
        }
      })
      /** The files the build that just ended parsed, and then forgets them. */
      const parsedFiles = () => {
        const files = [...parsed].map(id => id.replace(/\?.*$/u, '')).filter(file => path.isAbsolute(file))
        parsed.clear()
        return files
      }
      /** The first directory of `files` that is not the one this watcher first saw at its path. */
      const recreatedDirectory = (files: ReadonlyArray<string>) =>
        Effect.map(
          Effect.forEach(new Set(files.map(file => path.dirname(file))), directory =>
            fs.stat(directory).pipe(
              Effect.map(info => ({
                directory,
                identity: Option.isSome(info.ino) && Option.isSome(info.birthtime) ? `${info.ino.value}@${info.birthtime.value.getTime()}` : undefined,
              })),
              Effect.orElseSucceed(() => ({ directory, identity: undefined })),
            ),
          ),
          found => {
            const changed = found.find(entry => {
              const seen = directoryIdentities.get(entry.directory)
              return entry.identity !== undefined && seen !== undefined && seen !== entry.identity
            })
            for (const entry of found) if (entry.identity !== undefined) directoryIdentities.set(entry.directory, entry.identity)
            return Option.fromUndefinedOr(changed?.directory)
          },
        )
      const firstEnded = yield* Queue.take(ends)
      const firstFiles = parsedFiles()
      const [saved] = yield* Effect.filter(firstFiles, file =>
        fs.stat(file).pipe(
          // A save after the run ended is one this watcher sees.
          Effect.map(info => Option.exists(info.mtime, mtime => mtime.getTime() >= startedAt && mtime.getTime() < firstEnded)),
          Effect.orElseSucceed(() => false),
        ),
      )
      if (saved !== undefined) return `${relative(saved)} was saved during the first build`
      yield* recreatedDirectory(firstFiles)
      while (true) {
        yield* Queue.take(ends)
        const recreated = yield* recreatedDirectory(parsedFiles())
        if (Option.isSome(recreated)) return `${relative(recreated.value)} was deleted and made again`
      }
    }).pipe(Effect.scoped)
    const watching = Effect.gen(function* () {
      while (true) console.log(`web build: ${yield* watchRun}, building again`)
    })
    // `notre serve --hot` holds this process's stdin open: when it closes, the server is gone and so is the reason to watch.
    const serverGone = Effect.callback<void>(resume => {
      const stdin = globalThis.process.stdin
      stdin.on('end', () => resume(Effect.void))
      stdin.on('close', () => resume(Effect.void))
      stdin.resume()
    })
    return yield* Effect.raceFirst(watching, serverGone)
  }).pipe(Effect.scoped)

/**
 * The one-shot build, written to `outDir` (relative to the app) and stamped, with the record of what it read. `ifChanged`
 * first compares that record with the tree and keeps the build when nothing it read changed: an update that touched no web
 * file restamps the commit and returns in a second instead of rebuilding for ~45 s (`apps/cli/build.ts` asks for it).
 */
const buildOnce = Effect.fn('web build once')(function* (options: { readonly outDir: string; readonly ifChanged: boolean }) {
  const path = yield* Path.Path
  const root = path.resolve(repositoryRoot)
  const outDir = path.resolve(packageDirectory, options.outDir)
  if (options.ifChanged && (yield* BuildInputs.current({ root, outDir }))) {
    yield* stampSource(options.outDir)
    return yield* Console.log(`${options.outDir}: web build unchanged, kept`)
  }
  const files = yield* buildWeb({ write: true, outDir: options.outDir })
  const moduleIds = files.flatMap(file => (file.kind === 'chunk' ? file.modules.map(module => module.id) : []))
  yield* BuildInputs.record({ root, outDir, moduleIds })
  yield* stampSource(options.outDir)
  yield* Console.log(files.map(file => `${options.outDir}/${file.fileName} ${file.text.length} B`).join('\n'))
})

/**
 * `.source-commit` beside the build: the Git commit it was built from, the way `apps/cli/build.ts` stamps the CLI. A server
 * that runs other code names the stale build and the rebuild at boot, instead of a page that keeps answering "was not
 * sent: the server was updated" after every reload (owner 2026-12-14). No Git (a tarball): no stamp, and nothing is said.
 */
const stampSource = Effect.fn('web build stamp')(function* (outDir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const file = path.join(path.resolve(packageDirectory, outDir), '.source-commit')
  const commit = yield* spawner.string(ChildProcess.make('git', ['rev-parse', 'HEAD'], { cwd: packageDirectory })).pipe(
    Effect.map(text => text.trim()),
    Effect.option,
  )
  if (Option.isSome(commit) && /^[0-9a-f]{40,64}$/u.test(commit.value)) return yield* fs.writeFileString(file, `${commit.value}\n`)
  yield* fs.remove(file, { force: true })
})

/** `--out-dir <directory>`, or `dist/` under the app: a flag without a value refuses instead of building elsewhere. */
const outDirFlag = () => {
  const args = globalThis.process.argv
  const at = args.indexOf('--out-dir')
  return { present: at !== -1, value: at === -1 ? undefined : args[at + 1] }
}

if (import.meta.main) {
  const flag = outDirFlag()
  if (flag.present && (flag.value === undefined || flag.value === '')) {
    globalThis.process.exitCode = 1
    Console.error('hint: --out-dir needs a folder to build into, e.g. node apps/web/src/build.ts --out-dir /tmp/web-build').pipe(NodeRuntime.runMain)
  } else if (globalThis.process.argv.includes('--watch')) {
    watchWeb({ outDir: flag.value ?? 'dist' }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
  } else {
    buildOnce({ outDir: flag.value ?? 'dist', ifChanged: globalThis.process.argv.includes('--if-changed') }).pipe(
      Effect.provide(NodeServices.layer),
      NodeRuntime.runMain,
    )
  }
}
