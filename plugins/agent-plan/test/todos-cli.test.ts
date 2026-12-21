import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { runCliIn } from '@notrecode/cli-plugin/testing'
import { recordOutput } from '@notrecode/cli-plugin/testing/recording'
import { scratch } from '@notrecode/cli-plugin/testing/scratch'

/**
 * `notre todos` on the CLI channel: the plugin enabled, its generated commands write a thread's plan and read it back,
 * and the output is recorded under `plugins/agent-plan/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */
describe('notre todos', () => {
  it.live(
    'writes a thread’s plan and reads the step in flight back through the generated commands',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const step = (name: string, ...args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* notre(...args)
            assert.isTrue(result.success, `${args.join(' ')}\n${result.output}${result.failure?.message ?? ''}`)
            yield* recordOutput({
              directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
              name,
              command: `notre ${args.map(arg => (arg.includes(' ') || arg.startsWith('[') ? `'${arg}'` : arg)).join(' ')}`.replaceAll(dirs.root, '<tmp>'),
              text: result.output,
              replace: [[dirs.root, '<tmp>']],
            })

            return result
          })

        yield* notre('plugins', 'enable', 'agent-plan')
        const written = yield* step(
          'todos-write',
          'todos',
          'write',
          '--thread',
          't1',
          '--todos',
          '[{"content":"Read the code","status":"completed"},{"content":"Fix the rounding bug","status":"in_progress"},{"content":"Add a test","status":"pending"}]',
        )
        assert.include(written.output, 'Step 2 of 3')
        const read = yield* step('todos-get', 'todos', 'get', '--thread', 't1')
        assert.include(read.output, '[>] Fix the rounding bug')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three commands, each booting the CLI runtime in-process with the plugin's SQLite migrations.
    60_000,
  )
})
