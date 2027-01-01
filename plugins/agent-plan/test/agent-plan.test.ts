import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { approvalCycleSteps } from '@notrecode/runtime-contracts/approvals'
import { uiContextCards } from '@notrecode/runtime-contracts/context-cards'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import type { PlanItem } from '../src/contracts.ts'
import { agentPlanPlugin, todosGet, todosWrite } from '../src/index.ts'
import { PlanProgress, type PlanWrite } from '../src/progress.ts'

const { elapsed, label, lineage, progress } = PlanProgress

const item = (content: string, status: PlanItem['status']): PlanItem => ({ content, status })
const write = (time: number, ...todos: ReadonlyArray<PlanItem>): PlanWrite => ({ time, todos })
const inThread = (thread: string): Invocation => ({ participant: { id: 'agent:coder', kind: 'agent' }, scope: { thread }, correlationId: thread })

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'plan.db')
})

/** The `tools.exposed` base the mcp plugin provides, so the exposure marks load without it. */
const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('plan progress (ported from @dshfiles/agent-plan)', () => {
  it('times each step from the writes that started and finished it and points at the active step', () => {
    const writes = [write(1_000, item('a', 'in_progress'), item('b', 'pending')), write(4_000, item('a', 'completed'), item('b', 'in_progress'))]
    const plan = progress(writes[1]?.todos ?? [], writes)
    assert.deepStrictEqual(plan.steps[0], { content: 'a', status: 'completed', startedAt: 1_000, completedAt: 4_000 })
    assert.deepStrictEqual(plan.steps[1], { content: 'b', status: 'in_progress', startedAt: 4_000, completedAt: null })
    assert.strictEqual(plan.current, 2)
    assert.strictEqual(label(plan), 'Step 2 of 2')
    assert.strictEqual(elapsed(plan.steps[1] ?? plan.steps[0]!, 10_000), 6_000)
  })

  it('times a step that jumped straight to completed from the write before and reports a finished plan', () => {
    const writes = [write(1_000, item('a', 'pending')), write(3_000, item('a', 'completed'))]
    const plan = progress(writes[1]?.todos ?? [], writes)
    assert.deepStrictEqual(plan.steps[0], { content: 'a', status: 'completed', startedAt: 1_000, completedAt: 3_000 })
    assert.isTrue(plan.done)
    assert.strictEqual(label(plan), '1 of 1 done')
    assert.strictEqual(label(progress([], [])), 'No plan')
  })

  it('follows a plan back across rewrites until an unrelated or restarted one', () => {
    const writes = [
      write(1, item('old', 'completed')),
      write(2, item('a', 'in_progress'), item('b', 'pending')),
      write(3, item('a', 'completed'), item('b', 'in_progress')),
      write(4, item('a', 'completed'), item('b', 'completed'), item('c', 'pending')),
    ]
    assert.deepStrictEqual(
      lineage(writes, 3).map(entry => entry.time),
      [2, 3, 4],
    )
    // The same plan started over (a step moves back to pending) starts fresh.
    const restarted = [...writes, write(5, item('a', 'pending'), item('b', 'pending'))]
    assert.deepStrictEqual(
      lineage(restarted, 4).map(entry => entry.time),
      [5],
    )
  })
})

describe('todos operations', () => {
  it.effect('records the calling thread’s plan with timing from the clock, keeps threads apart and survives a restart', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* TestClock.setTime(10_000)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([agentPlanPlugin()])
        const first = yield* kernel
          .invoke(todosWrite, { todos: [item('Read the code', 'in_progress'), item('Fix the bug', 'pending')] })
          .pipe(withInvocation(inThread('t1')))
        assert.deepInclude(first, { threadId: 't1', writes: 1, label: 'Step 1 of 2', current: 1, done: false })
        yield* TestClock.setTime(25_000)
        const second = yield* kernel
          .invoke(todosWrite, { todos: [item('Read the code', 'completed'), item('Fix the bug', 'in_progress')] })
          .pipe(withInvocation(inThread('t1')))
        assert.deepStrictEqual(
          second.steps.map(step => [step.content, step.status, step.elapsedMs]),
          [
            ['Read the code', 'completed', 15_000],
            ['Fix the bug', 'in_progress', 0],
          ],
        )
        assert.deepInclude(yield* kernel.invoke(todosGet, { threadId: 't2' }), { writes: 0, label: 'No plan', steps: [] })
        const noThread = yield* Effect.flip(kernel.invoke(todosGet, {}))
        assert.strictEqual(noThread._tag, 'NoThread')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))

      yield* TestClock.setTime(40_000)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([agentPlanPlugin()])
        const reread = yield* kernel.invoke(todosGet, { threadId: 't1' })
        assert.deepInclude(reread, { writes: 2, label: 'Step 2 of 2', updatedAt: 25_000 })
        assert.strictEqual(reread.steps[1]?.elapsedMs, 15_000, 'a running step counts up to now')
        const untimed = yield* makeKernel([agentPlanPlugin({ stepTiming: false })])
        assert.deepStrictEqual(
          (yield* untimed.invoke(todosGet, { threadId: 't1' })).steps.map(step => step.elapsedMs),
          [null, null],
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses an empty step or a plan over the step limit at the boundary', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([agentPlanPlugin()])
        const empty = yield* Effect.flip(kernel.invokeEncoded(todosWrite.id, { threadId: 't1', todos: [{ content: '  ', status: 'pending' }] }))
        assert.strictEqual(empty._tag, 'InvalidInput')
        const tooMany = Array.from({ length: 51 }, (_, index) => ({ content: `step ${String(index)}`, status: 'pending' }))
        assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded(todosWrite.id, { threadId: 't1', todos: tooMany })))._tag, 'InvalidInput')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('keeps every input JSON-Schema encodable, so agents and MCP get the operations as tools', () => {
    for (const operation of [todosWrite, todosGet]) {
      const document = Schema.toJsonSchemaDocument(operation.input)
      assert.isTrue(Schema.is(Schema.Record(Schema.String, Schema.Json))(document.schema), operation.id)
    }
  })
})

describe('pinned step (Effect UI island in the thread header, drawn in apps/web/test/agent-plan-chip.effect.test.ts)', () => {
  it.live('is contributed to thread.composer.dock as an Effect UI island, and not at all when the setting is off', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const entries = yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), agentPlanPlugin()])
        return yield* kernel.invoke(uiContributions, {})
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      // The chip's code loads from the plugin's own `./ui/plan` export when the header first draws it, never with the
      // page: a `Module` here would be the v1 folder this replaced (plans/17 DC5).
      assert.deepNestedInclude(
        entries.find(entry => entry.id === 'agent-plan.pinned-step'),
        {
          plugin: 'agent-plan',
          slot: 'thread.composer.dock',
          'source._tag': 'Island',
          'source.module': '@notrecode/agent-plan/ui/plan',
        },
      )
      const off = yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), agentPlanPlugin({ pinnedStep: false })])
        return yield* kernel.invoke(uiContributions, {})
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      assert.deepStrictEqual(
        off.filter(entry => entry.plugin === 'agent-plan').map(entry => entry.id),
        ['agent-plan.view.todos.write', 'agent-plan.plan-card', 'plan'],
        'pinnedStep: false contributes no pinned step (the plan tool keeps its timeline row and its transcript card, the context column its card)',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("puts the plan's progress at the start of the top bar (thread.header.lead) only when progressChip is on", () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const entries = yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), agentPlanPlugin({ progressChip: true })])
        return yield* kernel.invoke(uiContributions, { slot: 'thread.header.lead' })
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      assert.deepNestedInclude(
        entries.find(entry => entry.id === 'agent-plan.progress'),
        { plugin: 'agent-plan', slot: 'thread.header.lead', rank: 100, 'source._tag': 'Island', 'source.module': '@notrecode/agent-plan/ui/plan-progress' },
      )
      const off = yield* Effect.gen(function* () {
        // The default: the plan step left the header for the context column (owner rounds 38 and 39).
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), agentPlanPlugin({ pinnedStep: false })])
        return yield* kernel.invoke(uiContributions, {})
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      assert.deepStrictEqual(
        off.filter(entry => entry.plugin === 'agent-plan').map(entry => entry._tag),
        ['ToolView', 'SlotItem', 'ContextCard'],
        'both chips off: the plan tool keeps its timeline row, its transcript card and the context column its card',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('the context column (owner round 39)', () => {
  it.effect("shows the plan's current step as a card while a step is to do, and counts the steps done since the viewer last looked", () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), agentPlanPlugin()])
        assert.deepStrictEqual(yield* kernel.invoke(uiContextCards, { threadId: 't1' }), [], 'no plan: no card')
        yield* TestClock.setTime(10_000)
        yield* kernel.invoke(todosWrite, { threadId: 't1', todos: [item('Read the code', 'in_progress'), item('Fix the bug', 'pending')] })
        yield* TestClock.setTime(20_000)
        yield* kernel.invoke(todosWrite, { threadId: 't1', todos: [item('Read the code', 'completed'), item('Fix the bug', 'in_progress')] })
        const [card] = yield* kernel.invoke(uiContextCards, { threadId: 't1', since: 15_000 })
        assert.strictEqual(card?.id, 'agent-plan.plan')
        assert.strictEqual(card?.summary, 'Step 2 of 2')
        assert.strictEqual(card?.delta, '1 done since you looked')
        assert.deepStrictEqual(
          card?.rows.map(row => [row.label, row.state]),
          [
            ['Read the code', 'completed'],
            ['Fix the bug', 'in_progress'],
          ],
        )
        yield* kernel.invoke(todosWrite, { threadId: 't1', todos: [item('Read the code', 'completed'), item('Fix the bug', 'completed')] })
        assert.deepStrictEqual(yield* kernel.invoke(uiContextCards, { threadId: 't1' }), [], 'a finished plan leaves the column')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('the approval cycle plan step', () => {
  const base = definePlugin({
    id: 'cycle-steps-base',
    version: '1.0.0',
    operations: [approvalCycleSteps],
    setup: Effect.succeed([contribute(approvalCycleSteps).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
  })

  it.live('agent-plan contributes the plan step; without it the cycle has no plan step', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const withPlan = yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([base, agentPlanPlugin()])
        return yield* kernel.invoke(approvalCycleSteps, {})
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      assert.deepStrictEqual(withPlan, [
        {
          id: 'plan',
          title: 'Plan',
          description: 'Read-only: the agent reads and writes a plan, changing nothing until the plan is approved.',
          enter: { operation: 'agent.mode', input: { threadId: '{threadId}', mode: 'plan' } },
          leave: { operation: 'agent.mode', input: { threadId: '{threadId}', mode: 'build' } },
        },
      ])
      const without = yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([base])
        return yield* kernel.invoke(approvalCycleSteps, {})
      })
      assert.deepStrictEqual(without, [], 'a kernel without agent-plan contributes no plan step')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
