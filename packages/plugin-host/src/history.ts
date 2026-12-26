import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { type ImportClosure, ImportTree, relativeSpecifiers } from './closure.ts'

export const EntryStatus = Schema.Literals(['active', 'good', 'rejected', 'reverted'])
export type EntryStatus = typeof EntryStatus.Type

/** File key (`<source>/<file name>`) → sha256 of its content. */
const FileHashes = Schema.Record(Schema.String, Schema.String)
export type FileHashes = typeof FileHashes.Type

/**
 * One attempt to serve a set of plugin files. `manifest` is the content address of the whole set.
 * `active` serves now, `good` served and was superseded, `rejected` never served, `reverted` was condemned or reverted away from.
 */
export const HistoryEntry = Schema.Struct({
  id: Schema.Number,
  at: Schema.Number,
  manifest: Schema.String,
  files: FileHashes,
  status: EntryStatus,
  reason: Schema.optional(Schema.String),
  generation: Schema.optional(Schema.Number),
  /** File keys whose content differs from the entry served before this one. */
  changed: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Versions that must not load again until a file changes (condemned or reverted away from): the plugin file's content
   * hash, or with `plugins.imports: 'closure'` its `imports` hash, so a helper's edit is a version to try.
   */
  refused: Schema.optional(FileHashes),
  /**
   * Plugin key → hash of the plugin file together with every file it imports through relative paths. Present only with
   * `plugins.imports: 'closure'`, where a helper file's edit is a new plugin version. The hash names a blob too: the
   * list of the helper files and their content hashes (none for a plugin that imports no file of its own).
   */
  imports: Schema.optional(FileHashes),
})
export type HistoryEntry = typeof HistoryEntry.Type

const HistoryFile = Schema.fromJsonString(Schema.Array(HistoryEntry))

export interface PluginSource {
  /** Stable name, part of every file key; e.g. `installation` or `project`. */
  readonly name: string
  readonly directory: string
}

export interface Snapshot {
  readonly manifest: string
  readonly files: FileHashes
  readonly imports: FileHashes
  /** Helper files the plugins import from outside every source, absolute: a source's own watcher never sees them. */
  readonly outside: ReadonlyArray<string>
}

/**
 * Reads plugin files' import graphs: `undefined` while the host does not follow them. Each call starts a reading that
 * reads a file once, however many plugins import it. With `text`, the plugin file is read as holding that instead.
 */
export type ReadClosures = () => ((file: string, text?: string) => Effect.Effect<ImportClosure | undefined>) | undefined

/** One plugin's version: its file key, that file's content hash and its import graph's hash. */
export interface PluginVersion {
  readonly key: string
  readonly hash: string
  readonly identity: string
}

export const isPluginFile = (name: string) => name.endsWith('.plugin.ts') && !name.startsWith('.')

type NewEntry = Omit<HistoryEntry, 'id' | 'at'>

/** Entries `history.json` keeps by default; older ones are dropped with the blobs only they referenced. */
const defaultHistoryLimit = 200

/**
 * Which entries survive a commit: the newest `limit`, plus the active one and every entry that refuses content (a
 * condemned version must stay refused however old). Pure, so the rule is testable on its own.
 */
const retainedEntries = (entries: ReadonlyArray<HistoryEntry>, limit: number): ReadonlyArray<HistoryEntry> => {
  const newest = new Set(entries.slice(-limit).map(entry => entry.id))
  return entries.filter(entry => newest.has(entry.id) || entry.status === 'active' || Object.keys(entry.refused ?? {}).length > 0)
}

/**
 * Content-addressed plugin history on disk: every distinct file content is kept once under `blobs/<sha256>`, and every
 * load attempt is an entry in `history.json`. It survives restarts, so a version that worked yesterday can be restored today.
 * `limit` bounds it (default 200 entries): a commit past it drops the oldest entries and the blobs no kept entry uses.
 * Callers serialize writes (the plugin host holds its reload lock).
 */
export const makePluginHistory = Effect.fn('plugin history make')(function* (options: {
  readonly root: string
  readonly sources: ReadonlyArray<PluginSource>
  readonly limit?: number | undefined
  /** Off under the plain loader: a plugin file's own content decides its version. */
  readonly readClosures?: ReadClosures | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const blobs = path.join(options.root, 'blobs')
  const historyPath = path.join(options.root, 'history.json')
  /** The sources this history serves. The plugin host replaces them when a project becomes trusted or untrusted. */
  let sources = options.sources
  yield* fs.makeDirectory(blobs, { recursive: true })
  yield* Effect.forEach(options.sources, source => fs.makeDirectory(source.directory, { recursive: true }), { discard: true })

  const encoder = new TextEncoder()
  const hash = (text: string) => digest.digestHex(Digest.sha256, encoder.encode(text))

  const sourceOf = (key: string) => Option.fromNullishOr(sources.find(source => key.startsWith(`${source.name}/`)))
  const fileOf = (key: string) => Option.map(sourceOf(key), source => path.join(source.directory, key.slice(source.name.length + 1)))

  /** Replaces the served sources; new directories are created so a reload can list them. Callers serialize with the reload lock. */
  const setSources = (next: ReadonlyArray<PluginSource>) =>
    Effect.gen(function* () {
      sources = next
      yield* Effect.forEach(next, source => fs.makeDirectory(source.directory, { recursive: true }), { discard: true })
    })

  const available = Effect.sync(() => sources)

  const read = Effect.gen(function* () {
    if (!(yield* fs.exists(historyPath))) return []
    return yield* Schema.decodeUnknownEffect(HistoryFile)(yield* fs.readFileString(historyPath))
  })
  /** The temporary name is this write's own: a server and a CLI on one home both write here, and one renamed the other's away. */
  const write = (entries: ReadonlyArray<HistoryEntry>) =>
    Effect.flatMap(Schema.encodeEffect(HistoryFile)(entries), json => {
      const temporary = `${historyPath}.${globalThis.crypto.randomUUID()}.tmp`
      return Effect.andThen(fs.writeFileString(temporary, json), fs.rename(temporary, historyPath))
    })

  /**
   * Content address of a set of plugins: their files' hashes, and each plugin's import-graph hash when the host follows
   * one. A helper edit changes `imports` alone, and must still be a new manifest.
   */
  const manifestOf = (files: FileHashes, imports: FileHashes = {}) =>
    hash(
      [
        ...Object.keys(files)
          .sort()
          .map(key => `${key}:${files[key]}`),
        ...Object.keys(imports)
          .filter(key => key in files)
          .sort()
          .map(key => `${key}~${imports[key]}`),
      ].join('\n'),
    )

  const blobOf = (contentHash: string) => path.join(blobs, contentHash)

  /** The helper lists read or written so far, by graph hash: content-addressed, so never stale. */
  const trees = new Map<string, ReadonlyMap<string, string>>()

  /** Keeps the helpers of one graph, each content once, then the list naming them: a list on disk means its files are there. */
  const keepHelpers = (closure: ImportClosure) =>
    Effect.gen(function* () {
      if (closure.texts.size === 0) return
      trees.set(closure.hash, ImportTree.helpersIn(closure.tree))
      if (yield* fs.exists(blobOf(closure.hash))) return
      yield* Effect.forEach(
        closure.texts,
        ([contentHash, text]) => Effect.flatMap(fs.exists(blobOf(contentHash)), kept => (kept ? Effect.void : fs.writeFileString(blobOf(contentHash), text))),
        { discard: true },
      )
      yield* fs.writeFileString(blobOf(closure.hash), closure.tree)
    })

  const isInside = (directory: string, file: string) => {
    const relative = path.relative(directory, file)
    return !relative.startsWith('..') && !path.isAbsolute(relative)
  }
  const isInSource = (file: string) => sources.some(source => isInside(source.directory, file))

  /** Each plugin file's import graph on disk now, its helpers kept, for the keys that have one. */
  const graphsOf = (keys: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const closureOf = options.readClosures?.()
      const imports: Record<string, string> = {}
      const outside = new Set<string>()
      if (closureOf === undefined) return { imports, outside: [] }
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- in order, so a helper of several plugins is read and kept once
      for (const key of [...keys].sort()) {
        const file = Option.getOrUndefined(fileOf(key))
        const closure = file === undefined ? undefined : yield* closureOf(file)
        if (file === undefined || closure === undefined) continue
        yield* keepHelpers(closure)
        imports[key] = closure.hash
        for (const name of closure.files) {
          const helper = path.resolve(path.dirname(file), name)
          if (!isInSource(helper)) outside.add(helper)
        }
      }

      return { imports, outside: [...outside].sort() }
    })

  const treeOf = (identity: string) =>
    Effect.gen(function* () {
      const known = trees.get(identity)
      if (known !== undefined) return known
      const tree = ImportTree.helpersIn(yield* fs.readFileString(blobOf(identity)))
      trees.set(identity, tree)

      return tree
    })

  /** The helper files one version ran, absolute → content hash; `None` when the history never kept them. */
  const helpersOf = (version: PluginVersion) =>
    Effect.gen(function* () {
      const file = fileOf(version.key)
      // A version that goes by its file's own hash was recorded without its graph.
      if (Option.isNone(file) || version.identity === version.hash) return Option.none<ReadonlyMap<string, string>>()
      if (version.identity === (yield* hash(ImportTree.ownLine(version.hash)))) return Option.some<ReadonlyMap<string, string>>(new Map())
      if (!(yield* fs.exists(blobOf(version.identity)))) return Option.none<ReadonlyMap<string, string>>()
      const tree = yield* treeOf(version.identity)

      return Option.some<ReadonlyMap<string, string>>(
        new Map([...tree].map(([name, contentHash]) => [path.resolve(path.dirname(file.value), name), contentHash])),
      )
    })

  /** The kept content of one plugin file version. */
  const textOf = (contentHash: string) => fs.readFileString(blobOf(contentHash))

  /** Every file one version is made of, absolute → text; `None` when the history never kept its helpers. */
  const textsOf = (version: PluginVersion) =>
    Effect.gen(function* () {
      const file = fileOf(version.key)
      const helpers = yield* helpersOf(version)
      if (Option.isNone(file) || Option.isNone(helpers)) return Option.none<ReadonlyMap<string, string>>()
      const texts = yield* Effect.forEach([[file.value, version.hash] as const, ...helpers.value], ([name, contentHash]) =>
        Effect.map(fs.readFileString(blobOf(contentHash)), text => [name, text] as const),
      )

      return Option.some<ReadonlyMap<string, string>>(new Map(texts))
    })

  /**
   * The graph hash a recorded plugin version is served under: the one its entry holds, or for an entry of a host that did
   * not follow imports, the file's own when it imports no other. `None`: what it ran is not known.
   */
  const identityOf = (entry: HistoryEntry, key: string) =>
    Effect.gen(function* () {
      const contentHash = entry.files[key] ?? ''
      const identity = entry.imports?.[key]
      if (identity !== undefined) return Option.as(yield* helpersOf({ key, hash: contentHash, identity }), identity)
      const alone = relativeSpecifiers(yield* fs.readFileString(blobOf(contentHash))).length === 0

      return alone ? Option.some(yield* hash(ImportTree.ownLine(contentHash))) : Option.none<string>()
    })

  /**
   * The graph hash of a kept plugin file with the helpers on disk now, which are what a host that does not follow imports
   * runs it with; they are kept, so the version can be served. `None` when the host follows no imports.
   */
  const identityWithHelpersNow = (key: string, contentHash: string) =>
    Effect.gen(function* () {
      const file = fileOf(key)
      const closureOf = options.readClosures?.()
      if (Option.isNone(file) || closureOf === undefined) return Option.none<string>()
      const closure = yield* closureOf(file.value, yield* textOf(contentHash))
      if (closure === undefined) return Option.none<string>()
      yield* keepHelpers(closure)

      return Option.some(closure.hash)
    })

  /** Hashes the content of one plugin file, keeping it as a blob. */
  const store = (file: string) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(file)
      const contentHash = yield* hash(text)
      const blob = blobOf(contentHash)
      if (!(yield* fs.exists(blob))) yield* fs.writeFileString(blob, text)

      return contentHash
    })

  const listed = () =>
    Effect.map(
      Effect.forEach(sources, source =>
        Effect.map(fs.readDirectory(source.directory), names => names.filter(isPluginFile).map(name => `${source.name}/${name}`)),
      ),
      keys => keys.flat(),
    )

  /** Hashes and stores the current plugin files of every source. */
  const snapshot = Effect.gen(function* () {
    const keys = yield* listed()
    const hashes = yield* Effect.forEach(keys, key => store(Option.getOrThrow(fileOf(key))), { concurrency: 'unbounded' })
    const files = Object.fromEntries(keys.map((key, index) => [key, hashes[index] ?? '']))
    const { imports, outside } = yield* graphsOf(keys)

    return { manifest: yield* manifestOf(files, imports), files, imports, outside } satisfies Snapshot
  })

  /** Writes one kept content to `file` unless it holds it already; answers whether it wrote. */
  const writeBack = (file: string, contentHash: string) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(blobOf(contentHash))
      const now = yield* Effect.option(fs.readFileString(file))
      if (Option.isSome(now) && now.value === text) return false
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(file, text)

      return true
    })

  /**
   * Makes the source directories hold exactly the plugin files of `files`, and the helper files `imports` names as those
   * versions had them. A helper is left as it is when it lies outside every source (other programs may use it) or when two
   * plugins of the set ran different contents of it. Answers the helper files it wrote.
   */
  const restore = (files: FileHashes, imports: FileHashes = {}) =>
    Effect.gen(function* () {
      const present = yield* listed()
      yield* Effect.forEach(
        present.filter(key => !(key in files)),
        key => fs.remove(Option.getOrThrow(fileOf(key))),
        { discard: true },
      )
      const pluginFiles = new Set(Object.keys(files).map(key => Option.getOrThrow(fileOf(key))))
      const helpers = new Map<string, Set<string>>()
      const graphs = yield* Effect.forEach(Object.entries(imports), ([key, identity]) => helpersOf({ key, hash: files[key] ?? '', identity }))
      for (const graph of graphs) {
        for (const [file, contentHash] of Option.getOrElse(graph, (): ReadonlyMap<string, string> => new Map())) {
          if (isInSource(file) && !pluginFiles.has(file)) helpers.set(file, (helpers.get(file) ?? new Set()).add(contentHash))
        }
      }
      const written = yield* Effect.forEach(
        [...helpers].filter(([, contents]) => contents.size === 1),
        ([file, contents]) => Effect.map(writeBack(file, [...contents][0] ?? ''), wrote => (wrote ? [file] : [])),
      )
      yield* Effect.forEach(Object.entries(files), ([key, contentHash]) => writeBack(Option.getOrThrow(fileOf(key)), contentHash), { discard: true })

      return written.flat().sort()
    })

  /** Removes the blobs no kept entry references; runs only after a commit dropped entries. */
  const collectBlobs = (kept: ReadonlyArray<HistoryEntry>) =>
    Effect.gen(function* () {
      const stored = yield* fs.readDirectory(blobs)
      const present = new Set(stored)
      const graphs = [...new Set(kept.flatMap(entry => Object.values(entry.imports ?? {})))].filter(identity => present.has(identity))
      const helpers = yield* Effect.forEach(graphs, treeOf)
      const referenced = new Set([...kept.flatMap(entry => Object.values(entry.files)), ...graphs, ...helpers.flatMap(tree => [...tree.values()])])
      const orphans = stored.filter(name => !referenced.has(name))
      yield* Effect.forEach(orphans, name => fs.remove(blobOf(name)), { discard: true })

      return orphans.length
    }).pipe(Effect.withSpan('plugin-history prune'))

  /**
   * Drops the entries that can never be tried again: a `rejected` attempt whose plugin files are all gone (the install
   * rolled its shim back, or the file was deleted) is a failure nobody can fix, and counting it kept `notre doctor` red
   * forever with one more entry per later attempt. A `reverted` entry stays, and so does anything holding refused
   * content: `plugins.revert` restores a reverted version's files from its blobs, and a condemned version must stay
   * condemned.
   */
  const forgetGone = (entries: ReadonlyArray<HistoryEntry>) =>
    Effect.gen(function* () {
      const gone = yield* Effect.forEach(entries, entry =>
        Effect.gen(function* () {
          if (entry.status !== 'rejected' || Object.keys(entry.refused ?? {}).length > 0) return false
          const present = yield* Effect.forEach(
            Object.keys(entry.files),
            key => Option.match(fileOf(key), { onNone: () => Effect.succeed(false), onSome: file => fs.exists(file) }),
            { concurrency: 'unbounded' },
          )

          return !present.some(Boolean)
        }),
      )

      return entries.filter((_, index) => gone[index] !== true)
    })

  /** Appends `entry`, optionally settling the entry it supersedes, in one write, then applies the retention limit. */
  const commit = (change: { readonly append: NewEntry; readonly settle?: { readonly id: number; readonly patch: Partial<NewEntry> } }) =>
    Effect.gen(function* () {
      const entries = yield* read
      const created: HistoryEntry = { ...change.append, id: (entries.at(-1)?.id ?? 0) + 1, at: yield* Clock.currentTimeMillis }
      const settle = change.settle
      const settled = settle === undefined ? entries : entries.map(entry => (entry.id === settle.id ? { ...entry, ...settle.patch } : entry))
      const all = [...settled, created]
      const kept = yield* forgetGone(retainedEntries(all, options.limit ?? defaultHistoryLimit))
      yield* write(kept)
      if (kept.length < all.length) yield* collectBlobs(kept)

      return created
    })

  const find = (id: number) => Effect.map(read, entries => Option.fromNullishOr(entries.find(entry => entry.id === id)))

  /**
   * Drops every entry that never served (status `rejected`) and the blobs only those used. A version that failed to load
   * an installation never adopted is history's record of a mistyped install, not something anyone can fix or revert to:
   * left in, it keeps `doctor` red forever and grows with each attempt.
   */
  const forgetRejected = Effect.gen(function* () {
    const entries = yield* read
    const kept = entries.filter(entry => entry.status !== 'rejected')
    if (kept.length === entries.length) return { forgotten: 0, kept: kept.length }
    yield* write(kept)
    yield* collectBlobs(kept)

    return { forgotten: entries.length - kept.length, kept: kept.length }
  })

  /** Every refused (file key, version hash) pair across the history. */
  const refusals = Effect.map(read, entries => {
    const refused = new Map<string, Set<string>>()
    for (const entry of entries) {
      for (const [key, contentHash] of Object.entries(entry.refused ?? {})) refused.set(key, (refused.get(key) ?? new Set()).add(contentHash))
    }
    return refused
  })

  return {
    read,
    snapshot,
    restore,
    commit,
    find,
    forgetRejected,
    refusals,
    manifestOf,
    graphsOf,
    helpersOf,
    textOf,
    textsOf,
    identityOf,
    identityWithHelpersNow,
    hasPlugins: Effect.map(Effect.suspend(listed), keys => keys.length > 0),
    store,
    fileOf,
    setSources,
    available,
  }
})
