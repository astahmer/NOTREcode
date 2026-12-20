import { Config, Effect, FileSystem, Option, Path, type PlatformError, Result, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { Base64 } from 'effect/encoding'
import { processState } from '@notrecode/kernel/process-state'
import { embeddedAssets } from './embedded-assets.ts'

/**
 * The static files of the web UI, gzipped once: the route sends the gzip as-is when the browser accepts it and
 * decompresses otherwise. Two sources, in this order: the map a binary carries (`embedded-assets.ts`, rewritten by
 * `apps/cli/build.ts`), then `apps/web/dist` read from disk. A source checkout has no embedded map; a built binary has no
 * dist. Neither means the UI was never built, and the route answers 503 with the command.
 *
 * `loadWebAssets` is the loader, not the read: it hands out an effect that reads the build once, so the server creates one
 * in its setup and the route resolves it per request — a request never reads the disk twice, and two servers in one
 * process never share a read.
 */

export interface WebAsset {
  /** The file's bytes, gzip-compressed. */
  readonly gz: Uint8Array
  /** A weak validator over those bytes: a file whose name carries no hash revalidates to a 304 instead of downloading again. */
  readonly etag: string
}

export type WebAssets = ReadonlyMap<string, WebAsset>

/** A static file that cannot be served as itself: the build produced it wrong, so rebuilding is the recovery. */
export class WebAssetsFailure extends Schema.TaggedError<WebAssetsFailure>()('WebAssetsFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The one failure of a broken build, named where it happens so both directions of the compression share its hint. */
export const corruptAsset = (message: string) =>
  new WebAssetsFailure({ message, hint: 'Rebuild the UI with node apps/web/src/build.ts (a binary: node apps/cli/build.ts), then restart.' })

/** The route's paths, never the module's own: absolute, no `.` or `..` segment. */
const normalizePath = (path: string): string => {
  const trimmed = path.startsWith('/') ? path : `/${path}`
  return trimmed.replace(/\/\.\//gu, '/')
}

/** A stream that rejects instead of throwing: a corrupt asset is the build's failure, never a defect of the server. */
const gzip = (path: string, bytes: Uint8Array): Effect.Effect<Uint8Array, WebAssetsFailure> =>
  Effect.tryPromise({
    try: () => new Response(new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(),
    catch: cause => corruptAsset(`the built file ${path} could not be compressed: ${String(cause)}`),
  }).pipe(Effect.map(buffer => new Uint8Array(buffer)))

const asset = Effect.fn('asset hash')(function* (gz: Uint8Array) {
  const digest = yield* Digest.Digest
  const hex = yield* digest.digestHex(Digest.sha256, gz).pipe(Effect.orDie)

  return { gz, etag: `W/"${hex.slice(0, 24)}"` } satisfies WebAsset
}, Effect.provide(Digest.layerWebCrypto))

/** Either alphabet, so a producer that emits base64 or base64url still decodes. */
const decodeEmbedded = Effect.fn('embedded decode')(function* (assets: Record<string, string>): Effect.fn.Return<WebAssets, WebAssetsFailure> {
  const map = new Map<string, WebAsset>()
  for (const [path, encoded] of Object.entries(assets)) {
    const decoded = Base64.decode(encoded.replace(/-/gu, '+').replace(/_/gu, '/'))
    if (Result.isFailure(decoded)) return yield* corruptAsset(`the embedded web asset ${path} is not base64: ${decoded.failure.message}`)
    map.set(normalizePath(path), yield* asset(decoded.success))
  }

  return map
})

/** The file `node apps/web/src/build.ts` writes beside a build: the Git commit it was built from. Never served. */
const sourceStamp = '.source-commit'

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
): Effect.fn.Return<Option.Option<WebAssets>, PlatformError.PlatformError | WebAssetsFailure, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (!(yield* fs.exists(directory))) return Option.none()
  const map = new Map<string, WebAsset>()
  const previous = lastReads.get(directory)
  const read = new Map<string, { readonly digest: string; readonly asset: WebAsset }>()
  const walk = (relative: string): Effect.Effect<void, PlatformError.PlatformError | WebAssetsFailure, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const entries = yield* fs.readDirectory(path.join(directory, relative))
      yield* Effect.forEach(
        entries,
        entry =>
          Effect.gen(function* () {
            const child = relative === '' ? entry : `${relative}/${entry}`
            // The build's stamp says which source it came from (`webBuildCommit`); it is not a page file.
            if (child === sourceStamp) return
            // A name under `assets/` carries its content's hash (the route caches it forever): read once, it is never read again.
            const hashed = child.startsWith('assets/') ? previous?.get(child) : undefined
            if (hashed !== undefined) {
              read.set(child, hashed)
              map.set(`/${child}`, hashed.asset)
              return
            }
            const absolute = path.join(directory, child)
            const info = yield* fs.stat(absolute)
            if (info.type === 'Directory') return yield* walk(child)
            const bytes = yield* fs.readFile(absolute)
            const digest = yield* digestOf(bytes)
            const kept = previous?.get(child)
            const served = kept?.digest === digest ? kept.asset : yield* asset(yield* gzip(`/${child}`, bytes))
            read.set(child, { digest, asset: served })
            map.set(`/${child}`, served)
          }),
        { concurrency: 8, discard: true },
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
  if (embeddedAssets !== null) return Option.some(yield* decodeEmbedded(embeddedAssets))
  return yield* loadAssetsFrom(yield* diskDirectory)
})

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
