import { Clock, Duration, Effect, FileSystem, Path, Random, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'

/** A file tree a compiled binary carries: the id of its content, and the gzipped JSON map as base64. */
interface EmbeddedFiles {
  readonly id: string
  readonly gzip: string
}

/** Why the files an embedded child carries could not be written out, with the reason the caller wraps in its own error. */
class EmbeddedFilesFailed extends Schema.TaggedError<EmbeddedFilesFailed>()('EmbeddedFilesFailed', {
  reason: Schema.String,
  hint: Schema.String,
}) {}

/** The one recovery step for a broken embedded copy: a build that writes its child files again. */
const embeddedHint = 'Update notre (`notre-update`) so the build writes its child files again.'
const embeddedFailed = (reason: string) => new EmbeddedFilesFailed({ reason, hint: embeddedHint })

const EmbeddedFileMap = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))

/** A file name the build wrote under a child directory: relative, with no step out of the directory it is written to. */
const isInside = (name: string) => name !== '' && !name.startsWith('/') && !name.split('/').some(part => part === '..' || part === '')

/** An extracted child older builds left behind, kept a day so a process of the build before an upgrade still starts its children. */
const staleAfter = Duration.days(1)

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
 * Writes the files a compiled binary carries (`{ id, gzip }`) to `<directory>/<id>/` the first time they are needed,
 * and reuses them afterwards. A `node` child cannot read the binary's embedded file system, which is why a binary
 * could not start one before M73. The tree is written beside its final name and renamed into place, so a process that
 * reads it never sees half of it, and two processes extracting at once leave one whole copy. Answers the tree's real
 * path.
 */
export const writeEmbeddedFiles = Effect.fn('embedded files write')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly directory: string
  readonly embedded: EmbeddedFiles
}): Effect.fn.Return<string, EmbeddedFilesFailed> {
  const { fs, path } = options
  const fail = (reason: string) => Effect.fail(embeddedFailed(reason))
  const root = path.join(options.directory, options.embedded.id)
  const complete = path.join(root, '.complete')
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  if (!(yield* exists(complete))) {
    const bytes = Base64.decode(options.embedded.gzip)
    if (Result.isFailure(bytes)) return yield* fail('its embedded copy is not base64')
    const text = yield* Effect.tryPromise({
      try: () => new Response(new Blob([new Uint8Array(bytes.success)]).stream().pipeThrough(new DecompressionStream('gzip'))).text(),
      catch: error => embeddedFailed(`its embedded copy does not decompress (${error instanceof Error ? error.message : String(error)})`),
    })
    const files = yield* Schema.decodeUnknownEffect(EmbeddedFileMap)(text).pipe(Effect.mapError(() => embeddedFailed('its embedded copy is not a file map')))
    const outside = Object.keys(files).find(name => !isInside(name))
    if (outside !== undefined) return yield* fail(`it names a file outside its directory (${outside})`)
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
      Effect.mapError(error => embeddedFailed(error.message)),
    )
  }
  yield* pruneStale({ fs, path, directory: options.directory, keep: options.embedded.id })

  return yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => root))
})
