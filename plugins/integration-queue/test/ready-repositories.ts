import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { afterAll } from 'vitest'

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
 * The origin and the lander's clone a landing test starts from, one commit on main in both: git needs seven processes
 * to make them, a copy of the two folders none. A test file calls this once and gives each case its own copy; the pair
 * is removed when the file ends. The clone names its origin by a relative path, so a copy pushes to the origin beside it.
 */
export const readyRepositories = () => {
  const made = Effect.runSync(
    Effect.cached(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const git = yield* gitRunner
        const root = yield* fs.makeTempDirectory({ prefix: 'notrecode-ready-repositories-' })
        const lander = path.join(root, 'lander')
        yield* git(root, ['init', '-q', '--bare', '--template=', 'origin.git'])
        yield* git(root, ['init', '-q', '--template=', '-b', 'main', lander])
        yield* fs.writeFileString(path.join(lander, 'a.txt'), 'a\n')
        yield* git(lander, ['add', '-A'])
        yield* git(lander, ['commit', '-qm', 'base'])
        yield* git(lander, ['remote', 'add', 'origin', '../origin.git'])
        yield* git(lander, ['push', '-q', 'origin', 'main'])

        return root
      }),
    ),
  )
  afterAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.remove(yield* made, { recursive: true })
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  )

  /** Copies `origin.git` and `lander` into a case's own folder. */
  return (root: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const ready = yield* made
      const origin = path.join(root, 'origin.git')
      const lander = path.join(root, 'lander')
      yield* Effect.all([fs.copy(path.join(ready, 'origin.git'), origin), fs.copy(path.join(ready, 'lander'), lander)], { concurrency: 2 })

      return { origin, lander }
    })
}
