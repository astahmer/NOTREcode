import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

describe('health failures reach the inbox on the CLI', () => {
  it.live(
    'a background failure reported three times notifies `notre inbox` once',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        // A plugin's swallowed failure, as models and the inbox now report it (`reportHealth` → health.report).
        const failure = JSON.stringify({
          source: 'usage.record',
          problem: 'a model call was not recorded',
          hint: 'Check that NOTRECODE_HOME is writable.',
          error: 'database is locked',
        })
        for (let attempt = 0; attempt < 3; attempt++) assert.isTrue((yield* notre('ops', 'run', 'health.report', failure)).success)
        const inbox = yield* notre('inbox', '--json')
        assert.include(inbox.stdout, 'usage.record keeps failing (3×)')

        const ids = (text: string) => text.replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gu, '<id>')
        yield* recordOutput({
          directory: 'plugins/inbox/artifacts',
          name: 'health-inbox',
          command: 'notre inbox   # the third failure notified the inbox once',
          text: ids(inbox.output),
          replace: [[dirs.root, '<tmp>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Four in-process CLI invocations, each booting the runtime on a fresh SQLite home.
    30_000,
  )
})
