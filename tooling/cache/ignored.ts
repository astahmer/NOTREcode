import { Effect, FileSystem, Option, Path } from 'effect'
import { FileStamp } from '@notrecode/host'
import { untrackedIn } from './closure.ts'
import type { Installed } from './installed.ts'
import { digest, git, type Tree } from './inputs.ts'
import type { Depth, Listing } from './listing.ts'

/**
 * The names left out where a test lists a folder ABOVE them that git tracks, at any depth, and nowhere else. A test that
 * lists one of these folders itself, or names a path in it, has that in its key.
 * - `node_modules`: the installed lockfile in every key speaks for it.
 * - `.runtime`: the scratch homes tests make in their package and remove again, in every run.
 * - `.tmp`: what tools, agents and tests put away for themselves.
 * - `.tmp-land-merge`: the lander's own work folder in the checkout it gates.
 * With them in, 675 of 3,488 recorded files, which only list the plugin folders, would lose their pass to another test's
 * scratch home (2026-12-25).
 */
const scratch = /(?:^|\/)(?:node_modules|\.runtime|\.tmp|\.tmp-land-merge)(?:\/|$)/u

/** Folders tests make a folder of their own in, and remove it again. */
const ownScratch = /(?:^|\/)(?:\.runtime|\.tmp)\/$/u

/** What git ignores in one checkout, as it was when this was asked. */
export interface Ignored {
  /** Every ignored path, a folder git tracks nothing in once and with a `/` at its end. */
  readonly entries: ReadonlyArray<string>
  /** The names directly in each scratch folder, as paths. */
  readonly scratch: ReadonlySet<string>
}

export const ignoredIn = Effect.fn('cache ignored names')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* git({ cwd, args: ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'] })
  const entries = text.split('\0').filter(entry => entry !== '')
  const names = yield* Effect.forEach(
    entries.filter(entry => ownScratch.test(entry)),
    folder =>
      Effect.map(fs.readDirectory(path.join(cwd, folder)).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])), found =>
        found.map(name => `${folder}${name}`),
      ),
    { concurrency: 8 },
  )

  return { entries, scratch: new Set(names.flat()) } satisfies Ignored
})

/**
 * Whether nothing was at a path before the run and nothing is there now, so the key's "absent" is what a test saw. The
 * time of the folder above cannot say it for a folder git tracks: other tests write into those all day, and 790 of 3,486
 * recorded files, which only ask for a `postcss.config.js` that never was, would lose their pass (2026-12-25). The names
 * read before the run say it there, and in a scratch folder, where a test's own folder has another name in each run.
 * Known limit: what another process makes and removes again within the run was in no list and is not seen.
 */
export const neverThere = Effect.fn('cache path never there')(function* (input: {
  readonly cwd: string
  readonly named: string
  readonly before: Ignored
  readonly untracked: (path: string) => boolean
}) {
  const path = yield* Path.Path
  const { stamp } = yield* FileStamp
  let missing = input.named
  if (Option.isSome(yield* stamp(path.join(input.cwd, missing)))) return false
  let above = path.dirname(missing)
  while (above !== '.' && Option.isNone(yield* stamp(path.join(input.cwd, above)))) {
    missing = above
    above = path.dirname(above)
  }
  if (input.untracked(above)) return ownScratch.test(`${above}/`) && !input.before.scratch.has(missing)

  return !input.before.entries.some(entry => entry === missing || entry.startsWith(`${missing}/`))
})

const prefixOf = (folder: string) => (folder === '.' ? '' : `${folder}/`)

/** The ignored entries below a tracked folder, without the scratch folders below it. */
const entriesBelow = (ignored: Ignored, folder: string) => {
  const prefix = prefixOf(folder)

  return ignored.entries.filter(entry => entry.startsWith(prefix) && !scratch.test(entry.slice(prefix.length)))
}

/** The ignored folders below a tracked one: what changes in them during a run changes what a walk saw. */
export const ignoredFolders = (ignored: Ignored, folder: string) =>
  entriesBelow(ignored, folder)
    .filter(entry => entry.endsWith('/'))
    .map(entry => entry.slice(0, -1))

/** What a listing of a tracked folder says of the ignored paths in it: a folder below it with a digest of the names it holds. */
export const ignoredNames = Effect.fn('cache ignored names listed')(function* (input: {
  readonly tree: Tree
  readonly ignored: Ignored
  readonly installed: Installed
  readonly folder: string
  readonly depth: Depth
}) {
  const untracked = untrackedIn(input.tree)
  const prefix = prefixOf(input.folder)
  const below = entriesBelow(input.ignored, input.folder)
  if (input.depth === 'names') return below.map(entry => `${prefix}${entry.slice(prefix.length).split('/', 1).join('')}`).filter(name => untracked(name))

  return yield* Effect.forEach(below, entry =>
    entry.endsWith('/') ? Effect.map(input.installed({ path: entry.slice(0, -1), names: true }), state => `${entry} ${state}`) : Effect.succeed(entry),
  )
})

/** A tracked listing with the ignored names in it. A folder that holds none keeps the digest every host computes. */
export const withIgnored = (input: { readonly tree: Tree; readonly listing: Listing; readonly ignored: Ignored; readonly installed: Installed }): Listing => {
  const untracked = untrackedIn(input.tree)

  return Effect.fn('cache folder listing on disk')(function* (folder, depth) {
    const tracked = yield* input.listing(folder, depth)
    // A folder git tracks nothing in is read whole from disk already.
    if (untracked(folder)) return tracked
    const found = yield* ignoredNames({ ...input, folder, depth })
    // A listing by name alone holds the names as they stand in the folder.
    const names = depth === 'below' ? found : found.map(name => name.slice(prefixOf(folder).length))
    if (names.length === 0) return tracked

    return yield* digest([tracked, ...new Set([...names].sort())])
  })
}
