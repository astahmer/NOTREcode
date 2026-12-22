import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { accountsAdd, accountsObserveRateLimits, aiAccountsPlugin } from '@notrecode/ai-accounts'
import { makeApprovalIssuer, withApproval } from '@notrecode/kernel/approval'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { envSecrets } from '@notrecode/models'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { Budget, budgetsList, budgetsPlugin, budgetsRemove, budgetsSet, budgetsStatus } from '../src/index.ts'
import { BudgetWindows } from '../src/windows.ts'

const echo = defineOperation({
  id: 'echo.run',
  kind: 'mutation',
  description: 'Echoes its text. Runs only when the user asked.',
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.String,
})
const echoPlugin = definePlugin({
  id: 'echo',
  version: '1.0.0',
  operations: [echo],
  setup: Effect.succeed([contribute(echo).impl({ name: 'echo', run: input => Effect.succeed(input.text) })]),
})

const asAgent = withInvocation(agent('agent:builder', { scope: { thread: 'th-1' }, correlationId: 'turn-1' }))

const missingCli = {
  claude: { binary: '/nonexistent/claude' },
  codex: { binary: '/nonexistent/codex' },
  opencode: { binary: '/nonexistent/opencode' },
  copilot: { binary: '/nonexistent/copilot' },
}

/** A kernel over the SQLite file under `root`, with ai-accounts (no CLI ever runs) and the budgets guard on `echo.run`. */
const kernelAt = (root: string, budgets: ReadonlyArray<Budget>, options: { readonly approvalIssuer?: ReturnType<typeof makeApprovalIssuer> } = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const services = yield* Layer.build(
      Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'budgets.db') }), envSecrets, memoryUsageStore),
    )
    return yield* makeKernel(
      [
        aiAccountsPlugin({ profilesRoot: path.join(root, 'profiles'), cli: missingCli }),
        usagePlugin,
        echoPlugin,
        budgetsPlugin({ operations: ['echo.run'], budgets }),
      ],
      options.approvalIssuer === undefined ? {} : { approvalIssuer: options.approvalIssuer },
    ).pipe(Effect.provideContext(services))
  }).pipe(Effect.provide(NodeServices.layer))

/** A kernel over a fresh SQLite file, with ai-accounts (no CLI ever runs) and the budgets guard on `echo.run`. */
const kernelWith = (budgets: ReadonlyArray<Budget>, options: { readonly approvalIssuer?: ReturnType<typeof makeApprovalIssuer> } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-unit-' })
    return yield* kernelAt(root, budgets, options)
  }).pipe(Effect.provide(NodeServices.layer))

/** A fresh directory deleted with the test's scope, with Node's filesystem supplied to read it. */
const scratchRoot = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.makeTempDirectoryScoped({ prefix })
  }).pipe(Effect.provide(NodeServices.layer))

const decode = Schema.decodeUnknownResult(Budget)

describe('budget definitions', () => {
  it('rejects combinations that cannot mean anything, saying what to change', () => {
    const base = { id: 'b', scope: 'thread', metric: 'costMicros', window: 'day', limit: 10 }
    const problems = [
      [{ ...base, window: 'rolling' }, 'a rolling window needs rollingMinutes'],
      [{ ...base, metric: 'wallMillis' }, 'wallMillis counts the elapsed time of a run tree'],
      [{ ...base, window: 'run' }, 'window "run" counts per run tree'],
      [{ ...base, metric: 'quotaPercent' }, 'quotaPercent needs the account'],
      [{ ...base, metric: 'quotaShare', account: 'cc-a', window: 'total' }, 'quotaShare needs from'],
      [{ ...base, metric: 'quotaShare', window: 'total', from: 1_000 }, 'quotaShare needs the account'],
      [{ ...base, metric: 'calls', windows: 2, from: 1_000 }, 'windows only applies'],
      [{ ...base, metric: 'calls', windows: 0, from: 1_000 }, 'between 1 and 52'],
      [{ ...base, metric: 'calls', account: 'cc-a' }, 'account and quotaWindow only apply to metric "quotaPercent" or "quotaShare"'],
      [{ ...base, scope: 'installation', subject: 'x' }, 'an installation budget has no subject'],
      [{ ...base, id: 'Has Spaces' }, 'a budget id is lowercase'],
      [{ ...base, from: 2_000, until: 1_000 }, 'from must come before until'],
    ] as const
    for (const [input, message] of problems) {
      const result = decode(input)
      assert.isTrue(result._tag === 'Failure', JSON.stringify(input))
      assert.include(result._tag === 'Failure' ? result.failure.message : '', message)
    }
    assert.strictEqual(decode({ ...base, window: 'rolling', rollingMinutes: 30 })._tag, 'Success')
    assert.strictEqual(decode({ id: 'w', scope: 'run', metric: 'wallMillis', window: 'run', limit: 60_000 })._tag, 'Success')
    // A share rule over two windows: account, window and from, the window current at from counting as the first.
    assert.strictEqual(
      decode({
        id: 'w',
        scope: 'installation',
        metric: 'quotaShare',
        window: 'total',
        account: 'cc-a',
        quotaWindow: 'weekly',
        limit: 20,
        from: 1_000,
        windows: 2,
      })._tag,
      'Success',
    )
  })

  it('calendar windows are UTC; weeks start on Monday', () => {
    const wednesday = Date.UTC(2026, 10, 25, 15, 30)
    const budget = (window: 'day' | 'week' | 'month') => ({ id: 'b', scope: 'installation' as const, metric: 'calls' as const, window, limit: 1 })
    assert.deepStrictEqual(BudgetWindows.at(budget('day'), wednesday), {
      start: Date.UTC(2026, 10, 25),
      end: Date.UTC(2026, 10, 26),
      bucket: Date.UTC(2026, 10, 25),
    })
    assert.strictEqual(BudgetWindows.at(budget('week'), wednesday).start, Date.UTC(2026, 10, 23))
    assert.strictEqual(BudgetWindows.at(budget('month'), wednesday).end, Date.UTC(2026, 11, 1))
  })

  it.live(
    'only a person changes budgets; a config budget is listed, shadowed by a stored one, and not removable',
    () =>
      Effect.gen(function* () {
        const kernel = yield* kernelWith([{ id: 'daily', scope: 'installation', metric: 'calls', window: 'day', limit: 10 }])
        const raise = kernel.invoke(budgetsSet, { budget: { id: 'daily', scope: 'installation', metric: 'calls', window: 'day', limit: 20 } })
        const refused = yield* Effect.flip(raise.pipe(asAgent))
        assert.strictEqual(refused._tag, 'BudgetsRefused')
        assert.include(refused._tag === 'BudgetsRefused' ? refused.hint : '', 'Ask the user')

        const set = yield* raise
        assert.strictEqual(set.previous?.source, 'config')
        assert.deepStrictEqual(
          (yield* kernel.invoke(budgetsList, {})).map(entry => [entry.budget.id, entry.source, entry.budget.limit]),
          [['daily', 'stored', 20]],
        )
        yield* kernel.invoke(budgetsRemove, { id: 'daily', confirm: true })
        const back = yield* kernel.invoke(budgetsList, {})
        assert.deepStrictEqual(
          back.map(entry => [entry.source, entry.budget.limit]),
          [['config', 10]],
        )
        const configOnly = yield* Effect.flip(kernel.invoke(budgetsRemove, { id: 'daily', confirm: true }))
        assert.strictEqual(configOnly._tag, 'BudgetsRefused')
      }).pipe(Effect.scoped),
    // Opens a SQLite file and migrates two plugins.
    5_000,
  )

  it.live(
    'a subscription quota budget reads the windows ai-accounts observed and refuses once the plan window passes its limit',
    () =>
      Effect.gen(function* () {
        const kernel = yield* kernelWith([
          { id: 'claude-plan', scope: 'installation', metric: 'quotaPercent', window: 'total', account: 'cc-a', quotaWindow: 'session', limit: 90 },
        ])
        yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
        assert.strictEqual(yield* kernel.invoke(echo, { text: 'fresh' }), 'fresh')

        yield* kernel.invoke(accountsObserveRateLimits, { account: 'cc-a', windows: [{ id: 'five_hour', usedPercent: 85, resetsAt: null, status: 'warning' }] })
        const [warning] = yield* kernel.invoke(budgetsStatus, {})
        assert.deepInclude(warning, { id: 'claude-plan', spent: 85, limit: 90, percent: 94, state: 'alert', subject: null })
        assert.strictEqual(yield* kernel.invoke(echo, { text: 'still under' }), 'still under')

        yield* kernel.invoke(accountsObserveRateLimits, { account: 'cc-a', windows: [{ id: 'five_hour', usedPercent: 92, resetsAt: null, status: 'warning' }] })
        const refused = yield* Effect.flip(kernel.invoke(echo, { text: 'over' }))
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'budget claude-plan (installation): 92% of 90% spent')
      }).pipe(Effect.scoped),
    5_000,
  )

  it.live(
    'a dated rule holds a subscription reserve only between from and until, so several dated rules combine into a schedule',
    () =>
      Effect.gen(function* () {
        // Fixed dates around any run of this test: 1970 is over, 2100 has not come.
        const past = 1_000_000
        const future = 4_102_444_800_000
        // Keep 10 % of the weekly window until a date to come, then use it all; an expired rule and a rule that has not
        // started hold nothing.
        const kernel = yield* kernelWith([
          {
            id: 'reserve',
            scope: 'installation',
            metric: 'quotaPercent',
            window: 'total',
            account: 'cc-a',
            quotaWindow: 'weekly',
            limit: 90,
            until: future,
          },
          {
            id: 'expired',
            scope: 'installation',
            metric: 'quotaPercent',
            window: 'total',
            account: 'cc-a',
            quotaWindow: 'weekly',
            limit: 10,
            until: past,
          },
          { id: 'later', scope: 'installation', metric: 'quotaPercent', window: 'total', account: 'cc-a', quotaWindow: 'weekly', limit: 10, from: future },
        ])
        yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
        yield* kernel.invoke(accountsObserveRateLimits, { account: 'cc-a', windows: [{ id: 'seven_day', usedPercent: 50, resetsAt: null, status: 'allowed' }] })
        assert.strictEqual(yield* kernel.invoke(echo, { text: 'under the reserve' }), 'under the reserve', 'expired and later rules hold nothing')
        assert.deepStrictEqual(
          (yield* kernel.invoke(budgetsStatus, {})).map(status => status.id),
          ['reserve'],
          'only the rule in its period is enforced',
        )
        yield* kernel.invoke(accountsObserveRateLimits, { account: 'cc-a', windows: [{ id: 'seven_day', usedPercent: 92, resetsAt: null, status: 'warning' }] })
        const refused = yield* Effect.flip(kernel.invoke(echo, { text: 'into the reserve' }))
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'budget reserve (installation)')
      }).pipe(Effect.scoped),
    5_000,
  )

  it.live(
    'onExceed ask holds the call for a person: it asks without a grant, and an issued grant admits it',
    () =>
      Effect.gen(function* () {
        const issuer = makeApprovalIssuer()
        const kernel = yield* kernelWith([{ id: 'ask-over', scope: 'installation', metric: 'calls', window: 'day', limit: 0, onExceed: 'ask' }], {
          approvalIssuer: issuer,
        })
        const asked = yield* Effect.flip(kernel.invoke(echo, { text: 'held' }))
        assert.strictEqual(asked._tag, 'ApprovalRequired', 'onExceed ask parks the call instead of denying it')
        assert.include(asked._tag === 'ApprovalRequired' ? asked.reason : '', 'budget ask-over (installation)')

        // A person approves this exact call: the kernel's own issuer mints the grant, so the call runs.
        const grant = issuer.issue({ operationId: echo.id, input: { text: 'held' }, by: 'human:alice' })
        assert.strictEqual(yield* kernel.invoke(echo, { text: 'held' }).pipe(withApproval(grant)), 'held')
      }).pipe(Effect.scoped),
    5_000,
  )

  it.live(
    'a quotaShare rule counts a window since from, carries the spent share across a reset, and stores the baseline',
    () =>
      Effect.gen(function* () {
        // Fixed readings in 2100: ai-accounts keeps a window only while its resetsAt is in the future, so a reset is a
        // reading whose resetsAt moved a week later, never the clock.
        const R1 = 4_102_444_800_000
        const R2 = R1 + 7 * 86_400_000
        const root = yield* scratchRoot('notrecode-budgets-share-')
        const share: Budget = {
          id: 'share',
          scope: 'installation',
          metric: 'quotaShare',
          window: 'total',
          account: 'cc-a',
          quotaWindow: 'weekly',
          limit: 20,
          from: 1_000_000,
        }
        const kernel = yield* kernelAt(root, [share])
        yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
        const status = () => Effect.map(kernel.invoke(budgetsStatus, {}), statuses => statuses[0])
        const observe = (usedPercent: number, resetsAt: number) =>
          kernel.invoke(accountsObserveRateLimits, { account: 'cc-a', windows: [{ id: 'seven_day', usedPercent, resetsAt, status: 'allowed' }] })

        // No reading ever: nothing is known about the share, and the provider's own limit still holds the account.
        assert.deepInclude(yield* status(), { id: 'share', spent: 0, remaining: 20, state: 'unknown' })
        assert.strictEqual(yield* kernel.invoke(echo, { text: 'fresh' }), 'fresh')

        // The first reading is the baseline: 40 % is where the share starts counting.
        yield* observe(40, R1)
        assert.deepInclude(yield* status(), { spent: 0, state: 'ok' })
        yield* observe(52, R1)
        assert.deepInclude(yield* status(), { spent: 12, percent: 60 })
        yield* observe(61, R1)
        const refused = yield* Effect.flip(kernel.invoke(echo, { text: 'over' }))
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'budget share (installation): 21% of 20%')

        // A reset: the 21 points carry, and the new window counts from its own first reading.
        yield* observe(3, R2)
        assert.deepInclude(yield* status(), { spent: 21 })
        assert.strictEqual((yield* Effect.flip(kernel.invoke(echo, { text: 'over again' })))._tag, 'OperationDenied')

        // A second kernel on the same database file: the baseline is stored, not in memory.
        const restarted = yield* kernelAt(root, [share])
        const after = yield* restarted.invoke(budgetsStatus, {})
        assert.deepInclude(after[0], { id: 'share', spent: 21 })
      }).pipe(Effect.scoped),
    // Two kernels over one SQLite file, one migration each, and five quota readings.
    10_000,
  )

  it.live(
    'windows N ends a quota rule at its Nth reset: the window current at from counts as the first',
    () =>
      Effect.gen(function* () {
        const R1 = 4_102_444_800_000
        const hour = 3_600_000
        const kernel = yield* kernelWith([
          {
            id: 'next-two',
            scope: 'installation',
            metric: 'quotaPercent',
            window: 'total',
            account: 'cc-a',
            quotaWindow: 'session',
            limit: 50,
            windows: 2,
            from: 1_000_000,
          },
        ])
        yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
        const observe = (usedPercent: number, resetsAt: number) =>
          kernel.invoke(accountsObserveRateLimits, { account: 'cc-a', windows: [{ id: 'five_hour', usedPercent, resetsAt, status: 'allowed' }] })
        const status = () => Effect.map(kernel.invoke(budgetsStatus, {}), statuses => statuses[0])

        // The first window counts, and it has not ended yet: the rule holds at 60 % of its 50 % limit.
        yield* observe(60, R1)
        assert.deepInclude(yield* status(), { id: 'next-two', until: null, windows: { seen: 0, of: 2 } })
        assert.strictEqual((yield* Effect.flip(kernel.invoke(echo, { text: 'over' })))._tag, 'OperationDenied')

        // One reset: the second window is the last, so its end (the next reset) becomes the rule's `until`.
        yield* observe(10, R1 + 5 * hour)
        assert.deepInclude(yield* status(), { until: R1 + 5 * hour, windows: { seen: 1, of: 2 } })
        assert.strictEqual(yield* kernel.invoke(echo, { text: 'second window' }), 'second window')

        // The second reset: the two windows the rule covered are spent, so it stops holding and leaves the status.
        yield* observe(70, R1 + 10 * hour)
        assert.deepStrictEqual(yield* kernel.invoke(budgetsStatus, {}), [])
        assert.strictEqual(yield* kernel.invoke(echo, { text: 'after the second reset' }), 'after the second reset')
      }).pipe(Effect.scoped),
    // Three quota readings in one kernel.
    10_000,
  )

  it.live(
    'windows 1 knows its end from the first reading',
    () =>
      Effect.gen(function* () {
        const R1 = 4_102_444_800_000
        const kernel = yield* kernelWith([
          {
            id: 'next-one',
            scope: 'installation',
            metric: 'quotaPercent',
            window: 'total',
            account: 'cc-a',
            quotaWindow: 'session',
            limit: 50,
            windows: 1,
            from: 1_000_000,
          },
        ])
        yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
        yield* kernel.invoke(accountsObserveRateLimits, { account: 'cc-a', windows: [{ id: 'five_hour', usedPercent: 60, resetsAt: R1, status: 'allowed' }] })
        const [found] = yield* kernel.invoke(budgetsStatus, {})
        assert.deepInclude(found, { id: 'next-one', until: R1, windows: { seen: 0, of: 1 } })
      }).pipe(Effect.scoped),
    5_000,
  )
})
