import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Option, Path, Schema, Stdio, Stream } from 'effect'
import { Digest } from 'effect/crypto'
import { build } from 'rolldown'
import { keepSideEffects, workerdAlias } from './bundle.ts'

/** A module a build read, or the bundle it wrote: its path and its content identity. */
const Fingerprint = Schema.Tuple([Schema.String, Schema.String])
type Fingerprint = typeof Fingerprint.Type
const Manifest = Schema.Struct({ minify: Schema.Boolean, bundle: Fingerprint, inputs: Schema.Array(Fingerprint) })
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(Manifest))

const paths = Effect.gen(function* () {
  const path = yield* Path.Path

  const local = (relative: string) => path.fromFileUrl(new URL(relative, import.meta.url))
  return { bundle: yield* local('../dist/worker.js'), manifest: yield* local('../dist/worker.inputs.json'), entry: yield* local('./worker.ts') }
})

/** The three files one build reads and writes: the entry module, the bundle, and the manifest recording what it came from. */
interface Locations {
  readonly entry: string
  readonly file: string
  /** `undefined` for a bundle outside `dist`: a `--out` build records no manifest and is never reused. */
  readonly manifest: string | undefined
}

/**
 * Where a build reads and writes. The defaults are the checkout's own `dist/`, which the workerd tests and the deploy
 * use; a caller may place the whole set under a scratch directory instead, and then only that directory is touched.
 */
const locations = (overrides: { readonly entry?: string | undefined; readonly file?: string | undefined; readonly manifest?: string | undefined }) =>
  Effect.map(paths, defaults => {
    const file = overrides.file ?? defaults.bundle
    return {
      entry: overrides.entry ?? defaults.entry,
      file,
      manifest: overrides.manifest ?? (file === defaults.bundle ? defaults.manifest : undefined),
    } satisfies Locations
  })

/**
 * Bytes per read step when a file is identified or compressed. Every read here is bounded by this, never by the file's
 * size: a bundle is a few hundred kilobytes today and the largest module in the graph is under this chunk already.
 */
const chunkBytes = 256 * 1024

/** The fold state of one pass over a file: the bytes counted so far and one digest per chunk already read. */
interface Reading {
  readonly bytes: number
  readonly chunkDigests: ReadonlyArray<Uint8Array>
}

interface Scanned {
  readonly fingerprint: Fingerprint
  readonly bytes: number
}

/** Nothing read yet: worth a function because the fold's initial state is built per run. */
const emptyReading = (): Reading => ({ bytes: 0, chunkDigests: [] })

/**
 * One bounded pass over a file: how many bytes it holds and its content identity — the SHA-256 of the SHA-256 of each
 * chunk it was read in, so identifying a module costs one chunk of memory instead of the module's whole size, and a
 * change anywhere in the file changes the identity. Length and timestamps play no part: a checkout that restores them
 * leaves the identity alone only when the content is really the same.
 */
const scan = Effect.fn('worker scan')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const digest = yield* Digest.Digest
  const width = Digest.sha256.outputLength
  const size = Number((yield* fs.stat(file)).size)
  // One read for the ordinary module, whose whole content fits the bound; a stream of chunks for anything larger. Both
  // end at the same identity: the digest of one digest per chunk read.
  const scanned =
    size <= chunkBytes
      ? yield* Effect.flatMap(fs.readFile(file), bytes =>
          Effect.map(digest.digest(Digest.sha256, bytes), hashed => ({ bytes: bytes.byteLength, chunkDigests: [hashed] })),
        )
      : yield* fs.stream(file, { chunkSize: chunkBytes }).pipe(
          Stream.runFoldEffect(emptyReading, (accumulated, chunk) =>
            Effect.map(digest.digest(Digest.sha256, chunk), hashed => ({
              bytes: accumulated.bytes + chunk.byteLength,
              chunkDigests: [...accumulated.chunkDigests, hashed],
            })),
          ),
        )

  const joined = new Uint8Array(scanned.chunkDigests.length * width)
  for (const [index, hashed] of scanned.chunkDigests.entries()) joined.set(hashed, index * width)
  return { fingerprint: [file, yield* digest.digestHex(Digest.sha256, joined)], bytes: scanned.bytes } satisfies Scanned
})

/**
 * What a file holds, or `undefined` when there is nothing to read. Rolldown's own virtual modules
 * (`\0rolldown/runtime.js`) have no file behind them.
 */
const content = Effect.fn('worker content')(function* (file: string) {
  if (file.startsWith('\0')) return undefined
  return yield* scan(file).pipe(Effect.orElseSucceed(() => undefined))
})

const identity = Effect.fn('worker identity')(function* (file: string) {
  return (yield* content(file))?.fingerprint
})

const gzipLength = Effect.fn('worker gzip')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  // A `CompressionStream` writes `BufferSource`, and the platform's chunks are a `Uint8Array` over any buffer: the copy
  // is one chunk, not the file.
  const chunks = fs.stream(file, { chunkSize: chunkBytes }).pipe(Stream.map(chunk => new Uint8Array(chunk)))
  const compressed = Stream.toReadableStream(chunks).pipeThrough(new CompressionStream('gzip'))
  return yield* Stream.fromReadableStream<BufferSource, unknown>({ evaluate: () => compressed, onError: cause => cause }).pipe(
    Stream.runFold(
      () => 0,
      (total, chunk) => total + chunk.byteLength,
    ),
    Effect.orDie,
  )
})

/** The bundle's reported size: its byte count from the identity pass it already paid for, and its gzipped size. */
const sizes = Effect.fn('worker sizes')(function* (file: string, bytes: number) {
  return { path: file, bytes, gzipBytes: yield* gzipLength(file) }
})

/** Bundles one ESM file for workerd and reports its retained modules and external imports. */
export const bundleWorker = Effect.fn('worker bundle')(function* (options: { readonly minify: boolean; readonly entry: string; readonly file: string }) {
  const output = yield* Effect.promise(() =>
    build({
      input: options.entry,
      platform: 'neutral',
      resolve: { conditionNames: ['workerd', 'worker', 'browser', 'import', 'default'], alias: workerdAlias },
      external: [/^cloudflare:/, /^node:/],
      treeshake: { moduleSideEffects: keepSideEffects },
      output: { file: options.file, format: 'esm', minify: options.minify, codeSplitting: false },
      logLevel: 'warn',
    }),
  )

  const chunks = output.output.filter(chunk => chunk.type === 'chunk')
  return {
    moduleIds: chunks.flatMap(chunk => chunk.moduleIds),
    imports: chunks.flatMap(chunk => [...chunk.imports, ...chunk.dynamicImports]),
  }
})

/** Where a build reads and writes, one per `buildWorker` and `ensureWorker` call. */
interface BuildOptions {
  readonly minify: boolean
  readonly entry?: string | undefined
  readonly file?: string | undefined
  readonly manifest?: string | undefined
}

const buildNow = Effect.fn('worker build')(function* (options: BuildOptions) {
  const fs = yield* FileSystem.FileSystem
  const where = yield* locations(options)
  const started = performance.now()
  const bundleGraph = yield* bundleWorker({ entry: where.entry, file: where.file, minify: options.minify })
  const milliseconds = Math.round(performance.now() - started)
  const inputs = (yield* Effect.forEach(bundleGraph.moduleIds, identity, { concurrency: 'unbounded' })).filter(input => input !== undefined)
  const bundle = yield* content(where.file)
  if (bundle === undefined) return yield* Effect.die(new Error(`rolldown reported success but wrote no ${where.file}`))
  if (where.manifest !== undefined) yield* fs.writeFileString(where.manifest, encodeManifest({ minify: options.minify, bundle: bundle.fingerprint, inputs }))

  return { ...(yield* sizes(where.file, bundle.bytes)), milliseconds, reused: false }
})

const isFresh = Effect.fn('worker freshness')(function* (minify: boolean, where: Locations) {
  if (where.manifest === undefined) return false
  const manifest = yield* (yield* FileSystem.FileSystem).readFileString(where.manifest).pipe(Effect.flatMap(decodeManifest), Effect.option)
  if (Option.isNone(manifest) || manifest.value.minify !== minify) return false
  const unchanged = yield* Effect.forEach(
    [manifest.value.bundle, ...manifest.value.inputs],
    ([file, expected]) => Effect.map(identity(file), current => current !== undefined && current[1] === expected),
    { concurrency: 'unbounded' },
  )

  return unchanged.every(Boolean)
})

const ensure = Effect.fn('worker ensure')(function* (options: BuildOptions) {
  const where = yield* locations(options)
  if (!(yield* isFresh(options.minify, where))) return yield* buildNow(options)
  const bundle = yield* content(where.file)
  if (bundle === undefined) return yield* buildNow(options)

  return { ...(yield* sizes(where.file, bundle.bytes)), milliseconds: 0, reused: true }
})

/**
 * The bundle from the last build when the content of every module it was built from, and of the bundle itself, is what
 * the manifest recorded, otherwise a fresh build. Any edit rebuilds — including one that keeps a module's byte length
 * and gets its old mtime back, which a checkout that restores timestamps produces and a `stat` comparison misses. A new
 * import edits an input, so it rebuilds too.
 */
export const ensureWorker = (options: BuildOptions) => ensure(options).pipe(Effect.provide(Digest.layerWebCrypto))

if (import.meta.main) {
  Effect.gen(function* () {
    const argv = yield* (yield* Stdio.Stdio).args
    const out = argv.indexOf('--out')
    yield* Console.log(yield* buildNow({ minify: argv.includes('--minify'), file: out === -1 ? undefined : argv[out + 1] }))
  }).pipe(Effect.provide(Digest.layerWebCrypto), Effect.provide(NodeServices.layer), NodeRuntime.runMain)
}
