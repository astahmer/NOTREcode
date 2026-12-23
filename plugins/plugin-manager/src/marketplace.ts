import { Effect, FileSystem, Path, Schema, Stream, Struct } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type MarketEntry, MarketFeature, type MarketPack, MarketScreenshot, type PluginOperationFailed, type PluginSummary } from './contracts.ts'
import { matchesMarketQuery } from './market-match.ts'
import type { IndexedPack, IndexedRelease } from './plugin-index.ts'
import { Store } from './store.ts'

/** One line of `marketplace.gen.json` (`docs/src/marketplace-data.ts` writes it at `node --run regen`). */
const MarketLine = Schema.Struct({
  id: Schema.String,
  pitch: Schema.NullOr(Schema.String),
  useCases: Schema.Array(Schema.String),
  features: Schema.Array(MarketFeature),
  screenshots: Schema.Array(MarketScreenshot),
  /** Its catalog page says `recommended: yes`: the first run offers it (marketplace-plan D11). */
  recommended: Schema.Boolean,
})
type MarketLine = typeof MarketLine.Type

const MarketLines = Schema.Array(MarketLine)

const rebuildHint = 'Rebuild notrecode: `node --run regen` writes plugins/plugin-manager/src/marketplace.gen.json from every features.json and catalog page.'

/**
 * The data the build carries, read once and decoded at the boundary. The JSON is imported lazily, so a command that never
 * opens the marketplace never loads its 360 KB.
 */
const data = Effect.tryPromise({
  try: () => import('./marketplace.gen.json', { with: { type: 'json' } }),
  catch: cause => Store.failed(`this build carries no marketplace data (${cause instanceof Error ? cause.message : String(cause)})`, rebuildHint),
}).pipe(
  Effect.flatMap(module =>
    Schema.decodeUnknownEffect(MarketLines)(module.default).pipe(
      Effect.mapError(() => Store.failed('the marketplace data this build carries is not the shape it reads', rebuildHint)),
    ),
  ),
  Effect.map(lines => new Map(lines.map(line => [line.id, line] as const))),
  Effect.withSpan('marketplace data read'),
)

/** The fields of a plugin's row the marketplace shows, enumerated: nothing else of the summary leaves the server. */
const summaryFields = ['id', 'name', 'description', 'kind', 'status', 'version', 'source', 'area', 'tags', 'icon', 'core', 'onboarding'] as const

const screenshotsOf = (indexed: IndexedRelease | undefined) =>
  (indexed?.release.screenshots ?? []).map(pair => ({ desktop: pair.desktop, phone: pair.phone ?? null }))

/**
 * A plugin this installation has: the build's catalog line first, then what the index says of the same id. A built-in
 * or a plugin file ships with the installation, so it has no signature verdict; an installed one takes the index's, and
 * one the index does not list is unsigned.
 */
const entryOf = (plugin: PluginSummary, line: MarketLine | undefined, indexed: IndexedRelease | undefined, updatedAt: number | null): MarketEntry => {
  const features = line?.features ?? []
  const screenshots = line?.screenshots ?? []
  return {
    ...Struct.pick(plugin, summaryFields),
    pitch: line?.pitch ?? indexed?.release.pitch ?? null,
    useCases: line !== undefined && line.useCases.length > 0 ? line.useCases : (indexed?.release.useCases ?? []),
    features: features.length > 0 ? features : (indexed?.release.features ?? []),
    screenshots: screenshots.length > 0 ? screenshots : screenshotsOf(indexed),
    install: null,
    path: null,
    integrity: plugin.kind === 'installed' ? (indexed?.release.integrity ?? null) : null,
    signature: plugin.kind === 'installed' ? (indexed?.signature ?? 'unsigned') : null,
    signer: plugin.kind === 'installed' ? (indexed?.signer ?? null) : null,
    listedBy: indexed?.listedBy ?? null,
    recommended: line?.recommended === true || indexed?.release.recommended === true,
    updatedAt,
  }
}

/** A plugin only the index knows: available to install from the source it names. */
const indexEntryOf = (indexed: IndexedRelease): MarketEntry => ({
  id: indexed.release.id,
  name: indexed.release.name,
  description: indexed.release.description,
  kind: 'index',
  status: 'available',
  version: indexed.release.version,
  source: indexed.release.source,
  area: indexed.area,
  tags: indexed.tags,
  icon: indexed.release.icon ?? null,
  core: false,
  onboarding: 0,
  pitch: indexed.release.pitch ?? null,
  useCases: indexed.release.useCases ?? [],
  features: indexed.release.features ?? [],
  screenshots: screenshotsOf(indexed),
  install: indexed.release.source,
  path: indexed.release.path ?? null,
  integrity: indexed.release.integrity ?? null,
  signature: indexed.signature,
  signer: indexed.signer,
  listedBy: indexed.listedBy,
  recommended: indexed.release.recommended === true,
  // Only a checkout's own plugins have a source history: a release the catalog lists has no commit here.
  updatedAt: null,
})

/** A pack release a version 2 catalog lists, as the marketplace shows it: what `packs.install` takes, and who listed it. */
const packEntryOf = (indexed: IndexedPack): MarketPack => ({
  id: indexed.pack.id,
  name: indexed.pack.name,
  description: indexed.pack.description,
  source: indexed.pack.source,
  version: indexed.pack.version ?? null,
  integrity: indexed.pack.integrity ?? null,
  path: indexed.pack.path ?? null,
  listedBy: indexed.listedBy,
})

/**
 * The catalog's order, built once: `localeCompare` with options builds a collator per comparison, which was the largest
 * self time of `onboarding.status` (verification/bench/recompute/plugins-list.ts).
 */
const byName = new Intl.Collator(undefined, { sensitivity: 'base' }).compare

/**
 * Every plugin the installation lists, joined with what the build's catalog and the catalog sources say about it, by id;
 * then every release of the catalogs the installation does not have. `releases` are already merged: one per id.
 */
const catalog = (options: {
  readonly plugins: ReadonlyArray<PluginSummary>
  readonly lines: ReadonlyMap<string, MarketLine>
  readonly releases: ReadonlyArray<IndexedRelease>
  readonly query: string
  /** The "Updated" date per plugin id, from `updatedDates`; absent, no card shows one. */
  readonly updated?: ReadonlyMap<string, number>
}) => {
  const indexed = new Map(options.releases.map(each => [each.release.id, each] as const))
  const known = new Set(options.plugins.map(plugin => plugin.id))
  return [
    ...options.plugins.map(plugin => entryOf(plugin, options.lines.get(plugin.id), indexed.get(plugin.id), options.updated?.get(plugin.id) ?? null)),
    ...[...indexed.values()].filter(each => !known.has(each.release.id)).map(indexEntryOf),
  ]
    .filter(entry => matchesMarketQuery(entry, options.query))
    .sort((left, right) => byName(left.name, right.name))
}

const notInBuildHint = 'Built-in screenshots ship with a source checkout; the docs catalog page shows them for a release.'

/**
 * The checkout the running code sits in, found by its workspace manifest above the module: a source run starts in
 * `plugins/plugin-manager/src`, the bundle `notre-update` builds in `apps/cli/dist/chunks`, so no fixed depth fits both.
 * Built-in screenshots are repository files (`apps/web/artifacts/…`).
 */
const checkoutRoot = Effect.fn('marketplace checkout root')(function* (from: URL) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const climb = (directory: string): Effect.Effect<string, PluginOperationFailed> =>
    fs.exists(path.join(directory, 'pnpm-workspace.yaml')).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap(found => {
        if (found) return Effect.succeed(directory)
        const parent = path.dirname(directory)
        return parent === directory ? Effect.fail(Store.failed('this build sits outside a NOTREcode checkout', notInBuildHint)) : climb(parent)
      }),
    )
  return yield* climb(path.dirname(yield* path.fromFileUrl(from)))
})

/**
 * The commit date (not the author date) of the last commit that touched each plugin's own directory, by plugin id: the
 * "Updated" a card shows. It is the last change this checkout ships, not a publish date, and it comes from git so a
 * build has nothing to keep current. A plugin whose directory this checkout does not hold (installed from a package, or
 * a release only the catalog lists) has no date, and a card then says nothing instead of guessing. A git that refuses
 * loses the dates, never the marketplace.
 *
 * One `git log` over `plugins/`, newest first, read until every plugin has its date: a process per plugin was about 140
 * of them each time a run opened the marketplace. `--no-renames` names the directory a file left as well as the one it
 * went to, and `--relative` keeps the paths under `root` when the repository starts above it.
 */
const updatedDates = (options: { readonly root: string; readonly ids: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const missing = new Set(options.ids)
    const dates = new Map<string, number>()
    if (missing.size === 0) return dates

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make('git', ['-C', options.root, 'log', '--format=@%ct', '--name-only', '--no-renames', '--relative', '--', 'plugins'], {
        extendEnv: true,
        stdin: 'ignore',
        forceKillAfter: '1 second',
      }),
    )
    let at = 0
    yield* handle.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEachWhile(line =>
        Effect.sync(() => {
          if (line.startsWith('@')) at = Number(line.slice(1)) * 1000
          const id = line.startsWith('plugins/') ? line.split('/')[1] : undefined
          if (id !== undefined && at > 0 && missing.delete(id)) dates.set(id, at)

          return missing.size > 0
        }),
      ),
    )

    return dates
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => new Map<string, number>()),
    Effect.withSpan('marketplace updated dates'),
  )

/**
 * Where a built-in's screenshot is on disk: only a file its catalog line names, and only inside the checkout, links
 * followed. A release binary carries the catalog text but not the images, and says so.
 */
const builtinScreenshot = Effect.fn('marketplace screenshot locate')(function* (input: {
  readonly id: string
  readonly file: string
  /** The module the lookup starts from: this file in a source run, its chunk in a bundle. */
  readonly from?: URL
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const line = (yield* data).get(input.id)
  const named = line?.screenshots.some(pair => pair.desktop === input.file || pair.phone === input.file) === true
  if (!named)
    return yield* Store.failed(
      `${input.file} is not a screenshot the catalog names for ${input.id}`,
      `Ask for one of the files \`notre plugins catalog --query ${input.id}\` lists under screenshots.`,
    )
  const root = yield* checkoutRoot(input.from ?? new URL(import.meta.url)).pipe(Effect.flatMap(directory => fs.realPath(directory)))
  const real = yield* fs.realPath(path.join(root, input.file)).pipe(Effect.mapError(() => Store.failed(`${input.file} is not in this build`, notInBuildHint)))
  if (!real.startsWith(`${root}${path.sep}`))
    return yield* Store.failed(`${input.file} leads outside the checkout`, 'Name a screenshot file inside the repository in the catalog page or features.json.')

  return real
})

export class Marketplace {
  static readonly data = data
  static readonly catalog = catalog
  static readonly packCatalog = (packs: ReadonlyArray<IndexedPack>) => packs.map(packEntryOf)
  static readonly builtinScreenshot = builtinScreenshot
  static readonly checkoutRoot = checkoutRoot
  static readonly updatedDates = updatedDates
}
