import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { Config, Effect, FileSystem, Path } from 'effect'
import { parseRemoteWorkers } from './worker.ts'

/**
 * The fleet workers this checkout is configured with, for every tool that reaches one (`test:remote` queues runs there,
 * `node --run t` copies the test map from there): the environment, the untracked `.notrecode/test-workers.json`, then
 * `$NOTRECODE_HOME/test-workers.json`, because a fresh jj workspace has no `.notrecode/`. `home` is the installation home
 * that last file lives in.
 */
export const configuredWorkers = Effect.fn('remote workers configured here')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const env = yield* Config.all({
    workers: Config.String('NOTRECODE_TEST_REMOTE_WORKERS').pipe(Config.withDefault('')),
    worker: Config.String('NOTRECODE_TEST_REMOTE_WORKER').pipe(Config.withDefault('')),
    ssh: Config.String('NOTRECODE_TEST_REMOTE_SSH').pipe(Config.withDefault('')),
    notrecodeHome: Config.String('NOTRECODE_HOME').pipe(Config.withDefault('')),
    userHome: Config.String('HOME').pipe(Config.withDefault('')),
  })
  const contents = Effect.fnUntraced(function* (file: string) {
    return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : undefined
  })
  // Untracked, so which machines a run reaches never lands in the repository.
  const file = yield* contents(path.join(root, '.notrecode/test-workers.json'))
  const home = installationHomeOf({ env: { NOTRECODE_HOME: env.notrecodeHome, HOME: env.userHome }, path })
  const userFile = home === undefined ? undefined : yield* contents(path.join(home, 'test-workers.json'))
  const parsed = parseRemoteWorkers({
    workers: env.workers,
    worker: env.worker,
    ssh: env.ssh,
    file,
    userFile,
  })

  return { parsed, home }
})
