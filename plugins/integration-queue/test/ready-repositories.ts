import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { readyFolder, withoutMaintenance } from '@notrecode/kernel-test/ready-folder'

/** Runs git in a folder as the test author and answers what it printed. */
export const gitRunner = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }

  return (cwd: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { cwd, stdin: 'ignore', env, extendEnv: true }))
      const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
      yield* handle.exitCode

      return out.trim()
    }).pipe(Effect.scoped)
})

/**
 * The origin and the lander's clone a landing test starts from, one commit on main in both. The clone names its origin by
 * a relative path, so a copy pushes to the origin beside it.
 */
export const makeRepositories = Effect.fn('landing test repositories')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const git = yield* gitRunner
  const origin = path.join(root, 'origin.git')
  const lander = path.join(root, 'lander')
  yield* git(root, ['init', '-q', '--bare', '--template=', 'origin.git'])
  yield* git(root, ['init', '-q', '--template=', '-b', 'main', lander])
  yield* withoutMaintenance(path.join(origin, 'config'))
  yield* withoutMaintenance(path.join(lander, '.git', 'config'))
  yield* fs.writeFileString(path.join(lander, 'a.txt'), 'a\n')
  yield* git(lander, ['add', '-A'])
  yield* git(lander, ['commit', '-qm', 'base'])
  yield* git(lander, ['remote', 'add', 'origin', '../origin.git'])
  yield* git(lander, ['push', '-q', 'origin', 'main'])

  return { origin, lander }
})

/**
 * Those two made once: git needs seven processes for them, a copy of the two folders none. A test file calls this once and
 * gives each case its own copy.
 */
export const readyRepositories = () => {
  const copy = readyFolder(makeRepositories)

  /** Copies `origin.git` and `lander` into a case's own folder. */
  return (root: string) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      yield* copy(root)

      return { origin: path.join(root, 'origin.git'), lander: path.join(root, 'lander') }
    })
}
