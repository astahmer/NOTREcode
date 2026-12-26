import type { Leftover } from '@notrecode/leftovers/contracts'
import { ReadingFiles } from '@notrecode/leftovers/pictures'
import { SavedFiles } from '@notrecode/leftovers/saved'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, type FileSystem, type Path, Result } from 'effect'
import { type Workspace, workspaceRepos } from './contracts.ts'
import type { Git } from './git.ts'
import { commandText, type Jj } from './jj.ts'

/** Folders a workspace regenerates on its next install or build: a stale folder holding only what they put there is still removable. */
const regenerableFolders: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'build',
  '.turbo',
  '.cache',
  'coverage',
  '.vite',
  'target',
  '.next',
  '__pycache__',
  '.venv',
])

/** What an install puts back, wherever it lies: the packages' own files, never something a person or an agent made. */
const installedFolders: ReadonlySet<string> = new Set(['node_modules', '.venv', '__pycache__'])

/**
 * Whether the walk may pass a folder by. Under an agent's `.tmp` a folder called `build` or `coverage` is a name it chose
 * for its own pictures and notes, and no build puts those back, so only installed packages are passed by there.
 */
const isRegenerable = (prefix: string, name: string) => (prefix.split('/').includes('.tmp') ? installedFolders.has(name) : regenerableFolders.has(name))

const relative = (prefix: string, name: string) => (prefix.length === 0 ? name : `${prefix}/${name}`)

/** Folders a build fills, where agents also put a page or a picture to look at: a file a person reads there is not passed by. */
const builtFolders: ReadonlySet<string> = new Set(['build', 'dist', 'coverage'])

/** One page, picture or report in a build folder: the folder's own parent, and the file's path inside the folder. */
interface InBuild {
  readonly parent: string
  readonly inside: string
  readonly file: string
}

/** `look-natural-KT3oNJ2M.webp` → `look-natural.webp`: a bundler puts eight characters of the content in the name. */
const bundled = /-[\w-]{8}(?=\.[a-z\d]+$)/iu

const baseName = (file: string) => file.slice(file.lastIndexOf('/') + 1)

/**
 * Whether the project's own build puts this file back: a tracked file has to be its source. A page's source has the same
 * path beside the build folder; a coverage page is named after the file it covers; a picture is copied under its own
 * name, or under a bundled one from anywhere in the project. Everything else may be somebody's only copy, and is kept.
 */
const buildSources = (tracked: ReadonlySet<string>) => {
  const byName = new Map<string, Array<string>>()
  for (const file of tracked) byName.set(baseName(file), [...(byName.get(baseName(file)) ?? []), file])

  return ({ parent, inside, file }: InBuild) => {
    if (ReadingFiles.isPage(file))
      return (
        ['', 'public/', 'src/', 'static/'].some(folder => tracked.has(relative(parent, `${folder}${inside}`))) ||
        byName.has(baseName(file).slice(0, -'.html'.length))
      )
    const name = baseName(file)
    const beside = (byName.get(name) ?? []).some(source => parent === '' || source.startsWith(`${parent}/`))

    return beside || (bundled.test(name) && byName.has(name.replace(bundled, '')))
  }
}

/** In a folder that lost its checkout nothing says what a build makes, so only installed packages are passed by. */
const isInstalled = (_prefix: string, name: string) => installedFolders.has(name)

/** JJ's own bookkeeping, and the colocated git pointer: neither is tracked, neither is a file a person would miss. */
const jjInternals: ReadonlySet<string> = new Set(['.jj', '.git'])

/** `jj file list` on a monorepo prints far more paths than the plugin's default bound, and a truncated list must not read as "untracked". */
export const fileListLimit = 8 * 1024 * 1024

/** The marker `makeJj` puts in front of a command's output when it printed more than the bound it compared against. */
const truncated = '… ('

/** Files a stale folder's walk lists before it gives up: past it the folder is a doubt, not a whole tree held in memory. */
const walkFileLimit = 100_000

type Walked =
  | { readonly _tag: 'Walked'; readonly paths: ReadonlyArray<string>; readonly inBuild: ReadonlyArray<InBuild> }
  | { readonly _tag: 'Unreadable'; readonly reason: string }
  | { readonly _tag: 'TooMany'; readonly limit: number }

/** The ignored files of one folder, or why the walk and the file list could not settle them. */
export type IgnoredFiles =
  | {
      readonly _tag: 'Checked'
      /** The files deleting the folder would lose. */
      readonly ignored: ReadonlyArray<string>
      /** The files left out of `ignored` because the same bytes lie elsewhere, and where; absent when there is none. */
      readonly saved?: { readonly count: number; readonly places: ReadonlyArray<string> }
      /** The files among `ignored` whose save holds other bytes: edited since, or the save was. */
      readonly differing?: ReadonlySet<string>
    }
  | { readonly _tag: 'Doubt'; readonly reason: string }

/**
 * Every file in a workspace folder, skipping the regenerable folders and stopping on a folder it cannot read or once it
 * holds `maxFiles` paths. Of a build folder it takes only what a person reads, and says so apart. A doubt is returned as one, never as "holds no file": this walk decides what deleting the
 * folder would lose.
 */
const walk = Effect.fn('workspace walk')(function* (
  deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path },
  input: { readonly root: string; readonly maxFiles: number; readonly passesBy: typeof isRegenerable },
): Effect.fn.Return<Walked> {
  const paths: Array<string> = []
  const inBuild: Array<InBuild> = []
  let stopped: Walked | undefined
  const visit = (directory: string, prefix: string, build?: { readonly parent: string; readonly folder: string }): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (stopped !== undefined) return
      const listed = yield* Effect.result(deps.fs.readDirectoryEntries(directory))
      if (Result.isFailure(listed)) {
        stopped ??= { _tag: 'Unreadable', reason: `Could not read the folder ${directory}: ${listed.failure.message}` }
        return
      }
      const entries = listed.success.filter(entry => !jjInternals.has(entry.name))
      const files = entries.filter(entry => entry.type !== 'Directory' && (build === undefined || ReadingFiles.is(entry.name)))
      if (paths.length + inBuild.length + files.length > input.maxFiles) {
        stopped ??= { _tag: 'TooMany', limit: input.maxFiles }
        return
      }
      const found = files.map(entry => relative(prefix, entry.name))
      if (build === undefined) paths.push(...found)
      else inBuild.push(...found.map(file => ({ parent: build.parent, inside: file.slice(build.folder.length + 1), file })))
      yield* Effect.forEach(
        entries.filter(entry => entry.type === 'Directory'),
        entry => {
          const folder = relative(prefix, entry.name)
          const inside = deps.path.join(directory, entry.name)
          if (build !== undefined) return installedFolders.has(entry.name) ? Effect.void : visit(inside, folder, build)
          if (!input.passesBy(prefix, entry.name)) return visit(inside, folder)
          return builtFolders.has(entry.name) ? visit(inside, folder, { parent: prefix, folder }) : Effect.void
        },
        { concurrency: 8, discard: true },
      )
    })
  yield* visit(input.root, '')

  return stopped ?? ({ _tag: 'Walked', paths, inBuild } satisfies Walked)
})

export interface FolderDeps {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** The installation home "Save files" copies into. Without it no saved copy counts, so every file keeps its folder. */
  readonly home?: string | undefined
}

/** Whose folder it is: the leftover's id names its saves, and the project's own checkout may hold the file it was copied from. */
interface Origin {
  readonly id: string
  readonly project: string
}

/**
 * Leaves out the files whose bytes a save or the project's checkout still holds, compared now and not remembered: a file
 * changed after its save blocks again.
 */
const withoutCopies = Effect.fn('ignored files without-copies')(function* (deps: FolderDeps, root: string, origin: Origin, found: IgnoredFiles) {
  if (found._tag === 'Doubt' || found.ignored.length === 0) return found
  const saves = deps.home === undefined ? [] : yield* SavedFiles.foldersOf(deps, { home: deps.home, id: origin.id })
  const copied = yield* SavedFiles.copiedOf(deps, { root, files: found.ignored, places: [...saves, origin.project] })
  const ignored = found.ignored.filter(file => !copied.files.has(file))
  // The project's own version of a file was never a save of it.
  const differing = new Set(ignored.filter(file => (copied.differing.get(file) ?? origin.project) !== origin.project))

  return {
    _tag: 'Checked',
    ignored,
    ...(copied.files.size === 0 ? {} : { saved: { count: copied.files.size, places: copied.places } }),
    ...(differing.size === 0 ? {} : { differing }),
  } satisfies IgnoredFiles
})

/** The files one repository's version control accounts for, and the words a doubt names it with. */
interface Listing {
  readonly root: string
  readonly tool: 'jj' | 'git'
  readonly files: Effect.Effect<ReadonlyArray<string>, { readonly stderr: string; readonly hint: string }>
}

/**
 * The files of a folder that none of its repositories accounts for. A repository inside another (a submodule, or the
 * members of a multi-repository workspace) lists its own files. Regenerable folders never count, except for a page, a
 * picture or a report in a build folder that no tracked file is the source of, and anything the walk or
 * a file list cannot settle is a doubt, never "no ignored file".
 */
const unaccounted = Effect.fn('ignored files in')(function* (
  deps: FolderDeps,
  input: { readonly root: string; readonly listings: ReadonlyArray<Listing>; readonly maxFiles: number; readonly passesBy?: typeof isRegenerable },
): Effect.fn.Return<IgnoredFiles> {
  const { root } = input
  const walked = yield* walk(deps, { root, maxFiles: input.maxFiles, passesBy: input.passesBy ?? isRegenerable })
  if (walked._tag === 'TooMany')
    return {
      _tag: 'Doubt',
      reason: `${root} holds more than ${walked.limit} files outside its regenerable folders, so leftovers.list stopped reading it before it could tell what deleting it would lose. Look through that folder by hand, then remove it or keep it.`,
    } satisfies IgnoredFiles
  if (walked._tag === 'Unreadable')
    return {
      _tag: 'Doubt',
      reason: `${walked.reason}, so leftovers.list cannot tell what deleting ${root} would lose. Fix that permission or move the folder, then run leftovers.list again.`,
    } satisfies IgnoredFiles
  const listed = yield* Effect.forEach(input.listings, listing => Effect.map(Effect.result(listing.files), files => ({ listing, files })), { concurrency: 2 })
  const accounted = new Set<string>()
  for (const { listing, files } of listed) {
    if (Result.isFailure(files))
      return {
        _tag: 'Doubt',
        reason: `Could not list the files \`${listing.tool}\` tracks in ${listing.root}: ${commandText(files.failure)}. Fix that \`${listing.tool}\` error, then run leftovers.list again.`,
      } satisfies IgnoredFiles
    if (files.success[0]?.startsWith(truncated))
      return {
        _tag: 'Doubt',
        reason: `The files \`${listing.tool}\` tracks in ${listing.root} print more than the ${fileListLimit} bytes leftovers.list compares, so it cannot tell which files there are ignored. Remove that workspace by hand (\`jj workspace forget\` or \`git worktree remove\`, then delete the folder), then run leftovers.list again.`,
      } satisfies IgnoredFiles
    const prefix = deps.path.relative(root, listing.root)
    for (const file of files.success) accounted.add(relative(prefix, file))
  }

  const isMade = buildSources(accounted)
  // The ones nobody can be sure of come first: a sentence that names five files then names them.
  const unsure = walked.inBuild.filter(found => !accounted.has(found.file) && !isMade(found)).map(found => found.file)

  return { _tag: 'Checked', ignored: [...unsure.sort(), ...walked.paths.filter(file => !accounted.has(file)).sort()] } satisfies IgnoredFiles
})

/** How a listing reads a `jj` folder: `recorded` asks for the last snapshot instead of taking one. */
interface Reading {
  readonly recorded?: boolean
}

/**
 * `jj file list` records every file it does not ignore into the workspace's `@` on its way in, so a file on disk that it
 * does not name is one no change carries: a recipe-copied `.env`, a local config, an agent's `.tmp` notes. A `recorded`
 * read skips that snapshot, so it also names the files written since the last one, which no commit carries yet either.
 */
const jjListing = (jj: Jj, root: string, reading: Reading = {}): Listing => ({
  root,
  tool: 'jj',
  files: jj.files('@', { cwd: root, maxOutputBytes: fileListLimit, ignoreWorkingCopy: reading.recorded === true, whenCut: 'tail' }),
})

/** What git tracks and what it would offer to add: the second kind is uncommitted work, which the unlanded count covers. */
const gitListing = (git: Git, root: string): Listing => ({
  root,
  tool: 'git',
  files: git
    .text(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, maxOutputBytes: fileListLimit, whenCut: 'tail', untrimmed: true })
    .pipe(Effect.map(output => output.split('\0').filter(file => file.length > 0))),
})

/** The files one JJ workspace folder holds that `jj` ignores, without the ones a copy still holds when `origin` says whose they are. */
const ignoredFilesIn = (
  deps: FolderDeps & { readonly jj: Jj },
  root: string,
  options: { readonly maxFiles?: number; readonly origin?: Origin; readonly wholeFolder?: boolean } = {},
): Effect.Effect<IgnoredFiles> =>
  unaccounted(deps, {
    root,
    // A folder whose repository cannot be read (a removal that stopped before this one forgot it) asks no tool: every file
    // in it counts, exactly as for a folder that has no checkout at all.
    listings: options.wholeFolder === true ? [] : [jjListing(deps.jj, root)],
    maxFiles: options.maxFiles ?? walkFileLimit,
    ...(options.wholeFolder === true ? { passesBy: isInstalled } : {}),
  }).pipe(Effect.flatMap(found => (options.origin === undefined ? Effect.succeed(found) : withoutCopies(deps, root, options.origin, found))))

/** Whether a workspace's checkout is on disk: its folder with the `.jj` or `.git` every version control call inside it needs. */
const checkoutIn = (deps: FolderDeps, workspace: Workspace) =>
  deps.fs
    .exists(workspace.vcs === 'multi' ? workspace.path : deps.path.join(workspace.path, workspace.vcs === 'jj' ? '.jj' : '.git'))
    .pipe(Effect.orElseSucceed(() => false))

/**
 * The files a thread workspace holds that none of its repositories, jj or git, tracks. A folder that lost its checkout
 * can ask no repository, so every file in it counts; a folder that is not there holds none.
 */
const ignoredFilesOf = Effect.fn('ignored files of workspace')(function* (
  deps: FolderDeps & { readonly jj: Jj; readonly git: Git },
  workspace: Workspace,
  reading: Reading = {},
): Effect.fn.Return<IgnoredFiles> {
  const root = workspace.path
  const origin = { id: `workspace:${workspace.thread}`, project: workspace.project }
  if (!(yield* checkoutIn(deps, workspace))) {
    // A folder nobody can look at may be there: the walk then says why it could not be read.
    if (!(yield* deps.fs.exists(root).pipe(Effect.orElseSucceed(() => true)))) return { _tag: 'Checked', ignored: [] }
    return yield* withoutCopies(deps, root, origin, yield* unaccounted(deps, { root, listings: [], maxFiles: walkFileLimit, passesBy: isInstalled }))
  }

  const found = yield* unaccounted(deps, {
    root,
    listings: workspaceRepos(workspace).map(repo => (repo.vcs === 'jj' ? jjListing(deps.jj, repo.path, reading) : gitListing(deps.git, repo.path))),
    maxFiles: walkFileLimit,
  })

  return yield* withoutCopies(deps, root, origin, found)
})

/** The most files a sentence names. */
const maxNamed = 5

/** Up to five of the ignored paths, the rest counted: a blocker stays readable. */
const namedFiles = (files: ReadonlyArray<string>) => {
  const shown = files.slice(0, maxNamed).join(', ')
  return files.length > maxNamed ? `${shown} and ${files.length - maxNamed} more` : shown
}

/** ` (2 pictures, 1 page, 1 report)`: what a person may still want to read among the files, when it is any. */
const readingIn = (files: ReadonlyArray<string>) => {
  const said = ReadingFiles.said(files)
  return said === null ? '' : ` (${said})`
}

/** The files by name, for a row a person scans: the folder only where two of them have the same name. */
const shortNames = (files: ReadonlyArray<string>) => {
  const counts = new Map<string, number>()
  for (const file of files) counts.set(baseName(file), (counts.get(baseName(file)) ?? 0) + 1)
  return files.map(file => (counts.get(baseName(file)) === 1 ? baseName(file) : file))
}

/** `a.png, b.png`: a row's evidence. The kinds are counted only when there are more files than names: a name says what it is. */
const briefOf = ({ ignored, differing }: Extract<IgnoredFiles, { readonly _tag: 'Checked' }>) => {
  const said = ignored.length <= maxNamed ? null : ReadingFiles.said(ignored)
  const names = namedFiles(shortNames(ignored))
  const brief = said === null ? names : `${said}; ${names}`
  if (differing === undefined) return brief
  if (ignored.length === 1) return `${brief} (no longer matches its saved copy)`

  return `${brief} (${differing.size === 1 ? '1 no longer matches its saved copy' : `${String(differing.size)} no longer match their saved copies`})`
}

/** `; 5 files no commit carries are also in <folder>`: what a row that may go says about the files it holds. */
const savedNote = (saved: Leftover['saved']) =>
  saved === undefined
    ? ''
    : `; ${saved.count === 1 ? '1 file no commit carries is' : `${String(saved.count)} files no commit carries are`} also in ${saved.places.join(' and ')}`

/** The same as a row's own field, absent when no such file is there. */
const savedFactOf = (found: IgnoredFiles): Pick<Leftover, 'saved'> => (found._tag === 'Doubt' || found.saved === undefined ? {} : { saved: found.saved })

/** Why ignored files keep a folder: the sentence a refused removal answers, and the decision the panel offers. */
const blockerOf = (files: ReadonlyArray<string>) => {
  const count = TextKit.plural({ count: files.length, one: 'ignored file' })
  const them = files.length === 1 ? 'it' : 'them'

  return {
    blocker: `Its folder holds ${count} no commit carries${readingIn(files)}, so deleting it would lose ${them}: ${namedFiles(files)}. Move or delete ${them} first, then run leftovers.list again.`,
    blockers: [{ message: `It holds ${count}${readingIn(files)} a delete would destroy: save ${them} first.`, action: 'rescue' }],
  } satisfies Pick<Leftover, 'blocker' | 'blockers'>
}

/** Why files keep a folder that lost its checkout: no version control can say which of them exist elsewhere. */
const lostBlockerOf = (files: ReadonlyArray<string>) => {
  const count = TextKit.plural({ count: files.length, one: 'file' })
  const them = files.length === 1 ? 'it' : 'them'

  return {
    blocker: `Its checkout is gone, but its folder still holds ${count}${readingIn(files)}, and nothing can tell whether ${files.length === 1 ? 'it exists' : 'they exist'} elsewhere: ${namedFiles(files)}. Save ${them}, delete the folder by hand, then run leftovers.list again.`,
    blockers: [{ message: `It holds ${count}${readingIn(files)} a delete would destroy: save ${them} first.`, action: 'rescue' }],
  } satisfies Pick<Leftover, 'blocker' | 'blockers'>
}

/** Why a direct removal of `root` is refused, or null when no ignored file would go with it. */
const lossOf = (root: string, found: IgnoredFiles): { readonly files: ReadonlyArray<string>; readonly reason: string } | null => {
  if (found._tag === 'Doubt') return { files: [], reason: found.reason }
  if (found.ignored.length === 0) return null
  const count = TextKit.plural({ count: found.ignored.length, one: 'ignored file' })

  return { files: found.ignored, reason: `${root} holds ${count} no commit carries${readingIn(found.ignored)}: ${namedFiles(found.ignored)}.` }
}

/** What deleting a folder would lose beside its commits: one reading for every scan, detail and refusal. */
export class Ignored {
  static readonly inFolder = ignoredFilesIn
  /** The same for a folder whose repository cannot be read: every file in it counts, and no tool is asked. */
  static readonly inUnreadable = (
    deps: FolderDeps & { readonly jj: Jj },
    root: string,
    options: { readonly origin?: Origin } = {},
  ): Effect.Effect<IgnoredFiles> => ignoredFilesIn(deps, root, { ...options, wholeFolder: true })
  static readonly inWorkspace = ignoredFilesOf
  static readonly checkoutIn = checkoutIn
  static readonly named = namedFiles
  static readonly brief = briefOf
  static readonly savedNote = savedNote
  static readonly savedFact = savedFactOf
  static readonly loss = lossOf
  static readonly blocker = blockerOf
  static readonly lostBlocker = lostBlockerOf
}
