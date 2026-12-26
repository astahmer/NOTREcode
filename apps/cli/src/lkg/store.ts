import { Config, Effect, FileSystem, Option, Order, Path, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The last-known-good store: pinned, self-contained CLI builds that passed the health gate, outside the working tree.
 * Plain files on purpose, so the `notre-lkg` shell shim can read the `current` pointer without running any notrecode code.
 *
 * ```
 * $NOTRECODE_HOME/lkg/
 *   settings.json          autoFallback, keep, gateTests
 *   current                the id the launcher runs; written with a rename, moved forward only by a passing gate
 *   versions/<id>/         <version>-<hash12>
 *     manifest.json        source, build time, the migrations this build knows, every gate check
 *     dist/                the bundle (notre.mjs, chunks/) and the Bun binary when there was one
 *     gate.log             the gate's output
 *   staging/               candidates under test; removed after the gate
 *   logs/gate-*.log        output of refused candidates
 *   bin/notre-lkg            the launcher (`notre lkg install-shim` also copies it onto PATH)
 * ```
 */

export const GateCheck = Schema.Struct({
  name: Schema.String,
  runtime: Schema.Literals(['node', 'bun', 'source']),
  ok: Schema.Boolean,
  detail: Schema.String,
})
export type GateCheck = typeof GateCheck.Type

/** One row of `_migrations` (plugin-owned, forward-only; see `@notrecode/storage`). */
export const MigrationRef = Schema.Struct({ plugin: Schema.String, id: Schema.String })
export type MigrationRef = typeof MigrationRef.Type

export const LkgSource = Schema.Struct({
  directory: Schema.String,
  vcs: Schema.NullOr(Schema.Literals(['jj', 'git'])),
  changeId: Schema.NullOr(Schema.String),
  commitId: Schema.NullOr(Schema.String),
})
export type LkgSource = typeof LkgSource.Type

export const LkgManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  id: Schema.String,
  version: Schema.String,
  /** sha256 over every file of `dist/` (relative path and content): the build's identity. */
  hash: Schema.String,
  builtAt: Schema.String,
  promotedAt: Schema.String,
  /** Where the build came from; null for `--from <dist>` without `--source`. */
  source: Schema.NullOr(LkgSource),
  /** The Node the gate ran the bundle with; the launcher falls back to `node` on PATH when it is gone. */
  node: Schema.String,
  /** Relative to the version directory. `bun` is the compiled binary the launcher prefers when the build had one. */
  entries: Schema.Struct({ node: Schema.String, bun: Schema.NullOr(Schema.String) }),
  /** Every migration this build applies to a fresh home: a database with more is newer than the build. */
  migrations: Schema.Array(MigrationRef),
  checks: Schema.Array(GateCheck),
})
export type LkgManifest = typeof LkgManifest.Type

const LkgSettingsFile = Schema.Struct({
  /** Re-run the last known good build with the same arguments when `notre` crashes before dispatching a command. */
  autoFallback: Schema.optionalKey(Schema.Boolean),
  /** Versions kept for rollback, the current one included. */
  keep: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  /** Vitest files (relative to the source checkout) the gate also runs when it has a checkout. */
  gateTests: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
})
type LkgSettingsFile = typeof LkgSettingsFile.Type

interface LkgSettings {
  readonly autoFallback: boolean
  readonly keep: number
  readonly gateTests: ReadonlyArray<string>
}

const defaultKeep = 3

export interface LkgPaths {
  readonly home: string
  readonly root: string
  readonly settings: string
  readonly current: string
  readonly versions: string
  readonly staging: string
  readonly logs: string
  readonly bin: string
  readonly shim: string
}

/**
 * The installation home (`NOTRECODE_HOME`, else `$HOME/.notrecode`) and the store inside it (`NOTRECODE_LKG_ROOT` overrides).
 * `known` names the home a booted runtime already has. Resolved without `@notrecode/runtime`, so the boot-failure path loads as little of the possibly broken build as possible.
 */
const lkgPaths = Effect.fn('lkg paths')(function* (known?: { readonly home: string }) {
  const path = yield* Path.Path
  // An empty variable is unset: the gate clears NOTRECODE_LKG_ROOT so a candidate can never reach the live store.
  const variable = (name: string) =>
    Effect.map(
      Config.option(Config.String(name)),
      Option.filter(value => value.length > 0),
    )
  const explicit = yield* variable('NOTRECODE_HOME')
  const userHome = yield* variable('HOME')
  const resolved = Option.isSome(explicit)
    ? path.resolve(explicit.value)
    : path.join(
        Option.getOrElse(userHome, () => '.'),
        '.notrecode',
      )
  const home = known?.home ?? resolved
  const root = Option.getOrElse(Option.map(yield* variable('NOTRECODE_LKG_ROOT'), path.resolve), () => path.join(home, 'lkg'))

  return {
    home,
    root,
    settings: path.join(root, 'settings.json'),
    current: path.join(root, 'current'),
    versions: path.join(root, 'versions'),
    staging: path.join(root, 'staging'),
    logs: path.join(root, 'logs'),
    bin: path.join(root, 'bin'),
    shim: path.join(root, 'bin', 'notre-lkg'),
  } satisfies LkgPaths
})

const readJson = Effect.fn('json read')(function* <A, I>(options: { readonly file: string; readonly schema: Schema.Codec<A, I> }) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(options.file))) return Option.none<A>()
  const text = yield* fs.readFileString(options.file)

  return Option.some(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(options.schema))(text))
})

/** Writes next to the target, then renames: a reader (the shim, another `notre`) never sees half a file. */
const writeAtomic = Effect.fn('atomic write')(function* (options: { readonly file: string; readonly text: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
  const temporary = `${options.file}.${WallClock.currentTimeMillis().toString(36)}.tmp`
  yield* fs.writeFileString(temporary, options.text)
  yield* fs.rename(temporary, options.file)
})

const writeJson = <A, I>(options: { readonly file: string; readonly schema: Schema.Codec<A, I>; readonly value: A }) =>
  Effect.flatMap(Schema.encodeEffect(options.schema)(options.value), encoded =>
    writeAtomic({ file: options.file, text: `${JSON.stringify(encoded, null, 2)}\n` }),
  )

const readSettings = (paths: LkgPaths) =>
  Effect.map(readJson({ file: paths.settings, schema: LkgSettingsFile }), file => {
    const value = Option.getOrElse(file, (): LkgSettingsFile => ({}))
    return { autoFallback: value.autoFallback ?? false, keep: value.keep ?? defaultKeep, gateTests: value.gateTests ?? [] } satisfies LkgSettings
  })

const writeSettings = (options: { readonly paths: LkgPaths; readonly settings: LkgSettings }) =>
  writeJson({
    file: options.paths.settings,
    schema: LkgSettingsFile,
    value: { autoFallback: options.settings.autoFallback, keep: options.settings.keep, gateTests: options.settings.gateTests },
  })

const readCurrent = Effect.fn('current read')(function* (paths: LkgPaths) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(paths.current))) return Option.none<string>()
  const id = (yield* fs.readFileString(paths.current)).trim()

  return id.length === 0 ? Option.none<string>() : Option.some(id)
})

const setCurrent = (options: { readonly paths: LkgPaths; readonly id: string }) => writeAtomic({ file: options.paths.current, text: `${options.id}\n` })

const versionDirectory = (options: { readonly paths: LkgPaths; readonly id: string }) =>
  Effect.map(Effect.service(Path.Path), path => path.join(options.paths.versions, options.id))

const readManifest = Effect.fn('manifest read')(function* (options: { readonly paths: LkgPaths; readonly id: string }) {
  const directory = yield* versionDirectory(options)
  const path = yield* Path.Path
  return yield* readJson({ file: path.join(directory, 'manifest.json'), schema: LkgManifest })
})

const writeManifest = (options: { readonly directory: string; readonly manifest: LkgManifest }) =>
  Effect.flatMap(Effect.service(Path.Path), path =>
    writeJson({ file: path.join(options.directory, 'manifest.json'), schema: LkgManifest, value: options.manifest }),
  )

const newestFirst = Order.flip(Order.mapInput(Order.String, (manifest: LkgManifest) => manifest.promotedAt))

/** Every stored version with a readable manifest, newest promotion first. A directory without one is not a version. */
const listVersions = Effect.fn('versions list')(function* (paths: LkgPaths) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(paths.versions))) return []
  const ids = yield* fs.readDirectory(paths.versions)
  const manifests = yield* Effect.forEach(ids, id => readManifest({ paths, id }).pipe(Effect.orElseSucceed(() => Option.none<LkgManifest>())), {
    concurrency: 8,
  })

  return manifests.flatMap(manifest => (Option.isSome(manifest) ? [manifest.value] : [])).sort(newestFirst)
})

/** A full id or a unique prefix of one (`notre lkg rollback 0.0.1-ab12`). */
const findVersion = (options: { readonly versions: ReadonlyArray<LkgManifest>; readonly id: string }) => {
  const exact = options.versions.find(manifest => manifest.id === options.id)
  if (exact !== undefined) return Option.some(exact)
  const matches = options.versions.filter(manifest => manifest.id.startsWith(options.id) || manifest.hash.startsWith(options.id))
  return matches.length === 1 && matches[0] !== undefined ? Option.some(matches[0]) : Option.none<LkgManifest>()
}

/** Relative paths of every file under `root`, sorted, so the same tree hashes the same anywhere. */
const listFiles = Effect.fn('files list')(function* (root: string): Effect.fn.Return<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const walk = (relative: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
    Effect.flatMap(fs.readDirectoryEntries(path.join(root, relative)), entries =>
      Effect.map(
        Effect.forEach(entries, entry => {
          const child = relative === '' ? entry.name : path.join(relative, entry.name)
          if (entry.type === 'Directory') return walk(child)
          return Effect.succeed(entry.type === 'File' ? [child] : [])
        }),
        nested => nested.flat(),
      ),
    )
  return [...(yield* walk(''))].sort()
})

const encoder = new TextEncoder()

const hashTree = Effect.fn('hash tree')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const lines = yield* Effect.forEach(
    yield* listFiles(root),
    file =>
      Effect.map(
        Effect.flatMap(fs.readFile(path.join(root, file)), bytes => digest.digestHex(Digest.sha256, bytes)),
        hash => `${file}\0${hash}`,
      ),
    { concurrency: 16 },
  )
  return yield* digest.digestHex(Digest.sha256, encoder.encode(lines.join('\n')))
})

/** The Bun binary the build produced, bytecode first (it boots fastest), relative to the dist directory. */
const bunBinaryOf = Effect.fn('bun binary of')(function* (dist: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const candidates = ['notre-bun-bytecode', 'notre-bun']
  const present = yield* Effect.forEach(candidates, name => fs.exists(path.join(dist, name)))

  return Option.fromNullishOr(candidates.find((_, index) => present[index] === true))
})

interface Launch {
  readonly command: string
  readonly args: ReadonlyArray<string>
}

/** How to start a stored version: its Bun binary when it has one, else its bundle on the recorded Node (or `node` on PATH). */
const launchCommand = Effect.fn('command launch')(function* (options: { readonly paths: LkgPaths; readonly manifest: LkgManifest }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(options.paths.versions, options.manifest.id)
  if (options.manifest.entries.bun !== null) {
    const binary = path.join(directory, options.manifest.entries.bun)
    if (yield* fs.exists(binary)) {
      const launch: Launch = { command: binary, args: [] }
      return launch
    }
  }
  const node = (yield* fs.exists(options.manifest.node)) ? options.manifest.node : 'node'

  const launch: Launch = { command: node, args: [path.join(directory, options.manifest.entries.node)] }
  return launch
})

/** Keeps the newest `keep` versions; the current one always counts and stays. Returns the removed ids. */
const prune = Effect.fn('cli prune')(function* (options: { readonly paths: LkgPaths; readonly keep: number; readonly current: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const versions = yield* listVersions(options.paths)
  const kept = new Set([options.current, ...versions.filter(manifest => manifest.id !== options.current).map(manifest => manifest.id)].slice(0, options.keep))
  const removed = versions.filter(manifest => !kept.has(manifest.id)).map(manifest => manifest.id)
  yield* Effect.forEach(removed, id => fs.remove(path.join(options.paths.versions, id), { recursive: true, force: true }), { discard: true })

  return removed
})

/** The store's file operations: paths, settings, the current pointer, manifests, hashing and pruning. */
export class LkgStore {
  static readonly paths = lkgPaths
  static readonly readSettings = readSettings
  static readonly writeSettings = writeSettings
  static readonly readCurrent = readCurrent
  static readonly setCurrent = setCurrent
  static readonly readManifest = readManifest
  static readonly writeManifest = writeManifest
  static readonly listVersions = listVersions
  static readonly findVersion = findVersion
  static readonly hashTree = hashTree
  static readonly bunBinaryOf = bunBinaryOf
  static readonly launchCommand = launchCommand
  static readonly prune = prune
}
