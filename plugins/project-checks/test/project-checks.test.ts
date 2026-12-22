import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentStopCheck } from '@notrecode/agent-loop/seams'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { workspacesLandReady, workspacesRevision } from '@notrecode/workspace/contracts'
import { Effect, Fiber, FileSystem, Path, PlatformError, Ref, Schedule, Schema, type Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { CheckRun, type CheckDefinition } from '../src/contracts.ts'
import { checksDone, checksGet, checksList, checksRun, checksRuns, operations, projectChecksPlugin, ProjectChecksOptions } from '../src/index.ts'
import { ChecksModel } from '../src/model.ts'
import { TestReport } from '../src/report.ts'
import { runCheck } from '../src/runner.ts'

/** A check that runs `script` in /bin/sh (absolute, no PATH lookup); `$1` is `argument`. */
const sh = (id: string, script: string, extra: Partial<CheckDefinition> = {}, argument = ''): CheckDefinition => ({
  id,
  command: '/bin/sh',
  args: ['-c', script, 'sh', argument],
  ...extra,
})

const vitestFailure = [
  ' RUN  v5.1.1 /repo',
  '',
  ' ❯ |unit| src/math.test.ts (2 tests | 1 failed) 4ms',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  |unit| src/math.test.ts > math > rounds half up',
  'AssertionError: expected 2 to be 3 // Object.is equality',
  ' ❯ src/math.test.ts:7:20',
  '',
  ' Test Files  1 failed (1)',
  '      Tests  1 failed | 1 passed (2)',
].join('\n')

/** dshfiles `src/fixtures/vitest-default.txt` (Vitest 4.1.11), byte for byte. */
const vitestDefault = [
  '',
  ' RUN  v4.1.11 /repo/shop',
  '',
  ' ❯ src/cart/pricing.test.ts (4 tests | 1 failed | 1 skipped) 33ms',
  '     × applies a coupon only once 26ms',
  ' ❯ src/cart/sync.test.ts (2 tests | 1 failed) 533ms',
  '   × syncs the cart across tabs 524ms',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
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
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯',
  '',
  ' FAIL  src/cart/sync.test.ts > syncs the cart across tabs',
  'Error: Test timed out in 500ms.',
  'If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
  ' ❯ src/cart/sync.test.ts:3:1',
  "      1| import { expect, it } from 'vitest'",
  "      2| it('loads the cart from storage', () => { expect(1).toBe(1) })",
  "      3| it('syncs the cart across tabs', async () => {",
  '       | ^',
  '      4|   await new Promise(() => {})',
  '      5| })',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯',
  '',
  '',
  ' Test Files  2 failed | 1 passed (3)',
  '      Tests  2 failed | 5 passed | 1 skipped (8)',
  '   Start at  18:28:54',
  '   Duration  4.67s (transform 1.23s, setup 0ms, import 2.22s, tests 1.00s, environment 0ms)',
  '',
  '',
].join('\n')

const agent = (thread: string): Invocation => ({
  participant: { id: 'agent:coder', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: { thread },
  correlationId: 'run-1',
})

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** The workspace a real workspace plugin would report: one directory, and a revision the test moves. */
const workspace = (root: string, revision: Ref.Ref<string>) =>
  definePlugin({
    id: 'workspace-fixture',
    version: '1.0.0',
    operations: [workspaceRoot, workspacesRevision, agentStopCheck, finishTask],
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({ name: 'fixture', strength: 'default', run: () => Effect.succeed({ root }) }),
      contribute(workspacesRevision).impl({
        name: 'fixture',
        strength: 'default',
        run: () => Effect.map(Ref.get(revision), commitId => ({ changeId: 'c', commitId, repos: [] })),
      }),
      contribute(agentStopCheck).impl({ name: 'agent-loop', strength: 'default', run: () => Effect.succeed({ continue: false, reason: null }) }),
      contribute(finishTask).impl({ name: 'fixture', strength: 'default', run: () => Effect.succeed({ finished: true }) }),
    ]),
  })

/** Stands for `backlog.done` or `reviews.accept`: an operation a project can make wait for passing checks. */
const finishTask = defineOperation({
  id: 'demo.finish',
  kind: 'mutation',
  description: 'Marks a demo task finished.',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({ finished: Schema.Boolean }),
})

/** One kernel per test on a temp SQLite file: the layout, the workspace fixture and the plugin under test. */
// oxlint-disable-next-line typescript/no-explicit-any -- extra plugins carry their own service requirements, as in makeKernel
const withChecks = <A, E, const P extends ReadonlyArray<Plugin<any>> = readonly []>(
  options: ProjectChecksOptions,
  body: (context: {
    readonly kernel: KernelShape
    readonly root: string
    readonly revision: Ref.Ref<string>
  }) => Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | SqlClient.SqlClient>,
  ...extra: P
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-checks-' })
    yield* fs.makeDirectory(path.join(root, 'pkg'))
    const revision = yield* Ref.make('r1')
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([exposureBase, uiHostPlugin(), workspace(root, revision), projectChecksPlugin(options), ...extra])
      return yield* body({ kernel, root, revision })
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(root, 'checks.db') })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('test report (adapted from @dshfiles/test-runs)', () => {
  it('reads the tallies and each failure with its message and location', () => {
    const report = TestReport.parse(vitestFailure)
    assert.deepStrictEqual(report?.files, { passed: 0, failed: 1, skipped: 0, total: 1 })
    assert.deepStrictEqual(report?.tests, { passed: 1, failed: 1, skipped: 0, total: 2 })
    assert.deepStrictEqual(report?.byFile, [{ file: 'src/math.test.ts', status: 'failed', tests: 2, failed: 1, skipped: 0, durationMs: 4 }])
    assert.deepStrictEqual(report?.failures, [
      {
        file: 'src/math.test.ts',
        name: 'math > rounds half up',
        message: 'AssertionError: expected 2 to be 3 // Object.is equality',
        location: 'src/math.test.ts:7:20',
        diff: [],
        excerpt: [],
      },
    ])
    assert.isNull(TestReport.parse('tsc: 0 errors'))
  })

  it('reads per-file results, the expected/actual diff and the code excerpt', () => {
    const report = TestReport.parse(vitestDefault)
    assert.deepStrictEqual(report?.byFile, [
      { file: 'src/cart/pricing.test.ts', status: 'failed', tests: 4, failed: 1, skipped: 1, durationMs: 33 },
      { file: 'src/cart/sync.test.ts', status: 'failed', tests: 2, failed: 1, skipped: 0, durationMs: 533 },
    ])
    const [pricing, sync] = report?.failures ?? []
    assert.strictEqual(pricing?.diff.length, 7)
    assert.deepStrictEqual(pricing?.diff.slice(0, 3), [
      { kind: 'context', text: '{' },
      { kind: 'expected', text: '  "discount": 420,' },
      { kind: 'actual', text: '  "discount": 840,' },
    ])
    assert.deepStrictEqual(
      pricing?.excerpt.map(line => [line.line, line.failing]),
      [
        [7, false],
        [8, false],
        [9, true],
        [10, false],
        [11, false],
      ],
    )
    assert.deepStrictEqual(sync?.diff, [])
    assert.deepStrictEqual(
      sync?.excerpt.map(line => [line.line, line.failing]),
      [
        [1, false],
        [2, false],
        [3, true],
        [4, false],
        [5, false],
      ],
    )

    const leaky = [
      ' ❯ src/leaky.test.ts (1 test | 1 failed) 5ms',
      '',
      ' FAIL  src/leaky.test.ts > leaks the key',
      'AssertionError: sk-ant-abcdefghijklmnopqrstuv',
      ' ❯ src/leaky.test.ts:12:3',
      '     12| const password=hunter22',
      '',
      ' Test Files  1 failed (1)',
      '      Tests  1 failed (1)',
    ].join('\n')
    const [leak] = TestReport.parse(leaky)?.failures ?? []
    assert.strictEqual(leak?.message, 'AssertionError: [REDACTED:api-key]')
    assert.strictEqual(leak?.excerpt[0]?.text, 'const password=[REDACTED:secret]')

    const bounded = [
      ' FAIL  src/big.test.ts > big',
      'AssertionError: nope',
      '- Expected',
      '+ Received',
      '',
      ...Array.from({ length: 100 }, (_, index) => `- line ${index}`),
      ' ❯ src/big.test.ts:2:1',
      `      2| ${'x'.repeat(500)}`,
      '',
      ' Test Files  1 failed (1)',
      '      Tests  1 failed (1)',
    ].join('\n')
    const [big] = TestReport.parse(bounded)?.failures ?? []
    assert.strictEqual(big?.diff.length, 40)
    assert.strictEqual(big?.excerpt[0]?.text.length, 200)
  })
})

describe('checks operations', () => {
  it.live(
    'refuses a run past maxConcurrentRuns with the fleet runner, and frees the slot when a run ends',
    () =>
      withChecks(
        {
          checks: [
            // Holds the run open until the test interrupts it: `cat` ended at once when stdin was closed (a run from a script or an agent).
            sh('wait', 'touch started; exec sleep 60'),
          ],
          maxConcurrentRuns: 1,
        },
        ({ kernel, root }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const started = `${root}/started`
            const holding = yield* Effect.forkScoped(kernel.invoke(checksRun, { threadId: 't1' }))
            yield* fs.exists(started).pipe(
              Effect.flatMap(exists => (exists ? Effect.void : Effect.fail('not started'))),
              Effect.retry(Schedule.spaced('20 millis')),
            )
            const busy = yield* Effect.flip(kernel.invoke(checksRun, { threadId: 't1' }))
            assert.strictEqual(busy._tag, 'ChecksBusy')
            assert.include(busy._tag === 'ChecksBusy' ? busy.hint : '', 'node --run test:remote')
            yield* Fiber.interrupt(holding)
            yield* fs.remove(started)
            const next = yield* Effect.forkScoped(kernel.invoke(checksRun, { threadId: 't1' }))
            yield* fs.exists(started).pipe(
              Effect.flatMap(exists => (exists ? Effect.void : Effect.fail('not started'))),
              Effect.retry(Schedule.spaced('20 millis')),
            )
            yield* Fiber.interrupt(next)
          }),
      ),
    // Spawns /bin/sh twice.
    10_000,
  )

  it.live(
    'runs the declared checks in the thread workspace, records a receipt, and done follows the receipt and the revision',
    () =>
      withChecks(
        {
          checks: [
            sh('typecheck', 'pwd; echo 0 errors', { cwd: 'pkg' }),
            sh('test', `printf '%s\\n' "$1"; exit 1`, { label: 'Unit tests' }, vitestFailure),
            sh('lint', 'exit 3', { required: false }),
          ],
        },
        ({ kernel, root }) =>
          Effect.gen(function* () {
            const listed = yield* kernel.invoke(checksList, { threadId: 't1' })
            assert.deepStrictEqual(
              listed.checks.map(check => [check.id, check.required, check.last]),
              [
                ['typecheck', true, null],
                ['test', true, null],
                ['lint', false, null],
              ],
            )
            assert.strictEqual(listed.afterTurn, 'off')
            const before = yield* kernel.invoke(checksDone, { threadId: 't1' })
            assert.deepStrictEqual([before.done, before.reason], [false, 'no check receipt yet; run `notre checks run --thread t1`'])

            const failed = yield* kernel.invoke(checksRun, { threadId: 't1' }).pipe(withInvocation(agent('t1')))
            assert.strictEqual(failed.status, 'failed')
            assert.deepStrictEqual(
              failed.results.map(result => [result.checkId, result.status, result.exitCode]),
              [
                ['typecheck', 'passed', 0],
                ['test', 'failed', 1],
                ['lint', 'failed', 3],
              ],
            )
            assert.include(failed.results[0]?.output ?? '', `${root}/pkg`, 'cwd is resolved under the workspace root')
            assert.deepStrictEqual([failed.revision, failed.by, failed.trigger, failed.threadId], ['r1', 'agent:coder', 'manual', 't1'])
            assert.strictEqual(failed.summary, '1/3 passed · Unit tests failed (exit 1) · lint failed (exit 3)')
            assert.deepStrictEqual(failed.results[1]?.tests?.tests, { passed: 1, failed: 1, skipped: 0, total: 2 }, 'the Vitest report is parsed')

            const notDone = yield* kernel.invoke(checksDone, { threadId: 't1' })
            assert.deepStrictEqual([notDone.done, notDone.freshness], [false, 'current'])
            assert.include(notDone.reason, 'Unit tests failed')

            // Only the failing required check again: the receipt skips typecheck, so done still waits for a full run.
            const partial = yield* kernel.invoke(checksRun, { threadId: 't1', checks: ['lint'] })
            assert.include((yield* kernel.invoke(checksDone, { threadId: 't1' })).reason, 'skipped required checks typecheck, test')
            assert.strictEqual((yield* kernel.invoke(checksGet, { runId: partial.id })).results.length, 1)
            assert.deepStrictEqual(
              (yield* kernel.invoke(checksRuns, { threadId: 't1' })).map(run => run.id),
              [partial.id, failed.id],
              'newest first',
            )
            const unknown = yield* Effect.flip(kernel.invoke(checksRun, { threadId: 't1', checks: ['deploy'] }))
            assert.strictEqual(unknown._tag, 'NoChecksDeclared')
          }),
      ),
    // Spawns /bin/sh five times.
    10_000,
  )

  it.live(
    'a changed-path set runs only the checks it touches and records the rest as skipped',
    () =>
      withChecks({ checks: [sh('always', 'echo ok'), sh('pkg', 'echo ok', { paths: ['pkg'] })] }, ({ kernel }) =>
        Effect.gen(function* () {
          const docsOnly = yield* kernel.invoke(checksRun, { threadId: 't3', changedPaths: ['docs/x.md'] })
          assert.deepStrictEqual(
            docsOnly.results.map(result => result.checkId),
            ['always'],
            'the scoped check did not run: its path was not touched',
          )
          assert.deepStrictEqual(docsOnly.skipped, [{ checkId: 'pkg', reason: 'path' }], 'the skip is on the receipt')
          assert.strictEqual(docsOnly.status, 'passed', 'a skipped check is not a failure')
          const undone = yield* kernel.invoke(checksDone, { threadId: 't3' })
          assert.isFalse(undone.done, 'a skipped required check means the receipt does not prove done')
          assert.include(undone.reason, 'cover paths the run did not touch')

          const touched = yield* kernel.invoke(checksRun, { threadId: 't3', changedPaths: ['pkg/src/a.ts'] })
          assert.deepStrictEqual(
            touched.results.map(result => result.checkId),
            ['always', 'pkg'],
            'the scoped check runs when its path moved',
          )
          assert.deepStrictEqual(touched.skipped, [])

          const everything = yield* kernel.invoke(checksRun, { threadId: 't3' })
          assert.deepStrictEqual(
            everything.results.map(result => result.checkId),
            ['always', 'pkg'],
            'no map, every check',
          )
          assert.deepStrictEqual(everything.skipped, [])
          const listed = yield* kernel.invoke(checksList, { threadId: 't3' })
          assert.deepStrictEqual(
            listed.checks.map(check => [check.id, check.paths]),
            [
              ['always', []],
              ['pkg', ['pkg']],
            ],
          )
        }),
      ),
    // Spawns /bin/sh four times.
    10_000,
  )

  it.live(
    'a passing receipt goes stale when the workspace moves; a timed-out or missing command is recorded, not thrown',
    () =>
      withChecks({ checks: [sh('test', 'echo ok')] }, ({ kernel, revision }) =>
        Effect.gen(function* () {
          const passed = yield* kernel.invoke(checksRun, { threadId: 't2' })
          assert.strictEqual(passed.status, 'passed')
          assert.deepStrictEqual(
            [(yield* kernel.invoke(checksDone, { threadId: 't2' })).done, (yield* kernel.invoke(checksDone, { threadId: 't2' })).freshness],
            [true, 'current'],
          )
          yield* Ref.set(revision, 'r2')
          const stale = yield* kernel.invoke(checksDone, { threadId: 't2' })
          assert.deepStrictEqual([stale.done, stale.freshness], [false, 'stale'])
          assert.include(stale.reason, 'the workspace changed since the checks passed')
        }),
      ).pipe(
        Effect.andThen(
          withChecks(
            {
              checks: [
                sh('slow', 'exec /bin/sleep 5', { timeoutMs: 1_000 }),
                { id: 'missing', command: '/nonexistent/tool' },
                sh('escape', 'true', { cwd: '../..' }),
              ],
            },
            ({ kernel }) =>
              Effect.gen(function* () {
                const receipt = yield* kernel.invoke(checksRun, { threadId: 't3' })
                assert.deepStrictEqual(
                  receipt.results.map(result => result.status),
                  ['timed-out', 'error', 'error'],
                )
                assert.include(receipt.results[0]?.output ?? '', "raise this check's timeoutMs")
                assert.include(receipt.results[1]?.output ?? '', 'could not start')
                assert.include(receipt.results[2]?.output ?? '', 'leaves the workspace')
              }),
          ),
        ),
      ),
    // One check waits out its 1 s timeout on purpose.
    10_000,
  )

  it.live(
    'a spawn the loaded host refuses for a moment is tried again, inside the check’s own timeout',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-check-refused-' })
        const real = yield* ChildProcessSpawner.ChildProcessSpawner
        let attempts = 0
        // The process table full: what a busy machine answers a fork with, once.
        const refusedOnce = ChildProcessSpawner.make(command => {
          attempts += 1
          if (attempts > 1) return real.spawn(command)
          return Effect.fail(
            PlatformError.systemError({
              _tag: 'Unknown',
              module: 'ChildProcess',
              method: 'spawn',
              syscall: 'spawn /bin/sh',
              pathOrDescriptor: '/bin/sh',
              cause: Object.assign(new Error('spawn /bin/sh EAGAIN'), { code: 'EAGAIN' }),
            }),
          )
        })
        const result = yield* runCheck({ check: sh('slow', 'exec /bin/sleep 5', { timeoutMs: 1_000 }), cwd: root, outputTail: 0 }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, refusedOnce),
        )
        assert.strictEqual(attempts, 2, 'the refused spawn was tried again')
        assert.strictEqual(result.status, 'timed-out')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The attempted spawn waits out the check's 1 s timeout.
    10_000,
  )

  it.live('a passed after-turn run asks workspace to land the commit it covered; a failed one asks nothing', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<{ readonly thread: string; readonly checkedCommit: string }>>([])
      const lander = definePlugin({
        id: 'land-ready-fixture',
        version: '1.0.0',
        operations: [workspacesLandReady],
        setup: Effect.succeed([
          contribute(workspacesLandReady).impl({
            name: 'fixture',
            strength: 'default',
            run: input =>
              Effect.as(
                Ref.update(asked, all => [...all, { thread: input.thread, checkedCommit: input.checkedCommit }]),
                { outcome: 'skipped' as const, note: '' },
              ),
          }),
        ]),
      })
      return yield* withChecks(
        { checks: [sh('test', 'test -f done')], afterTurn: 'report' },
        ({ kernel, root }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const stop = { runId: 'run-1', threadId: 't9', agent: 'coder', step: 3, stopHookActive: false }
            yield* kernel.invoke(agentStopCheck, stop).pipe(withInvocation(agent('t9')))
            assert.deepStrictEqual(yield* Ref.get(asked), [], 'a failed run lands nothing')
            yield* fs.writeFileString(`${root}/done`, '')
            yield* kernel.invoke(agentStopCheck, stop).pipe(withInvocation(agent('t9')))
            assert.deepStrictEqual(yield* Ref.get(asked), [{ thread: 't9', checkedCommit: 'r1' }], 'a passed run asks to land the commit it covered')
          }),
        lander,
      )
    }),
  )

  it.live('verify after a turn keeps a failing turn going once, and requireFor refuses an agent until the checks pass', () =>
    withChecks({ checks: [sh('test', 'test -f done')], afterTurn: 'verify', requireFor: ['demo.finish'] }, ({ kernel, root }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const stop = { runId: 'run-1', threadId: 't4', agent: 'coder', step: 3, stopHookActive: false }
        const kept = yield* kernel.invoke(agentStopCheck, stop).pipe(withInvocation(agent('t4')))
        assert.isTrue(kept.continue)
        assert.include(kept.reason ?? '', 'Project checks failed before this turn could stop')
        const again = yield* kernel.invoke(agentStopCheck, { ...stop, stopHookActive: true }).pipe(withInvocation(agent('t4')))
        assert.isFalse(again.continue, 'a turn is kept going at most once')
        assert.deepStrictEqual(
          (yield* kernel.invoke(checksRuns, { threadId: 't4' })).map(run => [run.trigger, run.status]),
          [
            ['after-turn', 'failed'],
            ['after-turn', 'failed'],
          ],
        )

        const refused = yield* Effect.flip(kernel.invoke(finishTask, { threadId: 't4' }).pipe(withInvocation(agent('t4'))))
        assert.deepInclude(refused, { _tag: 'OperationDenied' })
        assert.include(JSON.stringify(refused), 'needs passing project checks')
        assert.isTrue((yield* kernel.invoke(finishTask, { threadId: 't4' })).finished, 'a person decides for themselves')

        yield* fs.writeFileString(`${root}/done`, '')
        const passed = yield* kernel.invoke(agentStopCheck, stop).pipe(withInvocation(agent('t4')))
        assert.isFalse(passed.continue)
        assert.isTrue((yield* kernel.invoke(finishTask, { threadId: 't4' }).pipe(withInvocation(agent('t4')))).finished)
      }),
    ),
  )

  it.live('the results card is contributed to timeline.card:checks.run as this package’s own Effect UI island (drawn in ui.effect.test.ts)', () =>
    withChecks({ checks: [sh('test', `printf '%s\\n' "$1"; exit 1`, {}, vitestFailure)] }, ({ kernel }) =>
      Effect.gen(function* () {
        const entries = yield* kernel.invoke(uiContributions, { slot: 'timeline.card:checks.run' })
        assert.deepStrictEqual(
          entries.map(entry => [entry.id, 'source' in entry ? entry.source : null]),
          [['project-checks.results-card', { _tag: 'Island', module: '@notrecode/project-checks/ui/results-card' }]],
        )
      }),
    ),
  )

  it.live(
    'a receipt id works by any unique prefix of at least 8 characters, and a short or shared one is refused with its candidates',
    () =>
      withChecks(
        { checks: [sh('test', 'echo ok')] },
        ({ kernel }) =>
          Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'prefix receipts' })
            const receipt = yield* kernel.invoke(checksRun, { threadId: thread.id })
            // Two random uuids practically never share eight characters, so the shared prefix is seeded from a real receipt.
            const sql = yield* SqlClient.SqlClient
            const firstId = 'aaaaaaaa-1111-4111-8111-111111111111'
            const secondId = 'aaaaaaaa-2222-4222-8222-222222222222'
            const json = (id: string) => JSON.stringify({ ...receipt, id })
            yield* sql`INSERT INTO project_check_runs (id, thread_id, started_at, run) VALUES (${firstId}, ${thread.id}, ${receipt.startedAt}, ${json(firstId)})`
            yield* sql`INSERT INTO project_check_runs (id, thread_id, started_at, run) VALUES (${secondId}, ${thread.id}, ${receipt.startedAt}, ${json(secondId)})`

            const short = yield* Effect.flip(kernel.invoke(checksGet, { runId: 'aaaa' }))
            assert.strictEqual(short._tag, 'CheckRunIdInvalid')
            if (short._tag === 'CheckRunIdInvalid') {
              assert.strictEqual(short.reason, 'too-short')
              assert.deepStrictEqual([...short.matches], [])
              assert.include(short.hint, 'at least the first 8 characters')
            }

            const ambiguous = yield* Effect.flip(kernel.invoke(checksGet, { runId: 'aaaaaaaa' }))
            assert.strictEqual(ambiguous._tag, 'CheckRunIdInvalid')
            if (ambiguous._tag === 'CheckRunIdInvalid') {
              assert.strictEqual(ambiguous.reason, 'ambiguous')
              assert.deepStrictEqual([...ambiguous.matches].sort(), [firstId, secondId].sort(), 'the refusal names every candidate')
              assert.include(ambiguous.hint, firstId)
              assert.include(ambiguous.hint, secondId)
            }

            const prefixed = yield* kernel.invoke(checksGet, { runId: 'aaaaaaaa-2' })
            assert.strictEqual(prefixed.id, secondId)
            assert.strictEqual((yield* kernel.invoke(checksGet, { runId: receipt.id })).id, receipt.id, 'the full id still works')

            const missing = yield* Effect.flip(kernel.invoke(checksGet, { runId: 'deadbeef' }))
            assert.strictEqual(missing._tag, 'CheckRunNotFound')
          }),
        threadsPlugin,
      ),
    // Spawns /bin/sh once; the other two receipts are seeded rows.
    10_000,
  )
})

describe('contracts', () => {
  it('says what done needs and keeps every input JSON-Schema encodable', () => {
    assert.deepStrictEqual(ChecksModel.done({ declared: [], run: null, currentRevision: null, threadId: null }).done, true)
    assert.strictEqual(ChecksModel.freshness(null, 'r1'), 'unknown')
    for (const operation of operations) {
      const document = Schema.toJsonSchemaDocument(operation.input)
      assert.isTrue(Schema.is(Schema.Record(Schema.String, Schema.Json))(document.schema), operation.id)
    }
    const decode = Schema.decodeUnknownExit(ProjectChecksOptions)
    assert.strictEqual(decode({ checks: [sh('test', 'true'), sh('test', 'false')] })._tag, 'Failure', 'check ids are unique')
    assert.strictEqual(decode({ checks: [sh('test', 'true')], afterTurn: 'verify' })._tag, 'Success')
  })

  it('decodes a receipt stored before diffs, excerpts and per-file results existed', () => {
    const stored = JSON.stringify({
      id: 'r1',
      threadId: null,
      root: '/repo',
      revision: null,
      trigger: 'manual',
      by: 'human:alice',
      startedAt: 0,
      durationMs: 0,
      status: 'failed',
      summary: '0/1 passed · Unit tests failed (exit 1)',
      results: [
        {
          checkId: 'test',
          label: 'Unit tests',
          status: 'failed',
          required: true,
          exitCode: 1,
          startedAt: 0,
          durationMs: 0,
          output: '',
          tests: {
            reporter: 'vitest',
            files: { passed: 0, failed: 1, skipped: 0, total: 1 },
            tests: { passed: 0, failed: 1, skipped: 0, total: 1 },
            failures: [{ file: 'src/x.test.ts', name: 'x', message: 'boom', location: null }],
          },
        },
      ],
    })
    const decoded = Schema.decodeUnknownSync(CheckRun)(JSON.parse(stored))
    assert.deepStrictEqual(decoded.results[0]?.tests?.failures[0], {
      file: 'src/x.test.ts',
      name: 'x',
      message: 'boom',
      location: null,
      diff: [],
      excerpt: [],
    })
    assert.deepStrictEqual(decoded.results[0]?.tests?.byFile, [])
  })
})
