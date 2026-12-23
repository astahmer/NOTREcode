import { Array, Effect, FileSystem, Path } from 'effect'
import type { SourceFile } from './imports.ts'

/** Installed code and build output are not the tree. */
const skipped: ReadonlySet<string> = new Set(['node_modules', 'dist', 'dist.next', 'dist.prev', 'dist.live', 'coverage', 'test-results', 'playwright-report'])

interface Walk {
  readonly root: string
  /** Repository-relative; the empty string is the repository itself. */
  readonly directory: string
  readonly keep: (path: string) => boolean
  /** Which dot directories to enter, by repository-relative path. None without it: most hold run-time state. */
  readonly hidden?: (directory: string) => boolean
  /** Told of a directory that is there but cannot be listed; without it, such a directory counts as empty. */
  readonly unlisted?: (directory: string) => void
}

/** Every file under one repository-relative directory, named repository-relative, that `keep` accepts. A missing directory is empty. */
const filesUnder = Effect.fn('tree files')(function* (options: Walk) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const found: globalThis.Array<string> = []
  let level: ReadonlyArray<string> = [options.directory]
  while (Array.isReadonlyArrayNonEmpty(level)) {
    const listed = yield* Effect.forEach(
      level,
      directory =>
        Effect.map(
          fs.readDirectoryEntries(path.join(options.root, directory)).pipe(
            Effect.catch(error =>
              Effect.sync((): ReadonlyArray<FileSystem.DirectoryEntry> => {
                if (error.reason._tag !== 'NotFound') options.unlisted?.(directory)
                return []
              }),
            ),
          ),
          entries => entries.map(entry => ({ name: directory === '' ? entry.name : `${directory}/${entry.name}`, entry })),
        ),
      { concurrency: 16 },
    )
    const next: globalThis.Array<string> = []
    for (const { name, entry } of listed.flat()) {
      if (entry.type === 'Directory' && !skipped.has(entry.name) && (!entry.name.startsWith('.') || options.hidden?.(name) === true)) next.push(name)
      if (entry.type === 'File' && options.keep(name)) found.push(name)
    }
    level = next
  }

  return found.toSorted()
})

/** The directories directly under a repository-relative one (`plugins` → `plugins/runs`, …), sorted. */
const directoriesUnder = Effect.fn('tree directories')(function* (options: { readonly root: string; readonly directory: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const entries = yield* fs.readDirectoryEntries(path.join(options.root, options.directory)).pipe(Effect.orElseSucceed(() => []))

  return entries
    .filter(entry => entry.type === 'Directory' && !entry.name.startsWith('.') && !skipped.has(entry.name))
    .map(entry => `${options.directory}/${entry.name}`)
    .toSorted()
})

/** The files read, each with its repository-relative path; an unreadable one reads empty. */
const read = Effect.fn('tree read')(function* (options: { readonly root: string; readonly paths: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return yield* Effect.forEach(
    options.paths,
    file =>
      Effect.map(fs.readFileString(path.join(options.root, file)).pipe(Effect.orElseSucceed(() => '')), text => ({ path: file, text }) satisfies SourceFile),
    { concurrency: 16 },
  )
})

/** Walking and reading the repository, the way every composition guard sees it. */
export class Tree {
  static readonly files = filesUnder
  static readonly directories = directoriesUnder
  static readonly read = read
}
