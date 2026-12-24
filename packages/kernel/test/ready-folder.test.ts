import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { IdleTime } from '@notrecode/kernel-test/idle-time'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { readyFolder, withoutMaintenance } from './ready-folder.ts'

const run = Effect.fn('ready folder test run')(function* (command: string, args: ReadonlyArray<string>, cwd: string) {
  const env = { JJ_USER: 'Ready Test', JJ_EMAIL: 'ready@example.invalid' }
  const ran = yield* captureProcess({ command, args, cwd, env, timeout: '30 seconds', maxBytes: 64 * 1024 })
  if (ran.exitCode !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${ran.stderr}`))

  return ran.stdout.trim()
})

const copyProject = readyFolder(root =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    yield* run('git', ['init', '-q', '--bare', path.join(root, 'origin.git')], root)
    yield* withoutMaintenance(path.join(root, 'origin.git', 'config'))
    yield* run('jj', ['git', 'init', 'repo'], root)
    yield* run('jj', ['commit', '-m', 'base'], path.join(root, 'repo'))
    yield* run('jj', ['git', 'remote', 'add', 'origin', path.join(root, 'origin.git')], path.join(root, 'repo'))
    yield* run('jj', ['workspace', 'add', '--name', 'thread', path.join(root, 'thread')], path.join(root, 'repo'))
  }),
)

describe('a folder of repositories made once and copied per case', () => {
  it.live('a copy works by itself: a commit and a push from its workspace leave another copy alone', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const [one, two] = [yield* fs.makeTempDirectoryScoped(), yield* fs.makeTempDirectoryScoped()]
      yield* copyProject(one)
      yield* copyProject(two)
      const thread = path.join(one, 'thread')
      const before = yield* run('jj', ['log', '--no-graph', '-r', 'all()', '-T', 'commit_id ++ "\\n"'], path.join(two, 'repo'))

      yield* fs.writeFileString(path.join(thread, 'work.txt'), 'work\n')
      yield* run('jj', ['commit', '-m', 'work'], thread)
      const tip = yield* run('jj', ['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], thread)
      yield* run('git', ['push', '-q', 'origin', `${tip}:refs/heads/thread`], path.join(one, 'repo'))

      const heads = (root: string) => run('git', ['--git-dir', path.join(root, 'origin.git'), 'for-each-ref', '--format=%(refname:short) %(objectname)'], root)
      assert.strictEqual(yield* heads(one), `thread ${tip}`)
      assert.strictEqual(yield* heads(two), '')
      assert.strictEqual(yield* run('jj', ['log', '--no-graph', '-r', 'all()', '-T', 'commit_id ++ "\\n"'], path.join(two, 'repo')), before)
      // git's own view of the thread's workspace, where jj made one a git worktree: it names this copy.
      if (yield* fs.exists(path.join(thread, '.git')))
        assert.strictEqual(yield* run('git', ['rev-parse', '--show-toplevel'], thread), yield* fs.realPath(thread))
      // On a virtual clock, and the first to ask: the processes that make the folder keep their real time limits.
    }).pipe(Effect.scoped, Effect.provide(IdleTime.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  )
})
