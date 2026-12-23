import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const decodeRuns = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String }))))

/**
 * qs-2026-12-11 row 3: `notre runs retry` on a turn whose delivery is uncertain printed `retrying failed` and exited 0,
 * though it started nothing. A retry that leaves the run failed is a failed command: it exits non-zero, with the run's
 * reason (which names what to run instead) on the line before the error.
 */
describe('notre runs retry', () => {
  it.live(
    'exits non-zero with the reason when the retried run fails again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const failing = yield* withScript(dirs, [{ fail: 'server' }], 'fails.json')
        const failedChat = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', 'fails once', '--yes'], env: failing })
        assert.isFalse(failedChat.success)
        const [failed] = decodeRuns((yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list', '--json'], env: {} })).stdout)
        assert.strictEqual(failed?.state, 'failed')

        const again = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['runs', 'retry', failed?.runId ?? ''], env: failing })
        assert.strictEqual(again.exitCode, 1, again.stderr)
        assert.include(again.stdout, 'retrying\tfailed')
        assert.include(again.stderr, 'reported state failed')
        assert.include(again.stderr, 'the line above says why')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three CLI runtimes boot in this process (SQLite, every capability, the plugin host).
    30_000,
  )
})
