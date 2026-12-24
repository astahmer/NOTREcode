import * as NodeServices from '@effect/platform-node/NodeServices'
import { beforeAll } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'

/** Where git writes a folder's own path: a remote's URL (a bare repository's too) and the two pointers between a repository and its worktrees. */
const pointers = /(?:^|\/)(?:\.git|config|worktrees\/[^/]+\/gitdir)$/u

/**
 * Keeps git from starting `git maintenance` after a commit or a push into this repository: it runs detached, so it holds
 * a lock file while the folder is read and outlives the test. `config` is the repository's config file.
 */
export const withoutMaintenance = Effect.fn('repository without maintenance')(function* (config: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(config, '[maintenance]\n\tauto = false\n[receive]\n\tautogc = false\n', { flag: 'a' })
})

/**
 * A folder of real repositories made once per test file, by git and jj, and written out for each case: making one costs a
 * process per step, a copy none. A test file calls this once, at its top: the folder is made before its first case, within
 * a limit of its own, so no case pays for it. A helper that many files import passes `onFirstUse`, and the first case that
 * asks waits for it: some of those files never ask.
 * `make` calls `withoutMaintenance` on each repository git writes to, so nothing still changes the folder when it is read.
 * What git recorded as an absolute path into the folder names the copy in a copy, so no case reads or writes the original.
 *
 * The files are kept in memory: `FileSystem.copy` of a jj project with four workspaces (250 files) took 250 ms where
 * writing them takes 45 ms (Linux, 2026-12-23), more than most cases need for their own work.
 */
export const readyFolder = <E>(
  make: (root: string) => Effect.Effect<unknown, E, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>,
  options: { readonly onFirstUse?: boolean } = {},
) => {
  const build = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // The real path, as git writes it: on macOS the temporary folder is behind a symbolic link.
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ready-folder-' }))
    yield* make(root)
    const entries = yield* Effect.forEach(
      yield* fs.readDirectory(root, { recursive: true }),
      name => Effect.map(fs.stat(path.join(root, name)), info => ({ name, info })),
      { concurrency: 16 },
    )
    const files = yield* Effect.forEach(
      entries.filter(({ info }) => info.type === 'File'),
      ({ name, info }) => Effect.map(fs.readFile(path.join(root, name)), bytes => ({ name, bytes, mode: info.mode & 0o777 })),
      { concurrency: 16 },
    )

    return {
      root,
      // Sorted, so a parent comes before what it holds.
      directories: entries
        .filter(({ info }) => info.type === 'Directory')
        .map(({ name }) => name)
        .toSorted(),
      files,
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  // A run of its own, not a step of the first case that asks: that case may be on a virtual clock, which would jump over
  // the time limits of the processes started here, and a case that ends early must not end the build for the others.
  let building: ReturnType<typeof start> | undefined
  const start = () => Effect.runPromise(build)
  const ready = () => (building ??= start())
  const made = Effect.promise(ready)
  // A dozen process starts, 0.3 s each on a loaded laptop.
  if (options.onFirstUse !== true) beforeAll(async () => void (await ready()), 60_000)

  /** Writes the folder's entries into `directory`, a case's own folder. */
  return Effect.fn('ready folder copy')(function* (directory: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { root, directories, files } = yield* made
    const target = yield* fs.realPath(directory)
    yield* Effect.forEach(directories, name => fs.makeDirectory(path.join(target, name), { recursive: true }), { discard: true })
    yield* Effect.forEach(
      files,
      ({ name, bytes, mode }) =>
        pointers.test(name)
          ? fs.writeFileString(path.join(target, name), new TextDecoder().decode(bytes).replaceAll(root, target), { mode })
          : fs.writeFile(path.join(target, name), bytes, { mode }),
      { concurrency: 'unbounded', discard: true },
    )
  })
}
