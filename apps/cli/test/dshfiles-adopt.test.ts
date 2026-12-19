import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { type CliResult, recordOutput, runCliIn, scratch } from './harness.ts'

/** The dshfiles `vitest-default.txt` fixture's file lines, first failure block, and summary. */
const vitestReport = [
  ' RUN  v4.1.11 /repo/shop',
  '',
  ' ❯ src/cart/pricing.test.ts (4 tests | 1 failed | 1 skipped) 33ms',
  ' ❯ src/cart/sync.test.ts (2 tests | 1 failed) 533ms',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  src/cart/pricing.test.ts > applyCoupon > applies a coupon only once',
  'AssertionError: expected { subtotal: 4200, discount: 840, …(1) } to deeply equal { subtotal: 4200, discount: 420, …(1) }',
  '',
  '- Expected',
  '+ Received',
  '',
  '  {',
  '-   "discount": 420,',
  '+   "discount": 840,',
  '    "subtotal": 4200,',
  '-   "total": 3780,',
  '+   "total": 3360,',
  '  }',
  '',
  ' ❯ src/cart/pricing.test.ts:9:75',
  "      7|   it('applies a coupon only once', () => {",
  '      8|     const repriced = applyCoupon(applyCoupon({ subtotal: 4200, discoun…',
  '      9|     expect({ ...repriced, total: repriced.subtotal - repriced.discount…',
  '       |                                                                           ^',
  '     10|   })',
  "     11|   it.skip('stacks with gift cards', () => {})",
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
  ' Test Files  2 failed | 1 passed (3)',
  '      Tests  2 failed | 5 passed | 1 skipped (8)',
].join('\n')

/**
 * The dshfiles items adopted in plans/23 on the CLI channel: project checks (declared, run, receipts, "done"), the
 * ask-the-user tool and the turn summary, each through its generated `notre` command, recorded under apps/cli/artifacts/
 * with `NOTRECODE_SCREENSHOTS=1`.
 */
describe('notre checks, questions, turns: adopted from dshfiles', () => {
  it.live(
    'declare checks, run them, read the receipt and the done verdict; ask a question that expires; summarize turns',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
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

        yield* notre('plugins', 'enable', 'project-checks')
        const empty = yield* step('checks-none', 'checks', 'list')
        assert.include(empty.output, 'no checks declared')
        const selectHelp = yield* step('checks-select-help', 'checks', 'select', '--help')
        assert.include(selectHelp.output, '--base')
        assert.include(selectHelp.output, '--directory')
        yield* step(
          'checks-declare',
          'config',
          'set',
          'project-checks.checks',
          JSON.stringify([
            { id: 'typecheck', command: '/bin/sh', args: ['-c', 'echo "0 errors"'] },
            { id: 'test', label: 'Unit tests', command: '/bin/sh', args: ['-c', 'printf "%s\\n" "$1"; exit 1', 'sh', vitestReport] },
          ]),
        )
        const listed = yield* step('checks-list', 'checks', 'list')
        assert.include(listed.output, 'typecheck')
        const ran = yield* step('checks-run', 'checks', 'run', '--thread', 't1')
        assert.include(ran.output, 'failed · 1/2 passed · Unit tests failed (exit 1)')
        assert.include(ran.output, 'tests 5/8 passed')
        const done = yield* step('checks-done', 'checks', 'done', '--thread', 't1')
        assert.include(done.output, 'not done')
        yield* step('checks-runs', 'checks', 'runs', '--thread', 't1')
        const runs = yield* notre('checks', 'runs', '--thread', 't1', '--json')
        assert.isTrue(runs.success, runs.output)
        const [firstRun] = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String })))(JSON.parse(runs.output))
        const id = firstRun?.id ?? ''
        assert.isNotEmpty(id, 'checks runs --json lists the receipt')
        const got = yield* step('checks-get', 'checks', 'get', id, '--thread', 't1')
        assert.include(got.output, '- ')
        assert.include(got.output, '+ ')
        assert.include(got.output, '❯ 9|')
        assert.include(got.output, 'src/cart/pricing.test.ts (4 tests')

        // An ask needs a thread somebody could answer in (8b44549d4): make one, and record the command with a stable id.
        const made = yield* notre('ops', 'run', 'threads.create', '{"title":"Release"}', '--json')
        assert.isTrue(made.success, made.output)
        // SAFETY: `--json` prints the operation's `Thread`.
        const threadId = String((JSON.parse(made.stdout) as { readonly id: string }).id)
        const askArgs = ['questions', 'ask', '--questions', '[{"question":"Ship the release today?"}]', '--timeout-seconds', '1', '--thread', threadId]
        const asked = yield* notre(...askArgs)
        assert.isTrue(asked.success, asked.output)
        yield* record(
          'questions-ask-expired',
          askArgs.map(arg => (arg === threadId ? 't1' : arg)),
          asked,
        )
        assert.include(asked.output, 'expired')
        const pending = yield* step('questions-list', 'questions', 'list')
        assert.include(pending.output, 'no open questions')

        const turns = yield* step('turns-summary', 'turns', 'summary', 't1')
        assert.include(turns.output, 'no agent turns in this thread yet')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Eleven commands, each booting the CLI runtime in-process; one question waits out its 1 s timeout on purpose.
    60_000,
  )
})
