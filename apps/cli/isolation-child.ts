import { Effect, FileSystem, Path, type PlatformError } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { Base64 } from 'effect/encoding'
import type { Plugin } from 'rolldown'

/**
 * The isolated plugin child a compiled binary carries (M73). A `node` child cannot read a binary's embedded file system,
 * and a home has no `node_modules` to resolve the runner's imports from, so the binary carries a self-contained build of
 * the runner and the plugin API and writes it under the installation's data directory the first time an isolated plugin
 * starts (`packages/plugin-host/src/isolation/child-files.ts`). The Node bundle keeps `dist/isolation/` beside itself.
 */
export interface EmbeddedChildBuild {
  /** The first 16 hex of the content's SHA-256: one tree extracts to one directory, a changed one to another. */
  readonly id: string
  /** `{ "isolate-runner.mjs": …, "chunks/x.mjs": … }` as gzipped JSON in base64. */
  readonly gzip: string
  readonly files: number
  /** The gzipped size, for the build log. */
  readonly bytes: number
}

/** Every regular file under `directory`, keyed by its `/`-separated path, sorted so one tree always gives one map. */
const readTree = (fs: FileSystem.FileSystem, path: Path.Path, directory: string) =>
  Effect.gen(function* () {
    const files: Array<readonly [string, string]> = []
    const walk = (relative: string): Effect.Effect<void, PlatformError.PlatformError> =>
      Effect.gen(function* () {
        for (const entry of (yield* fs.readDirectory(path.join(directory, relative))).sort()) {
          const child = relative === '' ? entry : `${relative}/${entry}`
          const info = yield* fs.stat(path.join(directory, child))
          if (info.type === 'Directory') yield* walk(child)
          else files.push([child.replaceAll('\\', '/'), yield* fs.readFileString(path.join(directory, child))])
        }
      })
    yield* walk('')

    return Object.fromEntries(files)
  })

/**
 * The build-time helpers that pack the child and its placeholder replacements. `pack` reads a self-contained child build
 * into the map the binary carries; `isolationChildPlugin` and `embeddedRunnerPlugin` answer the placeholder modules.
 */
export class IsolationChild {
  /** Reads the self-contained child build at `directory` into the map the binary carries. */
  static pack(directory: string) {
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tree = yield* readTree(fs, path, directory)
      const json = JSON.stringify(tree)
      const digest = yield* Digest.Digest
      const id = (yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(json))).slice(0, 16)
      const gzipped = new Uint8Array(
        yield* Effect.promise(() => new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()),
      )
      const build: EmbeddedChildBuild = { id, gzip: Base64.encode(gzipped), files: Object.keys(tree).length, bytes: gzipped.byteLength }

      return build
    }).pipe(Effect.provide(Digest.layerWebCrypto))
  }

  /**
   * The one module the build replaces: `embedded-child.ts` exports the placeholder `null`, and this `load` hook answers it
   * with the packed child. The runtime imports that module lazily, so a boot that isolates nothing never parses it.
   */
  static plugin(child: EmbeddedChildBuild): Plugin {
    return {
      name: 'notre-isolation-child',
      load(id) {
        if (!id.replaceAll('\\', '/').endsWith('/packages/plugin-host/src/isolation/embedded-child.ts')) return null
        return `export const embeddedChild = ${JSON.stringify({ id: child.id, gzip: child.gzip })}\n`
      },
    }
  }

  /**
   * The same for the codemode sandbox child: `plugins/codemode/src/embedded-runner.ts` exports the placeholder `null`, and
   * this `load` hook answers it with the packed runner. The plugin imports that module lazily, so a boot that runs no
   * program never parses it.
   */
  static runnerPlugin(child: EmbeddedChildBuild): Plugin {
    return {
      name: 'notre-codemode-runner',
      load(id) {
        if (!id.replaceAll('\\', '/').endsWith('/plugins/codemode/src/embedded-runner.ts')) return null
        return `export const embeddedRunner = ${JSON.stringify({ id: child.id, gzip: child.gzip })}\n`
      },
    }
  }
}
