import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

/** The dshfiles `vitest-default.txt` fixture's file lines, first failure block, and summary. */
/**
 * The ask-the-user tool and the turn summary adopted from dshfiles in plans/23 on the CLI channel, each through its
 * generated `notre` command, recorded under plugins/agent-loop/artifacts/ with `NOTRECODE_SCREENSHOTS=1`.
 */
describe('notre questions, turns: adopted from dshfiles', () => {
  it.live(
    'ask a question that expires; summarize turns',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            directory: 'plugins/agent-loop/artifacts',
            name,
            command: `notre ${args.map(arg => (/[\s[{"]/.test(arg) ? `'${arg}'` : arg)).join(' ')}`.replaceAll(dirs.root, '<tmp>'),
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [[dirs.root, '<tmp>']],
          })
        const step = (name: string, ...args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* notre(...args)
            assert.isTrue(result.success, `${args.join(' ')}\n${result.output}${result.failure?.message ?? ''}`)
            yield* record(name, args, result)

            return result
          })

        const created = yield* notre('threads', 'new', 'release', '--json')
        assert.isTrue(created.success, created.output)
        const thread = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(JSON.parse(created.stdout)).id
        const asked = yield* step(
          'questions-ask-expired',
          'questions',
          'ask',
          '--input',
          JSON.stringify({ questions: [{ question: 'Ship the release today?' }] }),
          '--timeout-seconds',
          '1',
          '--thread',
          thread,
        )
        assert.include(asked.output, 'expired')
        const pending = yield* step('questions-list', 'questions', 'list')
        assert.include(pending.output, 'no open questions')

        const turns = yield* step('turns-summary', 'turns', 'summary', 't1')
        assert.include(turns.output, 'no agent turns in this thread yet')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Four commands, each booting the CLI runtime in-process; one question waits out its 1 s timeout on purpose.
    60_000,
  )
})
