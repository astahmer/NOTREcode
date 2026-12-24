import type { Leftover } from '@notrecode/leftovers/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, type FileSystem, type Path, Result } from 'effect'
import { type Workspace, workspaceRepos } from './contracts.ts'
import type { Git } from './git.ts'
import { commandText, type Jj } from './jj.ts'

/** Folders a workspace regenerates on its next install or build: a stale folder holding only these is still removable. */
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

/** JJ's own bookkeeping, and the colocated git pointer: neither is tracked, neither is a file a person would miss. */
const jjInternals: ReadonlySet<string> = new Set(['.jj', '.git'])

/** `jj file list` on a monorepo prints far more paths than the plugin's default bound, and a truncated list must not read as "untracked". */
export const fileListLimit = 8 * 1024 * 1024

/** The marker `makeJj` puts in front of a command's output when it printed more than the bound it compared against. */
const truncated = '… ('

/** Files a stale folder's walk lists before it gives up: past it the folder is a doubt, not a whole tree held in memory. */
const walkFileLimit = 100_000

type Walked =
  | { readonly _tag: 'Walked'; readonly paths: ReadonlyArray<string> }
  | { readonly _tag: 'Unreadable'; readonly reason: string }
  | { readonly _tag: 'TooMany'; readonly limit: number }

/** The ignored files of one folder, or why the walk and the file list could not settle them. */
export type IgnoredFiles = { readonly _tag: 'Checked'; readonly ignored: ReadonlyArray<string> } | { readonly _tag: 'Doubt'; readonly reason: string }

const relative = (prefix: string, name: string) => (prefix.length === 0 ? name : `${prefix}/${name}`)

/**
 * Every file in a workspace folder, skipping the regenerable folders and stopping on a folder it cannot read or once it
 * holds `maxFiles` paths. A doubt is returned as one, never as "holds no file": this walk decides what deleting the
 * folder would lose.
 */
const walk = Effect.fn('workspace walk')(function* (
  deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path },
  input: { readonly root: string; readonly maxFiles: number },
): Effect.fn.Return<Walked> {
  const paths: Array<string> = []
  let stopped: Walked | undefined
  const visit = (directory: string, prefix: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (stopped !== undefined) return
      const listed = yield* Effect.result(deps.fs.readDirectoryEntries(directory))
      if (Result.isFailure(listed)) {
        stopped ??= { _tag: 'Unreadable', reason: `Could not read the folder ${directory}: ${listed.failure.message}` }
        return
      }
      const entries = listed.success.filter(entry => !jjInternals.has(entry.name))
      const files = entries.filter(entry => entry.type !== 'Directory')
      if (paths.length + files.length > input.maxFiles) {
        stopped ??= { _tag: 'TooMany', limit: input.maxFiles }
        return
      }
      paths.push(...files.map(entry => relative(prefix, entry.name)))
      yield* Effect.forEach(
        entries.filter(entry => entry.type === 'Directory' && !isRegenerable(prefix, entry.name)),
        entry => visit(deps.path.join(directory, entry.name), relative(prefix, entry.name)),
        { concurrency: 8, discard: true },
      )
    })
  yield* visit(input.root, '')

  return stopped ?? ({ _tag: 'Walked', paths } satisfies Walked)
})

type FolderDeps = { readonly fs: FileSystem.FileSystem; readonly path: Path.Path }

/** The files one repository's version control accounts for, and the words a doubt names it with. */
interface Listing {
  readonly root: string
  readonly tool: 'jj' | 'git'
  readonly files: Effect.Effect<ReadonlyArray<string>, { readonly stderr: string; readonly hint: string }>
}

/**
 * The files of a folder that none of its repositories accounts for. A repository inside another (a submodule, or the
 * members of a multi-repository workspace) lists its own files. Regenerable folders never count, and anything the walk or
 * a file list cannot settle is a doubt, never "no ignored file".
 */
const unaccounted = Effect.fn('ignored files in')(function* (
  deps: FolderDeps,
  input: { readonly root: string; readonly listings: ReadonlyArray<Listing>; readonly maxFiles: number },
): Effect.fn.Return<IgnoredFiles> {
  const { root } = input
  const walked = yield* walk(deps, { root, maxFiles: input.maxFiles })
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

  return { _tag: 'Checked', ignored: walked.paths.filter(file => !accounted.has(file)).sort() } satisfies IgnoredFiles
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
  files: jj.files('@', { cwd: root, maxOutputBytes: fileListLimit, ignoreWorkingCopy: reading.recorded === true }),
})

/** What git tracks and what it would offer to add: the second kind is uncommitted work, which the unlanded count covers. */
const gitListing = (git: Git, root: string): Listing => ({
  root,
  tool: 'git',
  files: git
    .text(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, maxOutputBytes: fileListLimit, untrimmed: true })
    .pipe(Effect.map(output => output.split('\0').filter(file => file.length > 0))),
})

/** The files one JJ workspace folder holds that `jj` ignores. */
const ignoredFilesIn = (deps: FolderDeps & { readonly jj: Jj }, root: string, options: { readonly maxFiles: number } = { maxFiles: walkFileLimit }) =>
  unaccounted(deps, { root, listings: [jjListing(deps.jj, root)], maxFiles: options.maxFiles })

/** The files a thread workspace holds that none of its repositories, jj or git, tracks. */
const ignoredFilesOf = (deps: FolderDeps & { readonly jj: Jj; readonly git: Git }, workspace: Workspace, reading: Reading = {}) =>
  unaccounted(deps, {
    root: workspace.path,
    listings: workspaceRepos(workspace).map(repo => (repo.vcs === 'jj' ? jjListing(deps.jj, repo.path, reading) : gitListing(deps.git, repo.path))),
    maxFiles: walkFileLimit,
  })

/** Up to five of the ignored paths, the rest counted: a blocker stays readable. */
const namedFiles = (files: ReadonlyArray<string>) => {
  const shown = files.slice(0, 5).join(', ')
  return files.length > 5 ? `${shown} and ${files.length - 5} more` : shown
}

/** Why ignored files keep a folder: the sentence a refused removal answers, and the decision the panel offers. */
const blockerOf = (files: ReadonlyArray<string>) => {
  const count = TextKit.plural({ count: files.length, one: 'ignored file' })
  const them = files.length === 1 ? 'it' : 'them'

  return {
    blocker: `Its folder holds ${count} no commit carries, so deleting it would lose ${them}: ${namedFiles(files)}. Move or delete ${them} first, then run leftovers.list again.`,
    blockers: [{ message: `It holds ${count} a delete would destroy: save ${them} first.`, action: 'rescue' }],
  } satisfies Pick<Leftover, 'blocker' | 'blockers'>
}

/** Why a direct removal of `root` is refused, or null when no ignored file would go with it. */
const lossOf = (root: string, found: IgnoredFiles): { readonly files: ReadonlyArray<string>; readonly reason: string } | null => {
  if (found._tag === 'Doubt') return { files: [], reason: found.reason }
  if (found.ignored.length === 0) return null
  const count = TextKit.plural({ count: found.ignored.length, one: 'ignored file' })

  return { files: found.ignored, reason: `${root} holds ${count} no commit carries: ${namedFiles(found.ignored)}.` }
}

/** What deleting a folder would lose beside its commits: one reading for every scan, detail and refusal. */
export class Ignored {
  static readonly inFolder = ignoredFilesIn
  static readonly inWorkspace = ignoredFilesOf
  static readonly named = namedFiles
  static readonly loss = lossOf
  static readonly blocker = blockerOf
}
