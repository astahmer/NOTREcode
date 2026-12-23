import { Config, Effect, FileSystem, Option, Path, type PlatformError, Result, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { Base64 } from 'effect/encoding'
import { processState } from '@notrecode/kernel/process-state'

/**
 * The static files of the web UI, compressed once: the route sends those bytes as they are to a browser that accepts their
 * coding. Two sources, in this order: the map a binary carries (`embedded-assets.ts`, rewritten by
 * `apps/cli/build.ts`), then `apps/web/dist` read from disk. A source checkout has no embedded map; a built binary has no
 * dist. Neither means the UI was never built, and the route answers 503 with the command.
 *
 * `loadWebAssets` is the loader, not the read: it hands out an effect that reads the build once, so the server creates one
 * in its setup and the route resolves it per request — a request never reads the disk twice, and two servers in one
 * process never share a read.
 */

/** How a file is held: brotli when the build compressed it (it has the time), gzip when this process did. */
export type WebAssetCoding = 'br' | 'gzip'

export interface WebAsset {
  /** The file's bytes, compressed with `coding`. */
  readonly bytes: Uint8Array
  readonly coding: WebAssetCoding
  /**
   * The same file in gzip, made on the first ask and kept: a browser offers brotli only over HTTPS and on localhost, so a
   * phone on the plain HTTP address takes this one.
   */
  readonly gzip: Effect.Effect<Uint8Array, WebAssetsFailure>
  /** A weak validator over those bytes: a file whose name carries no hash revalidates to a 304 instead of downloading again. */
  readonly etag: string
}

/**
 * Every file by its path, each read when it is asked for: a binary's file is decoded on its first request, so opening the
 * page costs the files it loads and not the whole build. A file read from disk is there already.
 */
export type WebAssets = ReadonlyMap<string, Effect.Effect<WebAsset, WebAssetsFailure>>

/** A static file that cannot be served as itself: the build produced it wrong, so rebuilding is the recovery. */
export class WebAssetsFailure extends Schema.TaggedError<WebAssetsFailure>()('WebAssetsFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The one failure of a broken build, named where it happens so both directions of the compression share its hint. */
const corruptAsset = (message: string) =>
  new WebAssetsFailure({ message, hint: 'Rebuild the UI with node apps/web/src/build.ts (a binary: node apps/cli/build.ts), then restart.' })

/** The route's paths, never the module's own: absolute, no `.` or `..` segment. */
const normalizePath = (path: string): string => {
  const trimmed = path.startsWith('/') ? path : `/${path}`
  return trimmed.replace(/\/\.\//gu, '/')
}

/** The two directions of a file's coding. */
export class WebAssetCodec {
  /** A stream that rejects instead of throwing: a corrupt asset is the build's failure, never a defect of the server. */
  static readonly gzip = (path: string, bytes: Uint8Array): Effect.Effect<Uint8Array, WebAssetsFailure> =>
    Effect.tryPromise({
      try: () => new Response(new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(),
      catch: cause => corruptAsset(`the built file ${path} could not be compressed: ${String(cause)}`),
    }).pipe(Effect.map(buffer => new Uint8Array(buffer)))

  /** The file itself, out of either coding. */
  static readonly decoded = (path: string, held: Pick<WebAsset, 'bytes' | 'coding'>): Effect.Effect<Uint8Array, WebAssetsFailure> =>
    Effect.tryPromise({
      try: () =>
        new Response(
          new Blob([new Uint8Array(held.bytes)]).stream().pipeThrough(new DecompressionStream(held.coding === 'br' ? 'brotli' : 'gzip')),
        ).arrayBuffer(),
      catch: cause => corruptAsset(`the built file ${path} is not ${held.coding === 'br' ? 'brotli' : 'gzip'}: ${String(cause)}`),
    }).pipe(Effect.map(buffer => new Uint8Array(buffer)))
}

const asset = Effect.fn('asset hash')(function* (path: string, bytes: Uint8Array, coding: WebAssetCoding) {
  const digest = yield* Digest.Digest
  const hex = yield* digest.digestHex(Digest.sha256, bytes).pipe(Effect.orDie)
  const gzip =
    coding === 'gzip'
      ? Effect.succeed(bytes)
      : yield* Effect.cached(WebAssetCodec.decoded(path, { bytes, coding }).pipe(Effect.flatMap(decoded => WebAssetCodec.gzip(path, decoded))))

  return { bytes, coding, gzip, etag: `W/"${hex.slice(0, 24)}"` } satisfies WebAsset
}, Effect.provide(Digest.layerWebCrypto))

/** Either alphabet, so a producer that emits base64 or base64url still decodes. */
const decodeAsset = Effect.fn('embedded decode')(function* (path: string, encoded: string): Effect.fn.Return<WebAsset, WebAssetsFailure> {
  const decoded = Base64.decode(encoded.replace(/-/gu, '+').replace(/_/gu, '/'))
  if (Result.isFailure(decoded)) return yield* corruptAsset(`the embedded web asset ${path} is not base64: ${decoded.failure.message}`)

  return yield* asset(path, decoded.success, 'br')
})

/** The map a binary carries. A file is decoded on its first request and kept; a request that is cut off keeps nothing. */
export const embeddedWebAssets = (assets: Readonly<Record<string, string>>): WebAssets =>
  new Map(
    Object.entries(assets).map(([path, encoded]) => {
      let kept: WebAsset | undefined
      const read = Effect.suspend(() =>
        kept === undefined
          ? Effect.tap(decodeAsset(path, encoded), decoded =>
              Effect.sync(() => {
                kept = decoded
              }),
            )
          : Effect.succeed(kept),
      )

      return [normalizePath(path), read]
    }),
  )

const digestOf = Effect.fn('asset digest')(function* (bytes: Uint8Array) {
  const digest = yield* Digest.Digest
  return yield* digest.digestHex(Digest.sha256, bytes).pipe(Effect.orDie)
}, Effect.provide(Digest.layerWebCrypto))

/**
 * Each directory's last read, by file: its bytes' digest and the asset served for them. `notre serve --hot` reads the
 * build again on every save (a new generation), and compressing all of it held the page's first request after the save
 * for over a second; a file whose bytes did not change keeps its gzip and ETag. Only digests and the assets are kept, and
 * each read replaces its directory's entry, so a file the build removed goes with it.
 */
const lastReads = processState({
  key: '@notrecode/web-app/assets-source#lastReads',
  make: () => new Map<string, ReadonlyMap<string, { readonly digest: string; readonly asset: WebAsset }>>(),
})

/** Every regular file under `directory`, keyed by its `/`-prefixed path; `None` when the directory does not exist. */
export const loadAssetsFrom = Effect.fn('assets from load')(function* (
  directory: string,
  /** How many files are read and compressed at once: a request waits for all of them, a read ahead of it takes its time. */
  concurrency = 8,
): Effect.fn.Return<Option.Option<WebAssets>, PlatformError.PlatformError | WebAssetsFailure, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (!(yield* fs.exists(directory))) return Option.none()
  const map = new Map<string, Effect.Effect<WebAsset>>()
  const previous = lastReads.get(directory)
  const read = new Map<string, { readonly digest: string; readonly asset: WebAsset }>()
  /**
   * A hot build deletes the files its last builds no longer hold (`apps/web/src/old-assets.ts`), also while this read runs:
   * one listed under `assets/` and gone since is no longer part of the build, and never fails the read of the others.
   */
  const goneAsset = (child: string) => (error: PlatformError.PlatformError | WebAssetsFailure) =>
    child.startsWith('assets/') && error._tag === 'PlatformError' && error.reason._tag === 'NotFound'
  const walk = (relative: string): Effect.Effect<void, PlatformError.PlatformError | WebAssetsFailure, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const entries = yield* fs.readDirectory(path.join(directory, relative))
      yield* Effect.forEach(
        entries,
        entry =>
          Effect.gen(function* () {
            const child = relative === '' ? entry : `${relative}/${entry}`
            // The builder's own notes beside a build (`.source-commit`, `.inputs.json`, `.asset-builds.json`) are not page files.
            if (child.startsWith('.')) return
            // A name under `assets/` carries its content's hash (the route caches it forever): read once, it is never read again.
            const hashed = child.startsWith('assets/') ? previous?.get(child) : undefined
            if (hashed !== undefined) {
              read.set(child, hashed)
              map.set(`/${child}`, Effect.succeed(hashed.asset))
              return
            }
            const absolute = path.join(directory, child)
            const info = yield* fs.stat(absolute)
            if (info.type === 'Directory') return yield* walk(child)
            const bytes = yield* fs.readFile(absolute)
            const digest = yield* digestOf(bytes)
            const kept = previous?.get(child)
            const served = kept?.digest === digest ? kept.asset : yield* asset(`/${child}`, yield* WebAssetCodec.gzip(`/${child}`, bytes), 'gzip')
            read.set(child, { digest, asset: served })
            map.set(`/${child}`, Effect.succeed(served))
          }).pipe(Effect.catchIf(goneAsset(relative === '' ? entry : `${relative}/${entry}`), () => Effect.void)),
        { concurrency, discard: true },
      )
    })
  yield* walk('')
  lastReads.set(directory, read)

  return Option.some(map)
})

/** The build directory read from disk: `NOTRECODE_WEB_DIST`, else this checkout's `apps/web/dist`. */
const diskDirectory = Effect.gen(function* () {
  const path = yield* Path.Path
  // `NOTRECODE_WEB_DIST` serves a build made with `node apps/web/src/build.ts --out-dir <dir>`: a process that must not read
  // the shared `apps/web/dist`, which any other build in the checkout empties and rewrites while this one reads it.
  const override = yield* Config.option(Config.String('NOTRECODE_WEB_DIST')).pipe(Effect.orDie)
  if (Option.isSome(override)) return override.value
  // This module's own URL is always a file URL: a platform that says otherwise is a porting defect, not a broken build.
  return yield* path.fromFileUrl(new URL('../../../apps/web/dist', import.meta.url)).pipe(Effect.orDie)
})

const read = Effect.gen(function* () {
  // Loaded by the first request for the page: in a bundle this module holds the whole UI, which a server nobody opens never needs.
  const { embeddedAssets } = yield* Effect.tryPromise({
    try: () => import('./embedded-assets.ts'),
    catch: cause => corruptAsset(`the embedded web UI could not be loaded: ${String(cause)}`),
  })
  if (embeddedAssets !== null) return Option.some(embeddedWebAssets(embeddedAssets))
  return yield* loadAssetsFrom(yield* diskDirectory)
})

/**
 * Compresses a checkout's build before anyone asks for it, one file at a time. What it leaves in `lastReads` is what the
 * first request would have waited for. It hands out nothing, so a build that is absent or cannot be read now is looked for
 * again by that request, which answers for it.
 */
export const readAhead = Effect.fn('web assets read ahead')(
  function* () {
    yield* loadAssetsFrom(yield* diskDirectory, 1)
  },
  Effect.catchCause(cause => Effect.logDebug('the web UI could not be read ahead of its first request', cause)),
)

/**
 * The UI's assets, read once: the loader the server creates in its setup and the route resolves per request, so the first
 * request reads the build and the rest share it. Nothing is module-level, so two servers in one process read their own,
 * and the file system it reads with is the one it was built in. `None` is a build that was never made, which the route
 * answers 503 for; a map it cannot read is a `WebAssetsFailure` naming the rebuild.
 */
export const loadWebAssets: Effect.Effect<
  Effect.Effect<Option.Option<WebAssets>, PlatformError.PlatformError | WebAssetsFailure>,
  never,
  FileSystem.FileSystem | Path.Path
> = Effect.flatMap(Effect.context<FileSystem.FileSystem | Path.Path>(), context => Effect.cached(Effect.provideContext(read, context)))
