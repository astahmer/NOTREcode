import { Effect, type FileSystem, Option } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { type RemovedFolder, WorkspaceFolderChanged, WorkspaceIoFailure } from './contracts.ts'

/** Deleting a workspace's folder, and the folder it is: which one a removal set out to delete, and whether it is still there. */
export class FolderRemoval {
  /**
   * Deletes a folder in a process of its own. Node deletes a folder through its four file threads, one job per entry: a
   * workspace has about 150,000, and until the last one is gone every other file read of the server waits in line behind
   * them. `rm` takes as long and holds none. Where there is no `rm`, or it could not delete everything, the file system
   * service does the rest and says what is wrong. A caller that goes away does not leave half a folder behind.
   */
  static readonly remove = (
    deps: { readonly fs: FileSystem.FileSystem; readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] },
    folder: string,
  ) =>
    deps.spawner.exitCode(ChildProcess.make('rm', ['-rf', '--', folder], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })).pipe(
      Effect.map(code => Number(code) === 0),
      Effect.orElseSucceed(() => false),
      Effect.flatMap(deleted => (deleted ? Effect.void : deps.fs.remove(folder, { recursive: true, force: true }))),
      Effect.uninterruptible,
      Effect.withSpan('folder delete', { attributes: { folder } }),
    )

  /**
   * The folder at `folder` as the file system describes it now: its device, inode and birth time. `null` when nothing is
   * there — a removal that finds no folder has no file to delete, and one whose folder cannot be read is an I/O failure
   * rather than a removal that silently drops the record of a folder still on disk.
   */
  static readonly at = Effect.fn('folder read')(function* (fs: FileSystem.FileSystem, folder: string) {
    if (!(yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => true)))) return null
    const info = yield* fs.stat(folder).pipe(
      Effect.catchTag('PlatformError', error =>
        error.reason._tag === 'NotFound'
          ? Effect.succeed(null)
          : Effect.fail(
              new WorkspaceIoFailure({
                path: folder,
                message: `the folder could not be read: ${error.message}`,
                hint: 'Check that the folder is still there and that this user may read it, then ask for the removal again.',
              }),
            ),
      ),
    )
    if (info === null) return null

    const identity: RemovedFolder = {
      path: folder,
      dev: String(info.dev),
      ino: Option.getOrNull(Option.map(info.ino, ino => String(ino))),
      birthtimeMs: Option.getOrNull(Option.map(info.birthtime, at => at.getTime())),
    }

    return identity
  })

  /**
   * Whether the folder at `path` is the one `expected` describes: the same device, inode and birth time. A folder made
   * anew under the same name — the record of a workspace whose checkout someone deleted by hand, then recreated — is
   * another folder, and deleting it would throw away what nobody asked to remove. No folder at all is the same answer for
   * a removal: nothing is left to delete (`git worktree remove` takes the folder with the worktree, and a person may have
   * deleted it). `expected` is `null` when there was no folder when the removal started, so a folder standing there now
   * is not ours either.
   */
  static readonly same = (expected: RemovedFolder | null, found: RemovedFolder | null): boolean =>
    found === null ? true : expected !== null && expected.dev === found.dev && expected.ino === found.ino && expected.birthtimeMs === found.birthtimeMs

  /**
   * The folder a removal set out to delete, as it is now: the same one, or `null` when there is none left. A folder made
   * anew under the same name since the person asked is refused with the way out — its own tag, so the removal run ends
   * with it and the record stays, ready for another try.
   */
  static readonly stillTheSame = Effect.fn('folder check')(function* (
    deps: { readonly fs: FileSystem.FileSystem; readonly thread: string },
    path: string,
    expected: RemovedFolder | null,
  ) {
    const found = yield* FolderRemoval.at(deps.fs, path)
    if (!FolderRemoval.same(expected, found))
      return yield* new WorkspaceFolderChanged({
        thread: deps.thread,
        path,
        hint: `Another folder is at ${path} now. Nothing there was deleted and the workspace is still recorded: ask for the removal again to delete the folder that is there, or point the thread at another project.`,
      })

    return found
  })

  /**
   * Deletes the folder a removal set out to delete, and only that one: a folder made anew under the same name since the
   * person asked is refused, and no folder at all is `false`, not an error.
   */
  static readonly removeWhen = Effect.fn('folder remove when')(function* (
    deps: {
      readonly fs: FileSystem.FileSystem
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
      readonly thread: string
    },
    path: string,
    expected: RemovedFolder | null,
  ) {
    const found = yield* FolderRemoval.stillTheSame(deps, path, expected)
    if (found === null) return false
    yield* FolderRemoval.remove(deps, path).pipe(
      Effect.mapError(
        error =>
          new WorkspaceIoFailure({
            path,
            message: error.message,
            hint: 'Check that no process holds a file open inside the folder and that this user may delete it, then ask for the removal again.',
          }),
      ),
    )

    return true
  })
}
