import { Effect, FileSystem, Path, PlatformError } from 'effect'

/** Every regular file under one directory: `[key, bytes]` keyed by its `/`-prefixed path and sorted, so a build and its
 * reader see the same order and two builds of one tree write the same map. Shared by the build (`apps/cli/*-assets.ts`)
 * and its tests. */
export const readAssetFiles = Effect.fn('asset files read')(function* (options: {
  readonly directory: string
}): Effect.fn.Return<Array<readonly [string, Uint8Array]>, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files: Array<readonly [string, Uint8Array]> = []
  const walk = (relative: string): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      for (const entry of (yield* fs.readDirectory(path.join(options.directory, relative))).sort()) {
        const child = relative === '' ? entry : `${relative}/${entry}`
        const absolute = path.join(options.directory, child)
        // The entry itself, not what an alias points at: only a real directory is descended and only a real file is read,
        // so a link inside the tree never adds a key the build would serve under a name nothing asked for.
        const info = yield* fs.lstat(absolute)
        if (info.type === 'Directory') yield* walk(child)
        else if (info.type === 'File') files.push([`/${child}`, yield* fs.readFile(absolute)])
      }
    })
  yield* walk('')

  return files.toSorted(([left], [right]) => (left < right ? -1 : 1))
})

/**
 * One file as an embedded map carries it: brotli through the platform stream, then base64 in the caller. A build has the
 * time brotli's best level takes, and every first load of the page is a seventh smaller than with gzip.
 */
export const brotli = (bytes: Uint8Array) =>
  Effect.promise(() => new Response(new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream('brotli'))).arrayBuffer()).pipe(
    Effect.map(buffer => new Uint8Array(buffer)),
  )
