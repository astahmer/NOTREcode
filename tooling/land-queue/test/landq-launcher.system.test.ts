import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { captureProcess } from '@notrecode/kernel/bounded-output'

/**
 * `landq.sh` run from a thread worktree, which has no landq.conf of its own: it reads the main checkout's, and with
 * none there either it names the landing.enqueue tool a thread queues with.
 */

const launcher = new URL('../landq.sh', import.meta.url).pathname

describe('landq.sh launcher', () => {
  it.effect(
    "a thread worktree's landq.sh reads the main checkout's landq.conf, and names landing.enqueue when there is none",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landq-launcher-' })
        const main = path.join(root, 'main')
        const thread = path.join(root, 'thread')
        const env = { PATH: process.env['PATH'] ?? '', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
        const run = (cwd: string, command: string, args: ReadonlyArray<string>) =>
          captureProcess({ command, args, cwd, env, timeout: '60 seconds', maxBytes: 1024 * 1024 })
        const git = (cwd: string, args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const done = yield* run(cwd, 'git', args)
            assert.strictEqual(done.exitCode, 0, done.stderr)
          })
        yield* fs.makeDirectory(path.join(main, 'tooling/land-queue'), { recursive: true })
        yield* fs.makeDirectory(path.join(main, 'plugins/integration-queue/src'), { recursive: true })
        yield* fs.copyFile(launcher, path.join(main, 'tooling/land-queue/landq.sh'))
        yield* fs.writeFileString(path.join(main, 'plugins/integration-queue/src/landing-ledger-main.ts'), "console.log('LEDGER', process.argv.slice(2).join(' '))\n")
        yield* git(main, ['init', '-q', '-b', 'main'])
        yield* git(main, ['add', '.'])
        yield* git(main, ['commit', '-qm', 'base'])
        yield* git(main, ['worktree', 'add', '-q', thread])
        const conf = path.join(main, 'tooling/land-queue/landq.conf')
        yield* fs.writeFileString(conf, `checkout=${main}\n`)

        const found = yield* run(thread, 'bash', [path.join(thread, 'tooling/land-queue/landq.sh'), 'status'])
        assert.strictEqual(found.exitCode, 0, found.stderr)
        assert.match(found.stdout, /LEDGER --conf \S*\/main\/tooling\/land-queue\/landq\.conf status/u)

        yield* fs.remove(conf)
        const missing = yield* run(thread, 'bash', [path.join(thread, 'tooling/land-queue/landq.sh'), 'enqueue', 'l-test'])
        assert.strictEqual(missing.exitCode, 78)
        assert.include(missing.stderr, 'landing.enqueue')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
