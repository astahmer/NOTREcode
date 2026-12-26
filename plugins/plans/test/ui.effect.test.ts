import * as NodeServices from '@effect/platform-node/NodeServices'
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, FileSystem, Path } from 'effect'
import type { PlanDefinition, PlanDetail, PlanStepView, PlanSummary } from '../src/contracts.ts'
import { ActOnPlan, DraftPlan, LoadPlans, LoadThreads, PlansMessage, PlansNoDeps, ReadClock, StartPlan } from '../src/ui/plans.ts'
import { session } from './harness.ts'

/**
 * The Plans panel: the plans plugin declares a panel kind drawn by its own island, and the scenes drive the component:
 * the list, the open plan's steps, the gate a person answers, more rounds for a parked step, the cancel's second ask,
 * starting a plan from a thread's todos, and two panels that never share an open plan.
 */

describe('Plans panel kind', () => {
  it.live('the plans plugin contributes one panel kind, drawn by its own Effect UI island', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* session({
        home: path.join(yield* fs.makeTempDirectoryScoped(), 'plans.db'),
        use: Effect.gen(function* () {
          const entries = yield* (yield* Kernel).invoke(uiContributions, {})
          const panels = entries.flatMap(entry => (entry._tag === 'PanelKind' && entry.plugin === 'plans' ? [entry] : []))
          assert.deepStrictEqual(
            panels.map(panel => [panel.id, panel.title, panel.source._tag === 'Island' ? panel.source.module : panel.source._tag]),
            [['plans', 'Plans', '@notrecode/plans/ui/plans']],
          )
        }),
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const summary = (id: string, over: Partial<PlanSummary> = {}): PlanSummary => ({
  id,
  threadId: 't1',
  title: 'Ship the billing exporter',
  runId: `run-${id}`,
  owner: 'alice',
  createdBy: 'alice',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  state: 'running',
  currentStep: 'tests',
  steps: 3,
  ...over,
})

const step = (key: string, over: Partial<PlanStepView>): PlanStepView => ({
  key,
  title: null,
  condition: { _tag: 'Checks' },
  state: 'pending',
  rounds: 0,
  receiptId: null,
  rollback: null,
  decidedBy: null,
  roundTokens: null,
  ...over,
})

const definition: PlanDefinition = {
  title: 'Ship the billing exporter',
  steps: [
    { key: 'port', do: 'Port the exporter', condition: { _tag: 'Checks' } },
    { key: 'tests', do: 'Make the suite pass', condition: { _tag: 'Checks' } },
    { key: 'ship', condition: { _tag: 'Approval', reason: 'production' } },
  ],
}

/** One plan as `plans.get` answers it, with the run behind it in the state the scene needs. */
const detail = (id: string, run: Partial<PlanDetail['run']>, steps: ReadonlyArray<PlanStepView>): PlanDetail => ({
  plan: { id, threadId: 't1', title: 'Ship the billing exporter', runId: `run-${id}`, owner: 'alice', createdBy: 'alice', createdAt: 1, updatedAt: 2 },
  run: {
    runId: `run-${id}`,
    kind: 'plan.run',
    threadId: 't1',
    state: 'running',
    reason: null,
    pendingApproval: null,
    pendingWait: null,
    createdAt: 1,
    updatedAt: 2,
    input: {},
    output: null,
    pin: { identity: 'i', plugins: [] },
    activities: [],
    redrives: 0,
    ...run,
  },
  definition,
  steps: [...steps],
})

const atGate = detail('p-gate', { state: 'waitingApproval', pendingApproval: { key: 'plan.p-gate.ship', reason: 'Read the diff in #42 first.' } }, [
  step('port', { title: 'Port the exporter', state: 'done', rounds: 2 }),
  step('tests', { title: 'Make the suite pass', state: 'done', rounds: 1 }),
  step('ship', { title: 'Ship to production', condition: { _tag: 'Approval', reason: 'production', note: 'Read the diff in #42 first.' }, state: 'waiting' }),
])

const parked = detail(
  'p-park',
  { state: 'waiting', reason: 'step tests used its 20 rounds', pendingWait: { key: 'plan.extend', kind: 'event', until: null, event: 'plan.extend' } },
  [step('port', { state: 'done', rounds: 2 }), step('tests', { state: 'waiting', rounds: 20 }), step('ship', { condition: { _tag: 'Approval' } })],
)

/** The read of the plan opened by the nth press or action. */
const readOf = (id: string, asked: number) => Subscription.keyOf('plan', [id, 't1', asked])

const opened = (plan: PlanDetail) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PlansNoDeps, {})

    return s
      .resolve(LoadPlans, PlansMessage.Loaded({ rows: [summary(plan.plan.id, { state: plan.run.state })] }))
      .resolve(ReadClock, PlansMessage.Ticked({ now: 1_700_000_400_000 }))
      .click(Locator.attr('data-plan-open', plan.plan.id))
      .subscription(readOf(plan.plan.id, 1), PlansMessage.Opened({ detail: plan }))
  })

describe('Plans on Effect UI', () => {
  it.effect('scene: the list names each plan, its step, and what it waits on', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PlansNoDeps, {})
      s.resolve(
        LoadPlans,
        PlansMessage.Loaded({
          rows: [summary('p1', { state: 'waitingApproval', currentStep: 'ship' }), summary('p2', { state: 'completed', currentStep: null })],
        }),
      )
        .resolve(ReadClock, PlansMessage.Ticked({ now: 1_700_000_400_000 }))
        .expect(Locator.inside(Locator.attr('data-plan', 'p1'), Locator.text('Needs approval')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-plan', 'p1'), Locator.text('step ship · 3 steps')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-plan', 'p2'), Locator.text('Done')))
        .toExist()
    }),
  )

  it.effect('scene: a gate shows what to read, and Approve answers the waiting step', () =>
    Effect.gen(function* () {
      const s = yield* opened(atGate)
      s.expect(Locator.attr('data-plan-step', 'port'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-plan-gate', 'ship'), Locator.text('Read the diff in #42 first.')))
        .toExist()
        .expect(Locator.text('2 of 3 steps done'))
        .toExist()
        .click(Locator.attr('data-command', 'plans.approve'))
        .expectExact(ActOnPlan.make({ id: 'p-gate', action: 'approve', key: 'ship', text: '', rounds: 5 }))
        // The answer is the plan's new summary: the row takes it and the plan is read again.
        .resolve(ActOnPlan, PlansMessage.Acted({ summary: summary('p-gate', { state: 'completed', currentStep: null }) }))
        .subscription(readOf('p-gate', 2), PlansMessage.Opened({ detail: { ...atGate, run: { ...atGate.run, state: 'completed', pendingApproval: null } } }))
        .expect(Locator.attr('data-plan-gate', 'ship'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a gate after cut-off work shows the warning the approval carries, then what to read', () =>
    Effect.gen(function* () {
      const reason = 'The work before this approval was cut off and may be half done.\nRead the diff in #42 first.'
      const s = yield* opened({ ...atGate, run: { ...atGate.run, pendingApproval: { key: 'plan.p-gate.ship', reason } } })
      s.expect(Locator.inside(Locator.attr('data-plan-gate', 'ship'), Locator.text('The work before this approval was cut off and may be half done.')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-plan-gate', 'ship'), Locator.text('Read the diff in #42 first.')))
        .toExist()
    }),
  )

  it.effect('scene: Reject takes a comment before it answers', () =>
    Effect.gen(function* () {
      const s = yield* opened(atGate)
      s.click(Locator.attr('data-action', 'reject-plan-step'))
        .type(Locator.attr('id', 'plan-reject-reason'), 'The migration is missing')
        .click(Locator.attr('data-command', 'plans.reject'))
        .expectExact(ActOnPlan.make({ id: 'p-gate', action: 'reject', key: 'ship', text: 'The migration is missing', rounds: 5 }))
        // A refusal keeps the form and says why, in the operation's words.
        .resolve(ActOnPlan, PlansMessage.ActRefused({ message: 'only the plan owner may answer this gate' }))
        .expect(Locator.attr('id', 'plan-act-error'))
        .toHaveText('only the plan owner may answer this gate')
        .expect(Locator.attr('id', 'plan-reject-reason'))
        .toExist()
    }),
  )

  it.effect('scene: a parked step says why, and Give rounds needs a justification', () =>
    Effect.gen(function* () {
      const s = yield* opened(parked)
      s.expect(Locator.inside(Locator.attr('data-plan-parked', 'tests'), Locator.text('step tests used its 20 rounds')))
        .toExist()
        .click(Locator.attr('data-action', 'extend-plan'))
        .expect(Locator.attr('data-command', 'plans.extend'))
        .toBeDisabled()
        .type(Locator.attr('id', 'plan-extend-justification'), 'Two suites left; the flaky one is quarantined now')
        .click(Locator.attr('data-command', 'plans.extend'))
        .expectExact(ActOnPlan.make({ id: 'p-park', action: 'extend', key: 'tests', text: 'Two suites left; the flaky one is quarantined now', rounds: 5 }))
        .resolve(ActOnPlan, PlansMessage.ActRefused({ message: 'refused' }))
    }),
  )

  it.effect('scene: a step that waits for a person says for which action, and how it goes on', () =>
    Effect.gen(function* () {
      const reason = {
        label: 'Needs a person',
        detail: 'action 2 of step tests needs a person: web.revoke: only a person may',
        hint: 'Do it yourself, then continue.',
        attempt: null,
        attempts: null,
        retryNow: null,
      }
      const s = yield* opened({
        ...parked,
        run: { ...parked.run, reason: null, pendingWait: { key: 'w', kind: 'event', until: null, event: 'plan.extend', reason } },
      })
      const ask = Locator.attr('data-plan-parked', 'tests')
      s.expect(Locator.inside(ask, Locator.text(reason.detail)))
        .toExist()
        .expect(Locator.inside(ask, Locator.text(reason.hint)))
        .toExist()
    }),
  )

  it.effect('scene: Cancel asks once more, and Keep it closes the question', () =>
    Effect.gen(function* () {
      const s = yield* opened(parked)
      s.click(Locator.attr('data-action', 'cancel-plan'))
        .expect(Locator.attr('data-plan-cancel', 'p-park'))
        .toExist()
        .click(Locator.text('Keep it'))
        .expect(Locator.attr('data-plan-cancel', 'p-park'))
        .toBeAbsent()
        .click(Locator.attr('data-action', 'cancel-plan'))
        .click(Locator.attr('data-command', 'plans.cancel'))
        .expectExact(ActOnPlan.make({ id: 'p-park', action: 'cancel', key: 'tests', text: '', rounds: 5 }))
        .resolve(ActOnPlan, PlansMessage.ActRefused({ message: 'refused' }))
    }),
  )

  it.effect('scene: an empty panel starts a plan from a thread’s todos, showing the steps first', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PlansNoDeps, {})
      s.resolve(LoadPlans, PlansMessage.Loaded({ rows: [] }))
        .resolve(ReadClock, PlansMessage.Ticked({ now: 1_700_000_400_000 }))
        .click(Locator.attr('data-action', 'new-plan'))
        .resolve(LoadThreads, PlansMessage.ThreadsLoaded({ threads: [{ id: 't1', title: 'Billing exporter' }] }))
        .expectExact(DraftPlan.make({ threadId: 't1' }))
        .resolve(DraftPlan, PlansMessage.Drafted({ draft: definition }))
        .expect(Locator.inside(Locator.attr('data-plan-draft', 't1'), Locator.text('Port the exporter')))
        .toExist()
        .click(Locator.attr('data-command', 'plans.start'))
        .expectExact(StartPlan.make({ threadId: 't1' }))
        // The started plan is the list's newest row, opened at once.
        .resolve(StartPlan, PlansMessage.Started({ summary: summary('p-new') }))
        .subscription(readOf('p-new', 0), PlansMessage.Opened({ detail: detail('p-new', {}, [step('port', { state: 'running' })]) }))
        .expect(Locator.attr('data-plan', 'p-new'))
        .toExist()
    }),
  )

  it.effect('scene: a read that fails keeps the open plan and what the person typed, and the next read takes the reason away', () =>
    Effect.gen(function* () {
      const s = yield* opened(atGate)
      s.click(Locator.attr('data-action', 'reject-plan-step'))
        .type(Locator.attr('id', 'plan-reject-reason'), 'The migration is')
        .subscription(readOf('p-gate', 1), PlansMessage.ReadFailed({ message: 'the server did not answer within 15 seconds' }))
        .expect(Locator.attr('data-plan-detail', 'p-gate'))
        .toExist()
        .expect(Locator.attr('id', 'plans-error'))
        .toExist()
        .subscription(readOf('p-gate', 1), PlansMessage.Opened({ detail: atGate }))
        .expect(Locator.attr('id', 'plans-error'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'plan-reject-reason'))
        .toHaveValue('The migration is')
    }),
  )

  it.effect('scene: the row of the open plan takes the state its steps were read with', () =>
    Effect.gen(function* () {
      const s = yield* opened(atGate)
      s.subscription(readOf('p-gate', 1), PlansMessage.Opened({ detail: { ...atGate, run: { ...atGate.run, state: 'completed', pendingApproval: null } } }))
        .expect(Locator.attr('data-plan-state', 'completed'))
        .toExist()
    }),
  )

  it.effect('scene: two Plans panels keep their own open plan', () =>
    Effect.gen(function* () {
      const first = yield* opened(atGate)
      const second = yield* HtmlScene.make(PlansNoDeps, {})
      second
        .resolve(LoadPlans, PlansMessage.Loaded({ rows: [summary('p-gate', { state: 'waitingApproval' })] }))
        .resolve(ReadClock, PlansMessage.Ticked({ now: 1_700_000_400_000 }))
      first.expect(Locator.attr('data-plan-detail', 'p-gate')).toExist()
      second.expect(Locator.attr('data-plan-detail', 'p-gate')).toBeAbsent()
    }),
  )
})
