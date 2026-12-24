import { Host } from '@notrecode/host'
import * as Digest from 'effect/crypto/Digest'
import { Clock, Console, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { recordedKey, RecordedReads, recordingEnvironment, recordingOf, writtenSince } from './recorded.ts'

/**
 * Work avoidance for the repository's gates: a gate declares the globs its answer depends on, and a run whose inputs
 * hash to the key of the last successful run is skipped. Every gate that uses this is a `--check`: it reads its inputs
 * and writes nothing, so a cache hit reports the same verdict the run would have.
 *
 * The key is a content hash, never a timestamp: a changed input always reruns the gate. The cache lives under
 * `node_modules/.cache/notrecode-gates` (never committed, `NOTRECODE_GATE_CACHE_DIR` points it elsewhere and the tests use a
 * temporary directory), and `--no-cache` forces the run.
 */

/** One gate's cache identity: the name it is stored under, and the inputs whose content decides whether it must run. */
export interface GateScope {
  readonly gate: string
  readonly root: string
  /** Repository-relative globs: `*` stays within one path segment, `**` crosses segments. */
  readonly globs: ReadonlyArray<string>
  /** The `--no-cache` flag: run the gate even when its inputs are unchanged. */
  readonly noCache: boolean
  /** What earlier gates of the same run already read of `root` (`GateCache.reads`); absent, every read goes to disk. */
  readonly reads?: GateReads
}

/**
 * The folders listed and the files read so far under one root, for a tool that asks several gates in a row: their globs
 * overlap almost whole, and each used to walk and read the tree again. It holds the tree as it was first seen, so it
 * belongs to one run of checks that write no input, never to a process that regenerates files.
 */
export interface GateReads {
  readonly folders: Map<string, ReadonlyArray<string>>
  readonly files: Map<string, Uint8Array>
  /** What a recorded key asked: a file's hash, a folder's own names, and what a path is. */
  readonly digests: Map<string, string>
  readonly names: Map<string, string>
  readonly kinds: Map<string, string>
}

/** A failure of the cache itself. The inputs could not be read, so "unchanged" cannot be claimed. */
export class GateCacheFailure extends Schema.TaggedError<GateCacheFailure>()('GateCacheFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a hash covered: the key, and how many input files it read. */
export interface GateFingerprint {
  readonly key: string
  readonly files: number
}

/** What a walk needs from one glob: its literal file, or the directory before its first magic character and its pattern. */
interface Walk {
  readonly literal: boolean
  readonly directory: string
  readonly pattern: RegExp
}

// The folders `.gitignore` keeps out of the tree: build output and scratch space are nobody's input, and a gate running
// beside this one creates and deletes them mid-walk (2026-12-07: the bundle-pty system gate removed
// `apps/cli/.tmp/bundle-pty-*/dist.next/chunks/*.mjs` between this walk's listing and its stat, and typecheck was refused).
const skipped = new Set(['node_modules', '.git', '.jj', 'dist', 'dist.next', 'dist.prev', '.turbo', '.tmp', '.runtime', '.alchemy', '.cache'])

const unreadable = (what: string, error: { readonly message: string }) =>
  new GateCacheFailure({
    message: `could not read the input ${what}: ${error.message}`,
    hint: 'A gate whose inputs cannot be read is never skipped: fix the file, then run the gate again.',
  })

/** A compiled glob: `**` crosses directories, `*` and `?` stay within one. */
const globPattern = (glob: string): RegExp => {
  let source = '^'
  for (let index = 0; index < glob.length; index++) {
    const char = glob.charAt(index)
    if (char === '*') {
      if (glob.charAt(index + 1) !== '*') {
        source += '[^/]*'
        continue
      }
      if (glob.charAt(index + 2) === '/') {
        source += '(?:[^/]+/)*'
        index += 2
        continue
      }
      source += '.*'
      index += 1
      continue
    }
    source += char === '?' ? '[^/]' : char.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(`${source}$`, 'u')
}

const walkOf = (glob: string): Walk => {
  const magic = glob.search(/[*?]/u)
  if (magic === -1) return { literal: true, directory: glob, pattern: globPattern(glob) }
  const prefix = glob.slice(0, magic)
  const slash = prefix.lastIndexOf('/')
  return { literal: false, directory: slash === -1 ? '' : prefix.slice(0, slash), pattern: globPattern(glob) }
}

/** Every file under one directory, as paths relative to the gate's root. A directory that is not there holds nothing. */
const walk = Effect.fn('gate-cache walk')(function* (options: {
  readonly root: string
  readonly directory: string
  readonly reads: GateReads
}): Effect.fn.Return<ReadonlyArray<string>, GateCacheFailure, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const known = options.reads.folders.get(options.directory)
  if (known !== undefined) return known
  const list = (relative: string) =>
    fs.readDirectory(relative === '' ? options.root : path.join(options.root, relative)).pipe(
      Effect.catchTag('PlatformError', error => (error.reason._tag === 'NotFound' ? Effect.succeed<ReadonlyArray<string>>([]) : Effect.fail(error))),
      Effect.mapError(error => unreadable(relative === '' ? '.' : relative, error)),
    )
  const files = yield* Effect.forEach(
    yield* list(options.directory),
    name =>
      Effect.gen(function* () {
        if (skipped.has(name)) return []
        const relative = options.directory === '' ? name : `${options.directory}/${name}`
        const info = yield* fs.stat(path.join(options.root, relative)).pipe(Effect.mapError(error => unreadable(relative, error)))
        if (info.type === 'Directory') return yield* walk({ root: options.root, directory: relative, reads: options.reads })

        return [relative]
      }),
    { concurrency: 8 },
  )
  const found = files.flat()
  options.reads.folders.set(options.directory, found)

  return found
})

const slug = (gate: string) =>
  gate
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')

const Keyed = Schema.Struct({ version: Schema.Literal(1), gate: Schema.String, key: Schema.String })

/** A run's answer and its key: over `reads` when the run was watched whole, over the gate's declared globs otherwise. */
const recordedEntry = <A>(value: Schema.Codec<A, unknown>) =>
  Schema.fromJsonString(Schema.Struct({ version: Schema.Literal(3), gate: Schema.String, key: Schema.String, reads: Schema.optionalKey(RecordedReads), value }))

/** Where a gate's cache entry lives: under the root's ignored `node_modules`, or `NOTRECODE_GATE_CACHE_DIR`. */
const directoryOf = Effect.gen(function* () {
  const path = yield* Path.Path
  const env = yield* (yield* Host).env

  const given = env['NOTRECODE_GATE_CACHE_DIR']
  return given === undefined || given === '' ? path.join('node_modules', '.cache', 'notrecode-gates') : given
})

const entryPath = Effect.fn('entry path')(function* (scope: GateScope) {
  const path = yield* Path.Path

  return path.join(scope.root, yield* directoryOf, `${slug(scope.gate)}.json`)
})

/** A cache entry's text, or `undefined` when there is no readable file at that path. */
const readText = Effect.fn('text read')(function* (file: string): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return undefined
  return yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined))
})

/** Write one entry, making its directory. A cache that cannot be written only costs a rerun, so it never fails the gate. */
const writeEntry = Effect.fn('entry write')(function* (file: string, body: string): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.ignore)
  yield* fs.writeFileString(file, body).pipe(Effect.ignore)
})

/** The key of the last successful run, or `undefined` when there is no readable entry for this gate. */
const readKey = Effect.fn('key read')(function* (file: string): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem> {
  const text = yield* readText(file)

  if (text === undefined) return undefined
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Keyed))(text)
  return Option.isSome(decoded) ? decoded.value.key : undefined
})

/**
 * The fingerprint, or `undefined` when an input cannot be read: a cache that cannot take its key is a miss, so the gate
 * runs and answers, and nothing is stored. It never fails the gate it was only meant to skip.
 */
const keyOrMiss = (scope: GateScope): Effect.Effect<GateFingerprint | undefined, never, FileSystem.FileSystem | Path.Path> =>
  GateCache.fingerprint(scope).pipe(
    Effect.catchTag('GateCacheFailure', error => Effect.as(Console.error(`gate cache: ${scope.gate} runs uncached, ${error.message}`), undefined)),
  )

/**
 * The answer of a gate's last green run while nothing that run read has changed, or the answer of a new one. A run that
 * answers nothing was red and is never stored; one nobody could watch whole is keyed on `scope.globs`.
 */
const recorded = <A, E, R>(options: {
  readonly scope: GateScope
  readonly always: ReadonlyArray<string>
  readonly schema: Schema.Codec<A, unknown>
  readonly run: (environment: Readonly<Record<string, string>>) => Effect.Effect<Option.Option<A>, E, R>
}): Effect.Effect<{ readonly cached: boolean; readonly value: Option.Option<A> }, E | GateCacheFailure, R | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const scope = { ...options.scope, reads: options.scope.reads ?? GateCache.reads() }
    const entry = recordedEntry(options.schema)
    const file = yield* entryPath(scope)
    const base = yield* keyOrMiss({ ...scope, globs: options.always })
    // Keyed on the globs alone, the entry still answers for the files the gate never reads itself.
    const keyOf = (reads: RecordedReads | undefined) =>
      Effect.gen(function* () {
        if (base === undefined) return undefined
        if (reads !== undefined) return yield* recordedKey({ root: scope.root, reads, known: scope.reads, base: base.key })
        const declared = yield* keyOrMiss({ ...scope, globs: [...scope.globs, ...options.always] })

        return declared?.key
      })
    const text = scope.noCache ? undefined : yield* readText(file)
    const stored = text === undefined ? Option.none() : Schema.decodeUnknownOption(entry)(text)
    if (Option.isSome(stored) && (yield* keyOf(stored.value.reads)) === stored.value.key) return { cached: true, value: Option.some(stored.value.value) }
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'gate-cache-reads-' }).pipe(Effect.option)
    const started = yield* Clock.currentTimeMillis
    const value = yield* options.run(Option.isNone(directory) ? {} : yield* recordingEnvironment({ root: scope.root, directory: directory.value }))
    if (Option.isNone(value)) return { cached: false, value }
    const recording = Option.isNone(directory) ? { incomplete: 'its folder could not be made' } : yield* recordingOf(directory.value)
    const reads = 'reads' in recording ? recording.reads : undefined
    if ('incomplete' in recording) yield* Console.error(`${scope.gate}: keyed on its declared inputs, its reads are not all known: ${recording.incomplete}`)
    if (reads !== undefined && (yield* writtenSince({ root: scope.root, reads, started }))) return { cached: false, value }
    const key = yield* keyOf(reads)
    if (key === undefined) return { cached: false, value }
    const body = { version: 3 as const, gate: scope.gate, key, value: value.value, ...(reads === undefined ? {} : { reads }) }
    // A value its own schema cannot encode can never be read back, so it is not cached: one line says why, and the gate still answers.
    yield* Schema.encodeEffect(entry)(body).pipe(
      Effect.matchEffect({
        onSuccess: encoded => writeEntry(file, `${encoded}\n`),
        onFailure: error => Console.error(`gate cache: ${scope.gate} answered a value its schema cannot encode, so this run is not cached: ${error.message}`),
      }),
    )

    return { cached: false, value }
  }).pipe(Effect.scoped)

/** Reading and writing the gates' cache entries, and the hash that decides whether one may be reused. */
export class GateCache {
  /** An empty memory of one root, to hand to every gate of one run. */
  static readonly reads = (): GateReads => ({ folders: new Map(), files: new Map(), digests: new Map(), names: new Map(), kinds: new Map() })

  /** The repository-relative files one gate's globs select, sorted: the input set its hash covers. */
  static readonly inputsOf = (options: {
    readonly root: string
    readonly globs: ReadonlyArray<string>
    readonly reads?: GateReads
  }): Effect.Effect<ReadonlyArray<string>, GateCacheFailure, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const selected = new Set<string>()
      const reads = options.reads ?? GateCache.reads()
      for (const glob of options.globs) {
        const entry = walkOf(glob)
        if (entry.literal) {
          if (yield* fs.exists(path.join(options.root, glob)).pipe(Effect.orElseSucceed(() => false))) selected.add(glob)
          continue
        }
        for (const file of yield* walk({ root: options.root, directory: entry.directory, reads })) {
          if (entry.pattern.test(file)) selected.add(file)
        }
      }

      return [...selected].sort()
    })

  /** The content hash of a gate's inputs: each selected file's path, then its bytes, in name order. */
  static readonly fingerprint = (options: {
    readonly root: string
    readonly globs: ReadonlyArray<string>
    readonly reads?: GateReads
  }): Effect.Effect<GateFingerprint, GateCacheFailure, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const digest = yield* Digest.Digest
      const encoder = new TextEncoder()
      const reads = options.reads ?? GateCache.reads()
      const files = yield* GateCache.inputsOf({ ...options, reads })
      const contents = yield* Effect.forEach(
        files,
        file =>
          Effect.gen(function* () {
            const known = reads.files.get(file)
            if (known !== undefined) return [file, known] as const
            const bytes = yield* fs.readFile(path.join(options.root, file)).pipe(Effect.mapError(error => unreadable(file, error)))
            reads.files.set(file, bytes)

            return [file, bytes] as const
          }),
        { concurrency: 16 },
      )
      const chunks: Array<Uint8Array> = []
      let size = 0
      for (const [file, bytes] of contents) {
        const header = encoder.encode(`${file}\u0000${bytes.byteLength}\u0000`)
        chunks.push(header, bytes)
        size += header.byteLength + bytes.byteLength
      }
      const joined = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        joined.set(chunk, offset)
        offset += chunk.byteLength
      }
      const key = yield* digest.digestHex(Digest.sha256, joined)

      return { key, files: files.length }
    }).pipe(Effect.provide(Digest.layerWebCrypto))

  /**
   * Run a gate unless its inputs are unchanged since its last successful run. The run happens only on a miss, so a hit
   * costs one walk and one hash. The entry records the key of the run that passed, and is never written after a failure:
   * a red gate reruns every time until it is green. A gate here is a `--check`, so it does not write its own inputs and
   * the key taken before it ran is the key of its result.
   */
  static readonly runCached = <E, R>(options: {
    readonly scope: GateScope
    readonly run: Effect.Effect<boolean, E, R>
  }): Effect.Effect<{ readonly cached: boolean }, E | GateCacheFailure, R | FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const file = yield* entryPath(options.scope)
      const current = options.scope.noCache ? undefined : yield* keyOrMiss(options.scope)
      if (current !== undefined && (yield* readKey(file)) === current.key) return { cached: true }
      const passed = yield* options.run
      if (!passed) return { cached: false }
      const key = current === undefined ? (yield* keyOrMiss(options.scope))?.key : current.key
      if (key !== undefined) yield* writeEntry(file, `${JSON.stringify({ version: 1, gate: options.scope.gate, key })}\n`)

      return { cached: false }
    })

  /**
   * `runCached`, keyed on what the last green run really read instead of on the globs it may read. `run` gets the
   * variables that make its Node processes record themselves; `scope.globs` stays the key of a run nobody could watch
   * whole, and `always` are the files that decide the answer without the check reading them.
   */
  static readonly runRecorded = <E, R>(options: {
    readonly scope: GateScope
    readonly always: ReadonlyArray<string>
    readonly run: (environment: Readonly<Record<string, string>>) => Effect.Effect<boolean, E, R>
  }): Effect.Effect<{ readonly cached: boolean }, E | GateCacheFailure, R | FileSystem.FileSystem | Path.Path> =>
    recorded({
      scope: options.scope,
      always: options.always,
      schema: Schema.Literal(true),
      run: env => Effect.map(options.run(env), passed => (passed ? Option.some(true as const) : Option.none())),
    })

  /**
   * Read a value a gate computes, without recomputing it while nothing its last run read has changed: the shape for a
   * gate whose expensive step is one subprocess and whose cheap steps must still run (`map --check` reads the operation
   * registry through three CLI boots, then resolves its own evidence paths on every run). Keyed as `runRecorded` is; a
   * stored value that no longer decodes is a miss.
   */
  static readonly value = <A, E, R>(options: {
    readonly scope: GateScope
    readonly always: ReadonlyArray<string>
    readonly schema: Schema.Codec<A, unknown>
    readonly compute: (environment: Readonly<Record<string, string>>) => Effect.Effect<A, E, R>
  }): Effect.Effect<A, E | GateCacheFailure, R | FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const answer = yield* recorded({ ...options, run: env => Effect.asSome(options.compute(env)) })

      return yield* Effect.orDie(Effect.fromOption(answer.value))
    })
}
