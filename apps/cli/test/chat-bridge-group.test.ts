import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

describe('notre chat-bridge', () => {
  it.live(
    'is the group named after the plugin, and the old `notre bridge` name is gone',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const enable = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'enable', 'chat-bridge'] })
        assert.isTrue(enable.success, enable.output)
        const help = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat-bridge', '--help'] })
        assert.isTrue(help.success, help.output)
        for (const sub of ['bind', 'bindings', 'unbind', 'status', 'pause', 'resume', 'thread', 'catch-up'])
          assert.match(help.stdout, new RegExp(`^ {2}${sub}\\b`, 'mu'), sub)
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat-bridge', 'status'] })
        assert.isTrue(status.success, status.output)
        assert.include(status.stdout, 'unconfigured')
        const old = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['bridge', 'status'] })
        assert.isFalse(old.success, 'no alias keeps the old name')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Four one-shot commands, each booting the runtime on a temp home.
    40_000,
  )
})
