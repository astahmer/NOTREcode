import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { ConfigProvider, Effect, FileSystem, Path, type Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { PreflightStamps, preflightIntake } from '../src/landing-preflight.ts'

/**
 * The enqueue's preflight step against a real git repository in a temp folder: `main` stands in for main@origin
 * (`refs/remotes/origin/main`), a child commit is the line, and the stamp is the file a green preflight writes.
 */

const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const repo = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-preflight-stamp-' })
  const git = (...args: ReadonlyArray<string>) =>
    captureProcess({
      command: 'git',
      args: ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      cwd: repo,
      timeout: '30 seconds',
      maxBytes: 64 * 1024,
    }).pipe(Effect.flatMap(ran => (ran.exitCode === 0 ? Effect.succeed(ran.stdout.trim()) : Effect.die(`git ${args.join(' ')}: ${ran.stderr}`))))
  const commit = (input: { readonly file: string; readonly text: string; readonly parent: string }) =>
    Effect.gen(function* () {
      yield* git('checkout', '-q', '--detach', input.parent)
      yield* fs.writeFileString(path.join(repo, input.file), input.text)
      yield* git('add', input.file)
      yield* git('commit', '-q', '-m', input.file)
      return yield* git('rev-parse', 'HEAD')
    })
  yield* git('init', '-q', '-b', 'main')
  yield* fs.writeFileString(path.join(repo, 'a.txt'), 'a\n')
  yield* git('add', 'a.txt')
  yield* git('commit', '-q', '-m', 'a')
  const base = yield* git('rev-parse', 'HEAD')
  yield* git('update-ref', 'refs/remotes/origin/main', base)
  const line = yield* commit({ file: 'b.txt', text: 'line\n', parent: base })
  const treeOf = (id: string) => git('rev-parse', `${id}^{tree}`)
  const mergedOnto = (main: string) => git('merge-tree', '--write-tree', main, line)
  const stamp = (input: { readonly tree: string; readonly base: string }) =>
    PreflightStamps.write({
      fs,
      path,
      root: repo,
      stamp: { ...input, plan: 'p', toolchain: 't', steps: ['typecheck', 'unit'], at: '2026-12-13T00:00:00Z' },
    })
  const queue = path.join(repo, 'land-queue.txt')
  const intake = (env: Record<string, string>) =>
    preflightIntake({ fs, path, spawner, repo, queue, id: line, bookmark: 'l-line' }).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    )
  const shadowLog = fs.readFileString(path.join(repo, 'queue-ops.log')).pipe(Effect.orElseSucceed(() => ''))

  return { base, line, treeOf, mergedOnto, stamp, commit, intake, shadowLog, moveMain: (id: string) => git('update-ref', 'refs/remotes/origin/main', id) }
})

const enforce = { LANDQ_PREFLIGHT_STAMP: 'enforce' }

const run = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  body.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the enqueue preflight stamp', () => {
  it.live('refuses a stamp for another tree, and the hint names the one command to run', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        yield* repo.stamp({ tree: yield* repo.treeOf(repo.base), base: repo.base })
        const error = yield* Effect.flip(repo.intake(enforce))
        assert.include(error.message, 'no green preflight')
        assert.include(error.hint, 'node --run test:remote -- preflight')
      }),
    ),
  )

  it.live('passes a green stamp for the line merged onto main@origin', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        yield* repo.stamp({ tree: yield* repo.mergedOnto(repo.base), base: repo.base })
        yield* repo.intake(enforce)
      }),
    ),
  )

  it.live('calls a stamp stale once main moves, and names a line that no longer merges', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        yield* repo.stamp({ tree: yield* repo.mergedOnto(repo.base), base: repo.base })
        yield* repo.moveMain(yield* repo.commit({ file: 'c.txt', text: 'other\n', parent: repo.base }))
        const stale = yield* Effect.flip(repo.intake(enforce))
        assert.include(stale.message, 'stale preflight, rerun')
        yield* repo.moveMain(yield* repo.commit({ file: 'b.txt', text: 'clash\n', parent: repo.base }))
        const conflicted = yield* Effect.flip(repo.intake(enforce))
        assert.include(conflicted.message, 'does not merge cleanly onto main@origin')
      }),
    ),
  )

  it.live('in shadow, the default, enqueues and logs the refusal beside the queue; 0 skips the check', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        yield* repo.intake({ LANDQ_PREFLIGHT_STAMP: '0' })
        assert.strictEqual(yield* repo.shadowLog, '')
        yield* repo.intake({})
        const log = yield* repo.shadowLog
        assert.include(log, `preflight-stamp ${repo.line} l-line would refuse: no green preflight`)
        assert.include(log, 'node --run test:remote -- preflight')
      }),
    ),
  )

  it.live('with a check command, refuses a red line with every red named and queues what could not be checked', () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repo = yield* repository
        const command = (body: string) =>
          Effect.gen(function* () {
            const file = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-preflight-command-' }), 'check.sh')
            yield* fs.writeFileString(file, body)

            return { LANDQ_PREFLIGHT_COMMAND: `sh ${file}` }
          })
        const error = yield* Effect.flip(repo.intake(yield* command('echo "red: typecheck"; echo "red: rules: a rule test > $1"; exit 1')))
        assert.include(error.message, 'l-line was not queued, 2 red: typecheck; rules: a rule test > l-line')
        assert.include(error.hint, 'preflight:quick')
        // Green passes without a stamp, even where a missing stamp refuses.
        yield* repo.intake({ ...enforce, ...(yield* command('exit 0')) })
        assert.strictEqual(yield* repo.shadowLog, '')
        // A green check's notices reach whoever enqueues, and the log.
        const notices = yield* repo.intake(yield* command('echo "notice: the line deletes 1 file: a.txt"; echo "green l-line"; exit 0'))
        assert.deepStrictEqual(notices, ['the line deletes 1 file: a.txt'])
        assert.include(yield* repo.shadowLog, 'l-line notice: the line deletes 1 file: a.txt')
        // Exit 1 with nothing named, and a host that is down, say nothing about the line.
        yield* repo.intake(yield* command('exit 1'))
        yield* repo.intake(yield* command('exit 255'))
        assert.strictEqual((yield* repo.shadowLog).split('not checked: ').length - 1, 2)
      }),
    ),
  )
})
