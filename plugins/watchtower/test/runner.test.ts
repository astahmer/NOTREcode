import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { makeRunner } from '../src/git.ts'

describe('the runner a source scan reads its commands through', () => {
  it.live('refuses an answer longer than it reads, so a scan never takes the first commits for all of them', () =>
    Effect.gen(function* () {
      const runner = yield* makeRunner({ timeoutMs: 10_000 })
      const error = yield* Effect.flip(runner.text('node', ['-e', 'process.stdout.write("commit\\n".repeat(100 * 1024))']))
      assert.strictEqual(error._tag, 'CommandFailed')
      assert.include(error.message, 'printed more than the 524288 bytes')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('keeps the exit code and the reason of a command that fails, and says when one took too long', () =>
    Effect.gen(function* () {
      const runner = yield* makeRunner({ timeoutMs: 2_000 })
      const failed = yield* Effect.flip(runner.text('node', ['-e', 'process.stderr.write("no such ref"); process.exit(3)']))
      assert.deepStrictEqual([failed.exitCode, failed.message], [3, 'no such ref'])
      const slow = yield* Effect.flip(runner.text('node', ['-e', 'setInterval(() => {}, 1000)']))
      assert.strictEqual(slow.message, 'did not finish within 2000 ms')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
