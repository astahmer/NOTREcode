import { Effect, FileSystem, Path, Schema } from 'effect'
import { writeEmbeddedFiles } from '@notrecode/host'
import { findNearbyFile } from '../bundle-files.ts'
import { type EmbeddedChild } from './embedded-child.ts'

/** What an isolated child runs, and what it must be allowed to read to run it. */
export interface ChildFiles {
  readonly runner: string
  /**
   * The one module a built child reads the plugin API from, beside its runner. A build inlines the packages, so the child
   * has no per-package file to import; absent in a checkout, where each package's own file is what the child imports.
   */
  readonly pluginApi: string | undefined
  /** Everything the child imports, when the runner is self-contained; absent, the installation root that holds `effect`. */
  readonly roots: ReadonlyArray<string> | undefined
}

/** Why the files an embedded child carries could not be written out, read like any other load failure. */
export class ChildFilesFailed extends Schema.TaggedError<ChildFilesFailed>()('ChildFilesFailed', {
  reason: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Writes the child a compiled binary carries (`embedded-child.ts`) to `<directory>/<id>/` the first time an isolated
 * plugin starts, and reuses it afterwards.
 */
const extractEmbedded = Effect.fn('isolation child extract')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly directory: string
  readonly embedded: EmbeddedChild
}) {
  return yield* writeEmbeddedFiles({ fs: options.fs, path: options.path, directory: options.directory, embedded: options.embedded }).pipe(
    Effect.mapError(
      error =>
        new ChildFilesFailed({
          reason: `the isolated plugin runner this binary carries could not be written to ${options.directory}: ${error.reason}`,
          hint: `Check that ${options.directory} is writable, or reinstall notrecode; a plugin granted "trusted" runs in-process and needs no runner.`,
        }),
    ),
  )
})

/**
 * The isolated child's files, in the order they can exist: the runner's own source in a checkout, `dist/isolation/` beside
 * a Node bundle (both found from this module's location), then the copy a compiled binary carries, written under
 * `directory` (the installation's data directory). `undefined` when none of them is here.
 */
export const childFilesFor = Effect.fn('isolation child files')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** Where an embedded child is written out; absent, an embedded child is never used. */
  readonly directory: string | undefined
  /** Read only when nothing is beside this module: the embedded copy is the largest module of a binary. */
  readonly embedded: Effect.Effect<EmbeddedChild | null>
  /** Finds a file beside this program; a test stands in for a binary, where nothing is. Default `findNearbyFile`. */
  readonly nearby?: (relative: string) => Effect.Effect<string | undefined>
}): Effect.fn.Return<ChildFiles | undefined, ChildFilesFailed> {
  const { fs, path } = options
  const nearby = options.nearby ?? ((relative: string) => findNearbyFile(fs, path, relative))
  const source = yield* nearby('isolation/isolate-runner.ts')
  if (source !== undefined) return { runner: source, pluginApi: undefined, roots: undefined }
  const bundled = yield* nearby('isolation/isolate-runner.mjs')
  if (bundled !== undefined) {
    const api = path.join(path.dirname(bundled), 'plugin-api.mjs')
    const hasApi = yield* fs.exists(api).pipe(Effect.orElseSucceed(() => false))
    return { runner: bundled, pluginApi: hasApi ? api : undefined, roots: undefined }
  }
  if (options.directory === undefined) return undefined
  const embedded = yield* options.embedded
  if (embedded === null) return undefined
  const root = yield* extractEmbedded({ fs, path, directory: options.directory, embedded })

  return { runner: path.join(root, 'isolate-runner.mjs'), pluginApi: path.join(root, 'plugin-api.mjs'), roots: [root] }
})

/**
 * The `node` an isolated child runs on. Node's permission model is what confines the child, so it must be Node: the
 * program running the host when that is Node, and the first `node` on `PATH` when the host is a compiled Bun binary,
 * whose own executable has no `--permission`. `undefined` when the binary finds none.
 */
export const isolationNode = Effect.fn('isolation node')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** True in a Bun process (a compiled `notre`), where `execPath` is not a Node binary. */
  readonly bun: boolean
  readonly execPath: string
  readonly searchPath: string | undefined
}) {
  if (!options.bun) return options.execPath
  const separator = options.path.sep === '\\' ? ';' : ':'
  for (const directory of (options.searchPath ?? '').split(separator)) {
    if (directory === '' || !options.path.isAbsolute(directory)) continue
    const candidate = options.path.join(directory, 'node')
    const info = yield* options.fs.stat(candidate).pipe(Effect.option)
    if (info._tag === 'Some' && info.value.type === 'File' && (Number(info.value.mode) & 0o111) !== 0) return candidate
  }

  return undefined
})
