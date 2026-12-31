import { Pictures, ReadingFiles } from '@notrecode/leftovers/pictures'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { Digest } from 'effect/crypto'

class KeptPicturesError extends Schema.TaggedError<KeptPicturesError>()('KeptPicturesError', { message: Schema.String, hint: Schema.String }) {}

/** Where a worker's home keeps the pictures and pages of the folders it cleaned up: nothing but a person deletes from it. */
const folderName = 'kept-pictures'

interface RescueInput {
  /** The worker's home, which holds both the folder and the kept pictures. */
  readonly home: string
  /** The folder (or single file) about to be deleted. */
  readonly target: string
  /** The files the coordinator sent, named by their sha256. */
  readonly blobDirectory: string
}

/**
 * Moves the pictures, drawings and pages a run made out of a folder a clean-up is about to delete, because no clean-up
 * deletes a picture (owner, 2026-12-24) or a page (owner, 2026-12-25) nobody has looked at. A file the coordinator sent
 * is a copy of one it still has, and goes with the folder: its content is in the blob store under its own hash. It
 * returns the names it moved, and fails when the folder cannot be read to its end, so the caller keeps the folder.
 */
const rescue = Effect.fn('fleet pictures rescue')(function* (input: RescueInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  if (!(yield* fs.exists(input.target))) return []
  const info = yield* fs.stat(input.target)
  const root = info.type === 'Directory' ? input.target : path.dirname(input.target)
  const single = path.basename(input.target)
  const listed =
    info.type === 'Directory'
      ? yield* Pictures.list({ fs, path }, root, Number.POSITIVE_INFINITY)
      : { names: Pictures.isLookedAt(single) ? [single] : [], doubt: null }
  if (listed.names === null)
    return yield* new KeptPicturesError({
      message: `${input.target} ${listed.doubt}, so nobody can tell whether it holds pictures you have not looked at`,
      hint: 'Look through that folder, then delete it yourself.',
    })

  const keep = path.join(input.home, folderName, path.relative(input.home, root))
  const moved = yield* Effect.forEach(
    listed.names,
    name =>
      Effect.gen(function* () {
        const from = path.join(root, name)
        const hash = yield* digest.digestHex(Digest.sha256, yield* fs.readFile(from))
        if (yield* fs.exists(path.join(input.blobDirectory, hash))) return []
        const { dir, name: stem, ext } = path.parse(path.join(keep, name))
        const plain = path.join(dir, `${stem}${ext}`)
        yield* fs.makeDirectory(dir, { recursive: true })
        // The same snapshot can run twice and draw another picture under the same name: both stay.
        yield* fs.rename(from, (yield* fs.exists(plain)) ? path.join(dir, `${stem}-${hash.slice(0, 12)}${ext}`) : plain)

        return [name]
      }),
    { concurrency: 4 },
  )
  const kept = moved.flat()
  yield* Effect.annotateCurrentSpan({ kept: kept.length })

  return kept
})

/** What a clean-up says after it deleted a folder: the pictures and pages it kept, and where. */
const deleted = (home: string, kept: ReadonlyArray<string>) => {
  const pages = kept.filter(ReadingFiles.isPage).length
  const counts = [
    { count: kept.length - pages, one: 'picture' },
    { count: pages, one: 'page' },
  ].filter(({ count }) => count > 0)

  return counts.length === 0 ? 'Deleted.' : `Deleted; ${counts.map(TextKit.plural).join(' and ')} it made kept in ${home}/${folderName}.`
}

export class KeptPictures {
  static readonly rescue = rescue
  static readonly deleted = deleted
}
