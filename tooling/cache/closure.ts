import { Effect, FileSystem, Path, Predicate, Schema } from 'effect'
import { type Links, TrackedLinks } from '@notrecode/project-checks/tracked-links'
import { type Installed, isInstalledPath } from './installed.ts'
import { digest, type Tree } from './inputs.ts'
import type { Listing } from './listing.ts'

/**
 * What one test file's pass depends on, as content-addressed parts. A landing changes a few files; every other test
 * file's closure keeps the same ids, so its pass still describes these bytes and it does not run again.
 *
 * The closure is what the checkout already records, never a hash of the whole tree: the modules Vitest's record says the
 * file loaded, the files main-check traced it reading, the names in every folder it listed (every path below one it
 * walked), and whether each path it probed exists. The listing and the probes are what make a fixture the test reads
 * through the FileSystem an input of its pass without an import edge.
 *
 * Which file an import reaches is an input too, and no loaded file shows it: a package whose `exports` point elsewhere
 * while the old target stays changed nothing the test loaded (`manifestsOf`, `resolutionParts`).
 */

const knownFolders = new WeakMap<Tree, ReadonlySet<string>>()

/** Every folder with a tracked file under it, the root included: a probe of one of them answers "present". */
const foldersOf = (tree: Tree) => {
  const known = knownFolders.get(tree)
  if (known !== undefined) return known
  const folders = new Set<string>(['.'])
  for (const file of tree.keys())
    for (let at = file.lastIndexOf('/'); at > 0 && !folders.has(file.slice(0, at)); at = file.lastIndexOf('/', at - 1)) folders.add(file.slice(0, at))
  knownFolders.set(tree, folders)
  return folders
}

/** Whether a path is one git has no file at or under: only the disk says what a test found there. */
export const untrackedIn = (tree: Tree) => {
  const folders = foldersOf(tree)

  return (path: string) => path !== '.' && !tree.has(path) && !folders.has(path)
}

/** The tree's symlinks, read once per run. */
export const linksOf = (input: { readonly cwd: string; readonly tree: Tree }) =>
  TrackedLinks.read({ cwd: input.cwd, tracked: [...input.tree].filter(([, id]) => id.startsWith('120000 ')).map(([link]) => link) })

/**
 * The manifests that decide how the given files are reached and what they reach: for each, every `package.json` place from
 * its folder up to the nearest one that exists. The empty places count, because a manifest added there takes over.
 */
const manifestsOf = (tree: Tree, paths: Iterable<string>) => {
  const places = new Set<string>()
  const climbed = new Set<string>()
  for (const file of paths) {
    if (isInstalledPath(file)) continue
    let folder = file
    while (folder !== '') {
      folder = folder.slice(0, Math.max(0, folder.lastIndexOf('/')))
      if (climbed.has(folder)) break
      climbed.add(folder)
      const place = folder === '' ? 'package.json' : `${folder}/package.json`
      places.add(place)
      if (tree.has(place)) break
    }
  }

  return places
}

const decodeObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

/** A tsconfig without the fields that only name what `tsc` checks: an edited `include` says nothing about a test. */
const compilerPart = (text: string) => {
  const config = decodeObject(text)
  if (config._tag === 'None') return text
  const { include: _include, exclude: _exclude, files: _files, references: _references, ...rest } = config.value

  return JSON.stringify(rest)
}

/**
 * What decides an import for every test of the checkout: the compiler options (`paths`, `baseUrl`, …) and how pnpm lays
 * packages out. The installed lockfile and `vitest.config.ts` with its modules are in the key already.
 */
export const resolutionParts = Effect.fn('cache resolution parts')(function* (input: { readonly cwd: string; readonly tree: Tree }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const configs = [...input.tree.keys()].filter(file => /(?:^|\/)tsconfig[^/]*\.json$/u.test(file)).sort()
  const compiled = yield* Effect.forEach(configs, file =>
    Effect.map(fs.readFileString(path.join(input.cwd, file)), text => `compiler ${file} ${compilerPart(text)}`),
  )

  return [...compiled, ...['pnpm-workspace.yaml', '.npmrc'].map(file => `layout ${file} ${input.tree.get(file) ?? 'missing'}`)]
})

/** The fields of a `package.json` that no import, install or tool the tests use looks at. One nobody listed here counts. */
const saysNothing = new Set(['author', 'bugs', 'description', 'homepage', 'keywords', 'license', 'repository'])
/** The scripts pnpm runs while it installs: they may change what a test loads. */
const runsOnInstall = /install$|prepare$/iu

/** A `package.json` without what cannot change a test that never read it: its description, and the scripts people run. */
const loadingPart = (text: string) => {
  const manifest = decodeObject(text)
  if (manifest._tag === 'None') return text
  const { scripts, ...rest } = manifest.value
  const kept = Object.entries(rest).filter(([field]) => !saysNothing.has(field))
  const installing = Predicate.isObject(scripts) ? Object.entries(scripts).filter(([name]) => runsOnInstall.test(name)) : []

  // Entries, not an object: the order of `exports` conditions decides which one is taken, and stays as written.
  return JSON.stringify([kept, installing])
}

/** What each tracked `package.json` says about loading, as one digest, read once per tree. */
export type Manifests = ReadonlyMap<string, string>

export const manifestsIn = Effect.fn('cache manifests')(function* (input: { readonly cwd: string; readonly tree: Tree }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // A link's id says where it points, not what is there: it keeps that id.
  const files = [...input.tree].filter(([file, id]) => /(?:^|\/)package\.json$/u.test(file) && id.startsWith('100')).map(([file]) => file)
  const found = yield* Effect.forEach(
    files,
    file => Effect.flatMap(fs.readFileString(path.join(input.cwd, file)), text => Effect.map(digest([loadingPart(text)]), part => [file, part] as const)),
    { concurrency: 32 },
  )

  return new Map(found) satisfies Manifests
})

/** The ids of one test file's closure: `<path> <mode> <blob>` for every file, plus a listing or a probe answer per path. */
export const closureParts = Effect.fn('cache closure parts')(function* (input: {
  readonly file: string
  readonly tree: Tree
  /** The repository files the file's last recorded run loaded; `undefined` for a file no record knows. */
  readonly modules: ReadonlyArray<string> | undefined
  readonly trace:
    | {
        readonly read: ReadonlyArray<string>
        /** Folders whose own names it saw. */
        readonly listed: ReadonlyArray<string>
        /** Folders it saw every path below. */
        readonly walked: ReadonlyArray<string>
        readonly probed: ReadonlyArray<string>
      }
    | undefined
  readonly links: Links
  /** A folder's tracked listing, as one digest: a name added to or removed from it moves the key of every file that listed it. */
  readonly listing: Listing
  readonly installed: Installed
  /** What a manifest nobody read says about loading (`manifestsIn`); one the test read is in its closure whole. */
  readonly manifests: Manifests
}) {
  if (input.modules === undefined) return undefined
  const read = TrackedLinks.behind(input.links, [...input.modules, ...(input.trace?.read ?? [])])
  const listed = TrackedLinks.behind(input.links, input.trace?.listed ?? [])
  const walked = TrackedLinks.behind(input.links, input.trace?.walked ?? [])
  const probed = TrackedLinks.behind(input.links, input.trace?.probed ?? [])
  if (read === undefined || listed === undefined || walked === undefined || probed === undefined) return undefined
  const paths = new Set([...read.paths, ...read.followed, ...listed.followed, ...walked.followed, ...probed.followed])
  const parts = [...paths].sort().map(path => `${path} ${input.tree.get(path) ?? 'missing'}`)
  for (const place of [...manifestsOf(input.tree, paths)].sort())
    parts.push(`manifest ${place} ${input.manifests.get(place) ?? input.tree.get(place) ?? 'missing'}`)
  for (const folder of [...new Set(walked.paths)].sort()) parts.push(`listed ${folder} ${yield* input.listing(folder, 'below')}`)
  for (const folder of [...new Set(listed.paths)].sort()) parts.push(`names ${folder} ${yield* input.listing(folder, 'names')}`)

  // The tracked tree calls all of these missing: what is really there is read from disk. A path nothing is at needs no part.
  const untracked = untrackedIn(input.tree)
  for (const path of [...new Set([...read.paths, ...probed.paths])].filter(untracked).sort()) {
    const state = yield* input.installed({ path, names: false })
    if (state !== 'absent' || isInstalledPath(path)) parts.push(`installed ${path} ${state}`)
  }
  for (const path of [...new Set([...listed.paths, ...walked.paths])].filter(untracked).sort()) {
    const state = yield* input.installed({ path, names: true })
    if (state !== 'absent' || isInstalledPath(path)) parts.push(`installed names ${path} ${state}`)
  }

  const folders = foldersOf(input.tree)
  for (const path of [...new Set(probed.paths)].sort()) parts.push(`probe ${path} ${input.tree.has(path) || folders.has(path) ? 'present' : 'absent'}`)
  return parts
})
