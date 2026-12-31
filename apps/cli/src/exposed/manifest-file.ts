import { CompletionSource } from '@notrecode/runtime-contracts/exposure'
import { CliNaming, RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { buildKey } from '../shared-server/build-id.ts'
import { configNamesPlugins, locate } from './plugin-state.ts'

/**
 * The exposed operations `notre` turns into commands, cached per project under the installation home so `--help` and
 * completion never boot plugins. The cache is keyed by a stat signature of everything that decides what is exposed
 * (config files, trust, the plugin lock, plugin directories, the CLI build); a mismatch means stale.
 */
export const ExposedOperation = Schema.Struct({
  operation: Schema.String,
  kind: Schema.Literals(['query', 'mutation']),
  title: Schema.optionalKey(Schema.String),
  description: Schema.String,
  readOnly: Schema.Boolean,
  destructive: Schema.Boolean,
  inputSchema: Schema.Json,
  /** The exposure's text rendering (`@notrecode/runtime-contracts/render`); omitted prints pretty JSON. */
  render: Schema.optionalKey(RenderSpec),
  /** The compact one-line-per-row rendering `--brief` prints; omitted, the command takes no `--brief`. */
  brief: Schema.optionalKey(RenderSpec),
  /** The exposure's command-line spelling: path, aliases, flag names, positional arguments. */
  cli: Schema.optionalKey(CliNaming),
  /** Input field → the exposed list whose rows complete it, as the exposure declares it (or a list tool's `completes`). */
  complete: Schema.optionalKey(Schema.Record(Schema.String, CompletionSource)),
  /** The plugin that serves it (`plugins.list`); only built-in plugins may name commands outside their own group. */
  origin: Schema.optionalKey(
    Schema.Struct({
      plugin: Schema.String,
      kind: Schema.Literals(['builtin', 'installed', 'hot']),
      cliGroupAliases: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
  /**
   * The built-in entries a one-shot call boots (`./narrow.ts`): those of every plugin in its plan and its formatter's,
   * and the core. Absent: every enabled entry. Only a current manifest's list carries it (`load`).
   */
  builtins: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ExposedOperation = typeof ExposedOperation.Type

/** What a narrowed boot reads of one operation. */
export type BootSet = Pick<ExposedOperation, 'operation' | 'builtins'>

/**
 * Every operation another built-in entry than its own contributes to (a guard, a finalizer, an observer) → those entries,
 * and `null` for one no plan names without its input; exposed or not. A narrowed boot reads it to know that an operation
 * it did load may answer differently with an entry it left out (`./watched-kernel.ts`).
 */
export const Contributors = Schema.Record(Schema.String, Schema.NullOr(Schema.Array(Schema.String)))
export type Contributors = typeof Contributors.Type

const format = Schema.Literal(13)
const Manifest = Schema.Struct({
  /**
   * Bumped when a built-in's exposure changes shape in a dev checkout (its own source is not in the signature): every
   * cached manifest then reads as stale once. 5: `agentPresets.set` takes `preset` as a positional string. 6: the
   * built-in entries a query boots. 7: the web-app access-request family. 8: an exposure claims one-letter aliases
   * (`cli.aliases` strings) and `inbox.list` claims `i`. 9: an exposure's `brief` render (`--brief`). 10: `skills.history` and `skills.diff` declare
   * positionals. 11: the queue mutations declare their server route (`cli.server`). 12: who contributes to each operation.
   * 13: installed plugins' group aliases travel with the operation origin.
   */
  format,
  project: Schema.optionalKey(Schema.String),
  key: Schema.String,
  /** The kernel generation identity the list was read from. */
  generation: Schema.String,
  operations: Schema.Array(ExposedOperation),
  contributors: Contributors,
})
export type Manifest = typeof Manifest.Type

const ManifestJson = Schema.fromJsonString(Manifest)

/** The two fields a refresh compares, decoded without the 271 operations' `Schema.Json` inputs. */
const ManifestStamp = Schema.fromJsonString(Schema.Struct({ format, key: Schema.String, generation: Schema.String }))

/**
 * What decides the exposed set, as `path:mtime:size` entries plus the build that wrote it: a changed config, trust
 * decision, lockfile or plugin file changes the key, and so does a different build (`buildKey`: the injected
 * `NOTRE_BUILD_ID`, else `source-<hash of the checkout root>`, so two checkouts never share a cached manifest). Only stats
 * and directory listings, never a parse.
 *
 * The catalog's own source is not read. `RenderSpec` travels in the manifest as data, so a shape change fails its decode
 * and writes a new manifest, and a built-in's exposure changing in a dev checkout bumps `format` (see its comment). Both
 * used to be stat-ed — this module itself and every sibling of `@notrecode/runtime-contracts/render` — which put 41 stats
 * and 41 probes on every boot, in front of the 168 and 167 unit files that boot a CLI (`test-select --advise`).
 */
const signature = Effect.fn('cli signature')(function* (where: { readonly home: string; readonly project: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const stamp = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(
        info =>
          `${file}:${Option.getOrElse(
            Option.map(info.mtime, date => date.getTime()),
            () => 0,
          )}:${String(info.size)}`,
      ),
      Effect.orElseSucceed(() => `${file}:-`),
    )
  const listing = (directory: string) =>
    fs.readDirectory(directory).pipe(
      Effect.flatMap(names =>
        Effect.forEach(names.filter(name => !name.startsWith('.')).sort(), name => stamp(path.join(directory, name)), { concurrency: 16 }),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    )
  const files = yield* Effect.forEach(
    [
      path.join(where.home, 'config.json'),
      path.join(where.home, 'trust.json'),
      path.join(where.home, 'plugins.lock.json'),
      path.join(where.project, '.notrecode', 'config.json'),
    ],
    stamp,
    { concurrency: 'unbounded' },
  )
  // A user profile switches built-ins on or off, so the profiles and the one this invocation asks for change the set too.
  const directories = yield* Effect.forEach(
    [
      path.join(where.home, 'plugins'),
      path.join(where.project, '.notrecode', 'plugins'),
      path.join(where.home, 'profiles'),
      path.join(where.project, '.notrecode', 'profiles'),
    ],
    listing,
    { concurrency: 'unbounded' },
  )
  const profile = Option.getOrElse(yield* Config.option(Config.String('NOTRECODE_PROFILE')).pipe(Effect.orElseSucceed(() => Option.none())), () => '')

  return [...files, ...directories.flat(), `build:${yield* buildKey}`, `profile:${profile}`].join('\n')
})

const read = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(file)
    return yield* Schema.decodeUnknownEffect(ManifestJson)(text)
  }).pipe(Effect.option)

/**
 * What a project with no manifest of its own lists: the operations a default installation exposes, from the generated
 * snapshot (`builtin-operations.gen.ts`). Read on demand, so an invocation that never needs the generated table never
 * loads it, and `--help` lists the generated commands without booting a runtime to discover them.
 */
const builtinSnapshot: Effect.Effect<ReadonlyArray<ExposedOperation>> = Effect.promise(() => import('./builtin-operations.gen.ts')).pipe(
  Effect.map(module => module.builtinOperations),
  Effect.orElseSucceed((): ReadonlyArray<ExposedOperation> => []),
)

/** The shipped boot sets and contributors, apart from the table: a hand-written command narrows on them without parsing it. */
const builtinSets = Effect.promise(() => import('./builtin-boot-sets.gen.ts'))

/** The cached manifest's operations, or the built-in snapshot when this project has none yet. */
const cachedOperations = (cached: Option.Option<Manifest>): Effect.Effect<ReadonlyArray<ExposedOperation>> =>
  Option.match(cached, { onNone: () => builtinSnapshot, onSome: manifest => Effect.succeed(manifest.operations) })

/** The manifest as it is on disk, and whether it is current: `notre ops exposed` and the pre-parse typo check. */
const inspect = Effect.gen(function* () {
  const where = yield* locate
  const cached = yield* read(where.file)
  const key = yield* signature(where)

  return {
    file: where.file,
    fresh: Option.isSome(cached) && cached.value.key === key,
    fromSnapshot: Option.isNone(cached),
    snapshotIsTheTable: Option.isNone(cached) && (yield* snapshotIsTheTable(bundledBuild())),
    operations: yield* cachedOperations(cached),
  }
})

export interface ManifestInspection {
  readonly fresh: boolean
  /**
   * The list came from the built-in snapshot, not from this project's own manifest: it says what a default installation
   * exposes, so it may name a command this project lacks and lack one this project's config enables. Readers that list
   * commands use it; a reader that decides whether a typed word is a command must not (`./load.ts`, `cli.ts`).
   */
  readonly fromSnapshot: boolean
  /** The list came from the snapshot and the snapshot is this installation's table, so its silence about a word counts. */
  readonly snapshotIsTheTable: boolean
  readonly operations: ReadonlyArray<ExposedOperation>
}

/** A list not known to be current names no boot set: its plans may have changed since, so the call boots everything. */
const unnarrowed = (operations: ReadonlyArray<ExposedOperation>) => operations.map(({ builtins: _, ...operation }): ExposedOperation => operation)

/**
 * Whether the shipped snapshot *is* this project's command table, boot sets included, so a command can dispatch on it
 * instead of booting every built-in to write the manifest it needs to read one. Three conditions, all read (no boot):
 * this build generated the snapshot (`bundled`: a source checkout's is the last build's, and a plugin's own edit does not
 * change it), this installation's config names no plugin of its own, and neither plugin directory holds a file (a plugin
 * that is loaded may expose a command the snapshot does not list). A config write that keeps all three (`server.port`,
 * `cli.aliases`) leaves the snapshot the table, whatever an older manifest on disk says.
 */
const snapshotIsTheTable = (bundled: boolean): Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (!bundled) return false
    if (yield* configNamesPlugins) return false
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const where = yield* locate
    const holdings = yield* Effect.forEach(
      [path.join(where.home, 'plugins'), path.join(where.project, '.notrecode', 'plugins')],
      directory =>
        fs.readDirectory(directory).pipe(
          Effect.map(names => names.some(name => !name.startsWith('.'))),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 'unbounded' },
    )

    return !holdings.some(Boolean)
  }).pipe(Effect.orElseSucceed(() => false))

/** What the in-process test harness changes about the command table (`apps/cli/test/cli-boot.ts`); a product run sets neither. */
interface GeneratedTable {
  /** This process answers for the generated table being current although it runs from sources: it takes the shipped CLI's path. */
  trusted: boolean
  /** What a manifest becomes before it is written. A test's boot leaves plugins out, and their commands still exist. */
  complete: ((manifest: Manifest) => Effect.Effect<Manifest, never, FileSystem.FileSystem | Path.Path>) | undefined
}
export const generatedTable: GeneratedTable = { trusted: false, complete: undefined }

const bundledBuild = () => globalThis.NOTRE_BUILD_ID !== undefined || generatedTable.trusted

/**
 * The boot sets a one-shot command may trust, or `undefined` when none is current: the shipped
 * snapshot's while it is this installation's table, else this project's manifest while its key holds. A hand-written command
 * narrows on this, never on the snapshot alone: a config that turns a plugin on, or sets one of its settings, may put that
 * plugin in the plan of any operation (a guard, an observer), and a set read from the snapshot would boot without it.
 */
const currentBootSets = (bundled: boolean): Effect.Effect<ReadonlyArray<BootSet> | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (yield* snapshotIsTheTable(bundled)) return (yield* builtinSets).builtinBootSets
    if (!bundled) return undefined
    const manifest = yield* inspect

    return manifest.fresh ? manifest.operations : undefined
  }).pipe(Effect.orElseSucceed(() => undefined))

/** The one field a narrowed boot needs beside its set, decoded without the operations' `Schema.Json` inputs. */
const ManifestContributors = Schema.fromJsonString(Schema.Struct({ format, key: Schema.String, contributors: Contributors }))

/**
 * Who contributes to each operation of this installation; `None` when no table is current, and then nothing narrows.
 * `first` is the table the caller's boot set came from, since both may be current and they differ: the snapshot is a
 * shared home's, so on a solo one it names `members` for `threads.list` where the manifest's set has none, and a set from
 * one read against the other ran every `notre threads list` twice. A hand-written command takes the snapshot first
 * (`currentBootSets`), a generated one the manifest (`./manifest.ts#load`).
 */
const currentContributors = Effect.fn('current contributors')(function* (options: { readonly bundled: boolean; readonly first: 'snapshot' | 'manifest' }) {
  const fromSnapshot = Effect.gen(function* () {
    if (!(yield* snapshotIsTheTable(options.bundled))) return Option.none<Contributors>()

    return Option.some((yield* builtinSets).builtinContributors)
  })
  const fromManifest = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const where = yield* locate
    const manifest = yield* Schema.decodeUnknownEffect(ManifestContributors)(yield* fs.readFileString(where.file))

    return manifest.key === (yield* signature(where)) ? Option.some(manifest.contributors) : Option.none<Contributors>()
  }).pipe(Effect.orElseSucceed(() => Option.none<Contributors>()))
  const [first, second] = options.first === 'snapshot' ? [fromSnapshot, fromManifest] : [fromManifest, fromSnapshot]
  const found = yield* first

  return Option.isSome(found) ? found : yield* second
})

/**
 * The manifest file as one-shot commands read it, apart from the code that writes it (`./manifest.ts`): a hand-written
 * command that only asks whether a current boot set exists loads this module, never the refresh and write machinery.
 */
export const manifestFile = {
  ManifestJson,
  ManifestStamp,
  signature,
  read,
  builtinSnapshot,
  builtinSets,
  cachedOperations,
  inspect,
  unnarrowed,
  snapshotIsTheTable,
  bundledBuild,
  currentBootSets,
  currentContributors,
}
