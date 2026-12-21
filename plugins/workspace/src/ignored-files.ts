import { Effect, type FileSystem, type Path, Result } from 'effect'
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
        entries.filter(entry => entry.type === 'Directory' && !regenerableFolders.has(entry.name)),
        entry => visit(deps.path.join(directory, entry.name), relative(prefix, entry.name)),
        { concurrency: 8, discard: true },
      )
    })
  yield* visit(input.root, '')

  return stopped ?? ({ _tag: 'Walked', paths } satisfies Walked)
})

/**
 * The files a stale workspace folder holds that `jj` ignores. `jj file list` records every file it does not ignore into
 * the workspace's `@` on its way in, so a file on disk that it does not name is one no change carries: a recipe-copied
 * `.env`, a local config. Regenerable folders never count, and anything the walk or the file list cannot settle is a
 * doubt, never "no ignored file".
 */
export const ignoredFilesIn = Effect.fn('ignored files in')(function* (
  deps: { readonly jj: Jj; readonly fs: FileSystem.FileSystem; readonly path: Path.Path },
  root: string,
  options: { readonly maxFiles: number } = { maxFiles: walkFileLimit },
): Effect.fn.Return<IgnoredFiles> {
  const walked = yield* walk(deps, { root, maxFiles: options.maxFiles })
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
  const tracked = yield* Effect.result(deps.jj.files('@', { cwd: root, maxOutputBytes: fileListLimit }))

  if (Result.isFailure(tracked))
    return {
      _tag: 'Doubt',
      reason: `Could not list the files \`jj\` tracks in ${root}: ${commandText(tracked.failure)}. Fix that \`jj\` error, then run leftovers.list again.`,
    } satisfies IgnoredFiles
  if (tracked.success[0]?.startsWith(truncated))
    return {
      _tag: 'Doubt',
      reason: `The files \`jj\` tracks in ${root} print more than the ${fileListLimit} bytes leftovers.list compares, so it cannot tell which files there are ignored. Remove that workspace by hand (\`jj workspace forget\` then delete the folder), then run leftovers.list again.`,
    } satisfies IgnoredFiles
  const trackedFiles = new Set(tracked.success)
  return { _tag: 'Checked', ignored: walked.paths.filter(file => !trackedFiles.has(file)).sort() } satisfies IgnoredFiles
})
