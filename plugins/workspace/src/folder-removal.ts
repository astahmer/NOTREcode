import { Effect, type FileSystem } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'

/**
 * Deletes a workspace folder in a process of its own. Node deletes a folder through its four file threads, one job per
 * entry: a workspace has about 150,000, and until the last one is gone every other file read of the server waits in line
 * behind them. `rm` takes as long and holds none. Where there is no `rm`, or it could not delete everything, the file
 * system service does the rest and says what is wrong. A caller that goes away does not leave half a folder behind.
 */
export const removeFolder = (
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
