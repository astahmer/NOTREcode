import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { CheckResult, CheckRun } from '../src/contracts.ts'

/**
 * The check results card's scenes (`plugins/project-checks/src/ui/results-card.ts`), the card the timeline draws under a
 * `checks.run` tool row: a run whose every check was skipped for its paths, the read in flight, a receipt that is gone,
 * and a run where lint and the type check passed and the tests failed — the failing check opens itself on its files, its
 * expected/actual diff, the excerpt around the failing line and the command that runs it again. Each answers `checks.get`
 * for the tool call the viewer mounts the card under (`apps/web/sandbox/islands.ts`).
 *
 * Run again asks first through the page dialog, which the viewer does not draw, and Ask to fix writes to the thread, so
 * no scene presses either: `ui.effect.test.ts` proves both.
 */

const started = 1_796_489_400_000

const check = (over: Partial<CheckResult> & Pick<CheckResult, 'checkId' | 'label'>): CheckResult => ({
  status: 'passed',
  required: true,
  exitCode: 0,
  startedAt: started,
  durationMs: 1_400,
  output: '',
  tests: null,
  ...over,
})

const tests = check({
  checkId: 'test',
  label: 'Tests',
  status: 'failed',
  exitCode: 1,
  startedAt: started + 9_800,
  durationMs: 6_300,
  output:
    ' FAIL  src/upload/retry.test.ts > retries a dropped upload\n AssertionError: expected 1 to be 3\n\n Test Files  1 failed | 11 passed (12)\n      Tests  1 failed | 63 passed (64)\n',
  tests: {
    reporter: 'vitest',
    files: { passed: 11, failed: 1, skipped: 0, total: 12 },
    tests: { passed: 63, failed: 1, skipped: 0, total: 64 },
    failures: [
      {
        file: 'src/upload/retry.test.ts',
        name: 'retries a dropped upload',
        message: 'expected 1 to be 3 // Object.is equality',
        location: 'src/upload/retry.test.ts:18:27',
        diff: [
          { kind: 'expected', text: '3' },
          { kind: 'actual', text: '1' },
        ],
        excerpt: [
          { line: 16, text: '  const queue = makeQueue({ attempts: 3 })', failing: false },
          { line: 17, text: '  await queue.push(droppedUpload)', failing: false },
          { line: 18, text: '  expect(queue.attempts(droppedUpload)).toBe(3)', failing: true },
          { line: 19, text: '})', failing: false },
        ],
      },
    ],
    byFile: [
      { file: 'src/upload/retry.test.ts', status: 'failed', tests: 6, failed: 1, skipped: 0, durationMs: 420 },
      { file: 'src/upload/queue.test.ts', status: 'passed', tests: 9, failed: 0, skipped: 0, durationMs: 180 },
    ],
  },
})

const receipt = (over: Partial<CheckRun>): CheckRun => ({
  id: 'rc_7f3a9c21d4e8',
  threadId: 't1',
  root: '/home/pat/acme/app',
  revision: 'kqzvwxyz',
  trigger: 'manual',
  by: 'explorer',
  startedAt: started,
  durationMs: 16_100,
  status: 'failed',
  skipped: [],
  summary: '2/3 passed · Tests failed (exit 1)',
  results: [
    check({ checkId: 'lint', label: 'Lint', durationMs: 2_100, output: 'Found 0 warnings and 0 errors.\n' }),
    check({ checkId: 'typecheck', label: 'Type check', startedAt: started + 2_100, durationMs: 7_700 }),
    tests,
  ],
  ...over,
})

const failedRun = { operation: 'checks.get', reply: { ok: true as const, output: receipt({}) } }

export default defineScenes({
  plugin: 'project-checks',
  scenes: [
    {
      id: 'project-checks-empty',
      label: 'No check ran: every declared one was skipped, no changed file in its paths',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'checks.get',
          reply: {
            ok: true,
            output: receipt({
              status: 'passed',
              durationMs: 0,
              summary: 'no check ran · 3 skipped, no changed file in their paths',
              results: [],
              skipped: [
                { checkId: 'lint', reason: 'path' },
                { checkId: 'typecheck', reason: 'path' },
                { checkId: 'test', reason: 'path' },
              ],
            }),
          },
        },
      ],
    },
    { id: 'project-checks-loading', label: 'Reading the receipt', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'project-checks-error',
      label: 'The receipt is gone',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'checks.get',
          reply: { ok: false, error: 'CheckRunNotFound: no receipt for this tool call — run the checks again with notre checks run' },
        },
      ],
    },
    {
      id: 'project-checks-populated',
      label: 'Lint and the type check passed, the tests failed: the failure opens on its diff and excerpt',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [failedRun],
    },
    { id: 'project-checks-phone', label: 'The failed run on a phone', state: 'phone', viewport: 'phone', fixtures: [failedRun] },
  ],
})
