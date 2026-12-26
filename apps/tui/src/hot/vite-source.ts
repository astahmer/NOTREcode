import { Effect, FileSystem, Path, Queue, Schema, Scope, Stream } from 'effect'
import type { Published } from './channel.ts'
import type { HotCandidate } from './swap.ts'

/** Why `--hot` cannot serve the sources: which file is missing or what Vite refused, and what to do instead. */
export class HotSourceFailed extends Schema.TaggedError<HotSourceFailed>()('HotSourceFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export interface HotSourceOptions {
  /** The directory Vite serves: `apps/tui/src` for `--hot`, a fixture root in tests. */
  readonly root?: string | undefined
  /** The file inside `root` that publishes candidates, relative to it: `hot/entry.ts` for `--hot`. */
  readonly entry?: string | undefined
  /** Where Vite keeps its transform cache: a temp directory in tests, `root`'s own `.vite` otherwise. */
  readonly cacheDir?: string | undefined
}

/** The module `entry.ts` speaks: the code it currently serves, and nothing else. */
interface EntryModule {
  readonly candidate: () => Published
}

/** The file a save changed, relative to the served root, so a failed candidate names what to fix. */
const labelOf = (options: { readonly path: Path.Path; readonly root: string; readonly changed: string | undefined }) =>
  options.changed === undefined ? 'the saved module' : options.path.relative(options.root, options.changed)

/**
 * `notre tui --hot`: the TUI's own screen modules loaded through Vite's server-side module runner, so an accepted save of a
 * screen file becomes one more `HotCandidate` for the loop that is already running. Vite is only the loader here: the
 * swap, its validation and the revert on a defect stay in `hot/swap.ts` and `runtime.ts`.
 *
 * Loaded on `--hot` alone, and `vite` stays a runtime import in the bundles (`tooling/build-externals.ts`), so a release
 * binary never carries it. The returned stream, the Vite server and its file watcher live in the caller's scope: a TUI
 * that exited must not leave a watcher of the checkout running.
 */
export const hotSource = Effect.fn('hot source')(function* (
  options: HotSourceOptions = {},
): Effect.fn.Return<Stream.Stream<HotCandidate>, HotSourceFailed, FileSystem.FileSystem | Path.Path | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // This file sits in `<root>/hot`, so the served root is the directory above it: `apps/tui/src` from the sources.
  const fallback = path.dirname(import.meta.dirname)
  const root = yield* fs.realPath(options.root ?? fallback).pipe(Effect.orElseSucceed(() => options.root ?? fallback))
  const entry = path.join(root, options.entry ?? path.join('hot', 'entry.ts'))
  const present = yield* Effect.all([fs.exists(root), fs.exists(entry)], { concurrency: 2 }).pipe(Effect.orElseSucceed(() => [false, false] as const))
  if (!present[0] || !present[1])
    return yield* new HotSourceFailed({
      message: `--hot serves the TUI's own sources at ${root}, which this build does not have`,
      hint: 'Run it from the NOTREcode checkout (`node apps/cli/src/start.ts tui --hot`), or drop --hot to use the built-in screens.',
    })
  const vite = yield* Effect.tryPromise({
    try: () => import('vite'),
    catch: failure =>
      new HotSourceFailed({
        message: `--hot loads the screens through Vite, which could not be imported: ${failure instanceof Error ? failure.message : String(failure)}`,
        hint: 'Install the workspace dependencies (`pnpm install`), or drop --hot to use the built-in screens.',
      }),
  })
  // No browser connects to this Vite: without `ws: false` it listens on port 24678 of every network interface.
  const configuration = { root, appType: 'custom' as const, logLevel: 'silent' as const, server: { middlewareMode: true, ws: false as const } }
  const server = yield* Effect.tryPromise({
    try: () => vite.createServer(options.cacheDir === undefined ? configuration : { ...configuration, cacheDir: options.cacheDir }),
    catch: failure =>
      new HotSourceFailed({
        message: `Vite could not serve ${root}: ${failure instanceof Error ? failure.message : String(failure)}`,
        hint: 'Fix what Vite refused (a config file it reads, a permission), or drop --hot to use the built-in screens.',
      }),
  })
  yield* Effect.addFinalizer(() => Effect.promise(() => server.close()))
  /** The save being served, so a candidate that cannot draw its frame names the file a person edited. */
  let changed: string | undefined
  yield* Effect.sync(() => server.watcher.on('change', file => (changed = file)))
  const runner = vite.createServerModuleRunner(server.environments.ssr)
  const load = <A>(file: string) =>
    Effect.tryPromise({
      try: () => runner.import<A>(file),
      catch: failure =>
        new HotSourceFailed({
          message: `${path.relative(root, file)} could not be loaded through Vite's module runner: ${failure instanceof Error ? failure.message : String(failure)}`,
          hint: 'Fix that module and run --hot again; the running TUI keeps its screens until a candidate draws a frame.',
        }),
    })
  // The subscription lives in the module beside the entry, which a save never re-evaluates: the entry re-publishes
  // through that same instance, because both come out of this runner's cache.
  const channel = yield* load<typeof import('./channel.ts')>(path.join(path.dirname(entry), 'channel.ts'))
  yield* load<EntryModule>(entry)
  const candidates = yield* Queue.unbounded<HotCandidate>()
  const stop = channel.subscribe(published => Queue.offerUnsafe(candidates, { ...published, label: labelOf({ path, root, changed }) }))
  yield* Effect.addFinalizer(() => Effect.sync(stop))

  return Stream.fromQueue(candidates)
})
