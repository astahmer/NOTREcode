import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

/**
 * `landq.sh enqueue` refuses a branch origin does not have before it takes a seq: such a line used to wait its turn
 * and then come back `NOT_PUSHED no origin/<branch>` from the lander. A bare repository stands in for origin.
 */

const runIn = (cwd: string | undefined, command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    return yield* captureProcess({ command, args, cwd, timeout: '2 minutes', maxBytes: 256 * 1024 }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    )
  })

const git = (cwd: string, args: ReadonlyArray<string>) =>
  runIn(cwd, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args]).pipe(
    Effect.flatMap(ran => (ran.exitCode === 0 ? Effect.succeed(ran.stdout.trim()) : Effect.die(`git ${args.join(' ')}: ${ran.stderr}`))),
  )

describe('landq enqueue of a branch origin does not have', () => {
  it.live('refuses it with the push command and queues nothing, and queues a pushed one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-unpushed-' })
      const origin = path.join(root, 'origin.git')
      const work = path.join(root, 'work')
      const repo = path.join(root, 'git')
      yield* git(root, ['init', '-q', '--bare', '-b', 'main', origin])
      yield* git(root, ['init', '-q', '-b', 'main', work])
      yield* fs.writeFileString(path.join(work, 'a.txt'), 'a\n')
      yield* git(work, ['add', 'a.txt'])
      yield* git(work, ['commit', '-q', '-m', 'a'])
      yield* git(work, ['push', '-q', origin, 'main', 'main:l-pushed'])
      yield* git(root, ['clone', '-q', '--bare', origin, repo])
      const conf = path.join(root, 'landq.conf')
      yield* fs.writeFileString(
        conf,
        [`fleet=${root}`, `state=${path.join(root, 'state')}`, `repo=${repo}`, 'host host-a,config=/h/lander.conf,cmd=bash /h/land-git.sh', ''].join('\n'),
      )
      const cli = path.resolve(import.meta.dirname, '../src/landing-ledger-main.ts')
      const enqueue = (branches: ReadonlyArray<string>) => runIn(undefined, 'node', [cli, '--conf', conf, 'enqueue', ...branches, '--by', 'test'])

      const refused = yield* enqueue(['l-pushed', 'l-never-pushed'])
      assert.strictEqual(refused.exitCode, 1)
      assert.include(refused.stdout, 'not on origin, nothing queued: l-never-pushed')
      assert.notInclude(refused.stdout, 'QUEUED')

      const queued = yield* enqueue(['l-pushed'])
      assert.strictEqual(queued.exitCode, 0)
      assert.match(queued.stdout, /^QUEUED \d+ l-pushed$/mu)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
