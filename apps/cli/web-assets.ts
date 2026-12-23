import { Effect, FileSystem, Path, PlatformError, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { Plugin } from 'rolldown'
import { brotli, readAssetFiles } from './src/asset-files.ts'
import { type WebBuildLockFailure, withWebBuildLock } from './src/web-build-lock.ts'

/**
 * The built web UI as a `notre` artifact carries it: every file of `apps/web/dist`, compressed with brotli and base64-encoded, so a binary
 * with no checkout on disk still answers `GET /`. `apps/cli/build.ts` inlines this map into
 * `plugins/web-app/src/embedded-assets.ts`, the placeholder `assets-source.ts` reads before the disk.
 *
 * `apps/web/dist` is one shared directory every build writes: a test that builds the CLI twice, or two tests building at
 * once, would read a directory another build is emptying. One filesystem lock around "build then read" keeps a build and
 * its reader together.
 */

/** The UI could not be built or read; a rebuild is the recovery, so the hint names the command. */
class WebAssetsFailure extends Schema.TaggedError<WebAssetsFailure>()('WebAssetsFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

interface WebAssets {
  /** `{ "/index.html": "<base64 of the brotli>" }`, sorted so two builds of one dist write the same map. */
  readonly assets: Record<string, string>
  readonly files: number
  /** What the map costs once decoded: the brotli bytes before base64, for the build log and the commit's numbers. */
  readonly compressedBytes: number
}

/** A host failure while reading the build: the recovery is still a rebuild, so it keeps the same hint. */
const readFailure = (error: PlatformError.PlatformError): WebAssetsFailure =>
  new WebAssetsFailure({
    message: `cannot read the web UI's build: ${error.message}`,
    hint: 'Rebuild it with node apps/web/src/build.ts (a binary: node apps/cli/build.ts), then start the server again.',
  })

const missingBuild = (directory: string): WebAssetsFailure =>
  new WebAssetsFailure({
    message: `the web UI is not built (${directory} is missing)`,
    hint: 'Build it: node apps/web/src/build.ts — or pass --no-web to build the CLI without the UI.',
  })

/** Every regular file under the dist directory, compressed and encoded, keyed by its `/`-prefixed path. */
const readWebAssets = (options: { readonly directory: string }): Effect.Effect<WebAssets, WebAssetsFailure, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(options.directory).pipe(Effect.mapError(readFailure)))) return yield* missingBuild(options.directory)
    const files = yield* readAssetFiles({ directory: options.directory }).pipe(Effect.mapError(readFailure))
    const assets: Record<string, string> = {}
    let compressedBytes = 0
    // The platform compresses off this thread, so several files at once cost the slowest few, not the sum of all.
    const compressed = yield* Effect.forEach(files, ([key, bytes]) => Effect.map(brotli(bytes), packed => [key, packed] as const), { concurrency: 8 })
    for (const [key, packed] of compressed) {
      compressedBytes += packed.byteLength
      assets[key] = Base64.encode(packed)
    }

    return { assets, files: files.length, compressedBytes }
  })

/** Build the UI with its own script, then read it: one lock covers the build and the files it leaves behind. */
export const prepareWebAssets = (options: {
  readonly root: string
}): Effect.Effect<WebAssets, WebAssetsFailure | WebBuildLockFailure, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> =>
  withWebBuildLock({
    root: options.root,
    body: Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const script = path.join(options.root, 'apps', 'web', 'src', 'build.ts')
      yield* spawner
        .exitCode(
          ChildProcess.make(globalThis.process.execPath, [script, '--if-changed'], {
            cwd: options.root,
            stdout: 'inherit',
            stderr: 'inherit',
            stdin: 'ignore',
          }),
        )
        .pipe(
          Effect.mapError(
            () =>
              new WebAssetsFailure({
                message: 'the web UI build could not start',
                hint: `Run \`node ${script}\` to see the failure, or pass --no-web to build the CLI without the UI.`,
              }),
          ),
          Effect.filterOrFail(
            code => code === 0,
            () =>
              new WebAssetsFailure({
                message: 'the web UI build failed',
                hint: `Run \`node ${script}\` to see Vite's error, or pass --no-web to build the CLI without the UI.`,
              }),
          ),
        )
      return yield* readWebAssets({ directory: path.join(options.root, 'apps', 'web', 'dist') })
    }),
  })

/**
 * The one module the build replaces: `embedded-assets.ts` exports the placeholder `null`, and this `load` hook answers it
 * with the generated map. The rest of the graph is untouched.
 */
export const webAssetsPlugin = (assets: WebAssets): Plugin => ({
  name: 'notre-web-assets',
  load(id) {
    if (!id.replaceAll('\\', '/').endsWith('/plugins/web-app/src/embedded-assets.ts')) return null
    return `export const embeddedAssets = ${JSON.stringify(assets.assets)}\n`
  },
})
