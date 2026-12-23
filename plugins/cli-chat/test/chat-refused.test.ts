import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * QA rerun 2026-12-12 N9: a `notre chat new` whose turn was refused (there: a model id the remote Schema refused) left the
 * thread it had just created, with the message stored and no run. A refused start leaves no thread behind.
 */
describe('notre chat new, refused', () => {
  it.live(
    'an unknown agent refuses the turn and leaves no thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: Array<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const refused = yield* notre('chat', 'new', 'hello there', '--agent', 'no-such-agent', '--yes')
        assert.isFalse(refused.success, refused.output)
        const listed = yield* notre('threads', 'list', '--all', '--json')
        assert.isTrue(listed.success, listed.output)
        assert.notInclude(listed.stdout, 'hello there', 'the refused thread is gone')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Two CLI boots on a fresh home.
    30_000,
  )
})
