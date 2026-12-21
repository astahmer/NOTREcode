import { Clock, Duration, Effect, FileSystem, Path, Random, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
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

const EmbeddedFiles = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))

/** A file name the build wrote under `dist/isolation/`: relative, with no step out of the directory it is written to. */
const isInside = (name: string) => name !== '' && !name.startsWith('/') && !name.split('/').some(part => part === '..' || part === '')

/** An extracted child older builds left behind, kept a day so a process of the build before an upgrade still starts its children. */
const staleAfter = Duration.days(1)

/**
 * Writes the child a compiled binary carries (`embedded-child.ts`) to `<directory>/<id>/` the first time an isolated
 * plugin starts, and reuses it afterwards. A `node` child cannot read the binary's embedded file system, which is why a
 * binary could not start an isolated plugin before M73. The tree is written beside its final name and renamed into place,
 * so a process that reads it never sees half of it, and two processes extracting at once leave one whole copy.
 */
const extractEmbedded = Effect.fn('isolation child extract')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly directory: string
  readonly embedded: EmbeddedChild
}) {
  const { fs, path } = options
  const failed = (reason: string) =>
    new ChildFilesFailed({
      reason: `the isolated plugin runner this binary carries could not be written to ${options.directory}: ${reason}`,
      hint: `Check that ${options.directory} is writable, or reinstall notrecode; a plugin granted "trusted" runs in-process and needs no runner.`,
    })
  const root = path.join(options.directory, options.embedded.id)
  const complete = path.join(root, '.complete')
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  if (!(yield* exists(complete))) {
    const bytes = Base64.decode(options.embedded.gzip)
    if (Result.isFailure(bytes)) return yield* failed('its embedded copy is not base64')
    const text = yield* Effect.tryPromise({
      try: () => new Response(new Blob([new Uint8Array(bytes.success)]).stream().pipeThrough(new DecompressionStream('gzip'))).text(),
      catch: error => failed(`its embedded copy does not decompress (${error instanceof Error ? error.message : String(error)})`),
    })
    const files = yield* Schema.decodeUnknownEffect(EmbeddedFiles)(text).pipe(Effect.mapError(() => failed('its embedded copy is not a file map')))
    const outside = Object.keys(files).find(name => !isInside(name))
    if (outside !== undefined) return yield* failed(`it names a file outside its directory (${outside})`)
    const staging = `${root}.${(yield* Random.nextInt).toString(36)}.partial`
    yield* Effect.gen(function* () {
      for (const [name, content] of Object.entries(files)) {
        const file = path.join(staging, name)
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFileString(file, content)
      }
      yield* fs.writeFileString(path.join(staging, '.complete'), `${options.embedded.id}\n`)
      // Another process may have renamed its own copy into place first: that copy is whole too, so this one is dropped.
      yield* fs.rename(staging, root).pipe(Effect.catch(error => Effect.flatMap(exists(complete), whole => (whole ? Effect.void : Effect.fail(error)))))
    }).pipe(
      Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
      Effect.mapError(error => failed(error.message)),
    )
  }
  yield* pruneStale({ fs, path, directory: options.directory, keep: options.embedded.id })

  return yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => root))
})

/**
 * Removes the children other builds extracted, best effort, once this build's own has been here a day: a server of the
 * previous build, running since long before the upgrade, keeps starting its children from its copy until then, however
 * old that copy is. A copy written within the day is never removed either, so a newer build (or one still extracting)
 * that runs beside this one keeps its own.
 */
const pruneStale = (options: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly directory: string; readonly keep: string }) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const since = (yield* options.fs.stat(options.path.join(options.directory, options.keep, '.complete'))).mtime
    if (since._tag === 'None' || now - since.value.getTime() <= Duration.toMillis(staleAfter)) return
    for (const entry of yield* options.fs.readDirectory(options.directory)) {
      if (entry === options.keep) continue
      const at = options.path.join(options.directory, entry)
      const written = (yield* options.fs.stat(at)).mtime
      if (written._tag === 'Some' && now - written.value.getTime() > Duration.toMillis(staleAfter))
        yield* options.fs.remove(at, { recursive: true, force: true })
    }
  }).pipe(Effect.ignore)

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
