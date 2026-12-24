import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, type FileSystem, Option, type Path } from 'effect'

/**
 * No clean-up deletes a picture: nothing records whether a person has looked at one yet, so every picture counts as not
 * reviewed (owner, 2026-12-24). Only a person or a call that names that one picture deletes it. A screen recording is
 * the same kind of evidence and is kept the same way.
 */

const extensions: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'heic', 'tiff', 'bmp', 'mp4', 'webm', 'mov'])

/** Folders an install or the version control writes: a picture in one is somebody's package, not work waiting for a look. */
const skipped: ReadonlySet<string> = new Set(['node_modules', '.git', '.jj'])

/** The most entries one folder is walked for: past it the folder is a doubt, and a doubt keeps it. */
const maxEntries = 20_000

const isPictureFile = (name: string) => extensions.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase())

/** Whether a stored file of this media type is a picture or a recording. */
const isPicture = (mediaType: string) => mediaType.startsWith('image/') || mediaType.startsWith('video/')

/** What a folder holds as far as pictures go: how many, or null when it could not be read to its end. */
interface Found {
  readonly count: number | null
  readonly blocker: string | null
}

const doubt = (root: string, why: string): Found => ({
  count: null,
  blocker: `${root} ${why}, so nobody can tell whether it holds pictures you have not looked at. Look through that folder, then delete it yourself.`,
})

/** The pictures under `root`, links not followed: a link is deleted as itself, never the file it names. */
const inFolder = Effect.fn('leftovers pictures in folder')(function* (
  deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path },
  root: string,
): Effect.fn.Return<Found> {
  const waiting = [root]
  const names: Array<string> = []
  let seen = 0
  for (let directory = waiting.pop(); directory !== undefined; directory = waiting.pop()) {
    const entries = yield* deps.fs.readDirectoryEntries(directory).pipe(Effect.option)
    if (Option.isNone(entries)) {
      // A folder that is already gone holds nothing; one that is there and cannot be read is a doubt.
      if (!(yield* deps.fs.exists(directory).pipe(Effect.orElseSucceed(() => true)))) continue
      return doubt(root, `has a folder that cannot be read (${directory})`)
    }
    seen += entries.value.length
    if (seen > maxEntries) return doubt(root, `holds more than ${maxEntries} files`)
    for (const entry of entries.value) {
      const full = deps.path.join(directory, entry.name)
      if (entry.type === 'Directory' && !skipped.has(entry.name)) waiting.push(full)
      // Some file systems do not say what an entry is: its name alone then keeps it.
      if (entry.type !== 'Directory' && entry.type !== 'SymbolicLink' && isPictureFile(entry.name)) names.push(deps.path.relative(root, full))
      if (entry.type === 'Unknown' && !isPictureFile(entry.name)) return doubt(root, `has an entry of an unknown kind (${full})`)
    }
  }
  const [first] = names.toSorted()
  if (first === undefined) return { count: 0, blocker: null }
  const more = names.length === 1 ? '' : ` and ${names.length - 1} more`

  return {
    count: names.length,
    blocker: `${root} holds ${TextKit.plural({ count: names.length, one: 'picture' })} (${first}${more}). No clean-up deletes pictures: look at them, then delete that folder yourself.`,
  }
})

export class Pictures {
  static readonly is = isPicture
  static readonly inFolder = inFolder
}
