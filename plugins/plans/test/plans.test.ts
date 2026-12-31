import { ConditionProbes } from '../src/condition-probes.ts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { todosWrite } from '@notrecode/agent-plan/contracts'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { runsGet, runsKinds, runsList, runsStart } from '@notrecode/runs'
import { threadsCreate } from '@notrecode/threads/contracts'
import { runsSignal } from '@notrecode/runs'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type Condition,
  type PlanDefinition,
  plansApprove,
  plansCancel,
  plansExtend,
  plansGet,
  plansList,
  plansReject,
  plansResume,
  plansStart,
} from '../src/index.ts'
import { PlanRules } from '../src/index.ts'
import { agentIn, alice, session, untilApproval, untilParked, untilState } from './harness.ts'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'plans.db')
})

const step = (key: string, instruction: string, condition: Condition) => ({ key, title: instruction, do: instruction, condition })

/**
 * Two steps with no agent and no checks: an event, then a person. What parks here is the engine itself, so this plan is
 * the smallest one that exercises rounds, a `where`, an approval and a completion.
 */
const gated: PlanDefinition = {
  title: 'Land the effect upgrade',
  steps: [
    { key: 'ci', title: 'Wait for CI', condition: { _tag: 'Event', name: 'plan.ci', where: [{ path: 'data.conclusion', equals: 'success' }] } },
    { key: 'ship', title: 'Approve the landing', condition: { _tag: 'Approval', reason: 'production', note: 'CI is green on the upgrade branch' } },
  ],
}

/**
 * Each scenario boots one runtime on its own temporary home: a plan's journal and rows are real, never mocked. Booting
 * it (SQLite migrations, every built-in, then a durable run drained by the run worker) passes the 2 s default on a cold
 * module graph, so each scenario gets 20 s.
 */
const scenario = (
  title: string,
  body: (kernel: KernelShape) => Effect.Effect<void, unknown, Kernel | SqlClient.SqlClient | Scope.Scope>,
  off: ReadonlyArray<string> = [],
) =>
  it.effect(
    title,
    () =>
      Effect.gen(function* () {
        const filename = yield* databaseFile
        yield* session({
          home: filename,
          off,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* body(kernel)
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

const threadOf = (kernel: KernelShape, title: string) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))

describe('plans', () => {
  scenario('runs a plan as one durable run: each step parks on its own condition until that condition holds', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'land the upgrade')
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: gated }).pipe(withInvocation(alice))
      assert.deepInclude(started, { threadId: thread.id, title: gated.title, state: 'waiting', currentStep: 'ci', steps: 2 })

      const parked = yield* kernel.invoke(plansGet, { threadId: thread.id }).pipe(withInvocation(alice))
      assert.strictEqual(parked.phase, 'waiting')
      assert.deepStrictEqual(
        parked.steps.map(entry => [entry.key, entry.state, entry.condition, entry.rounds]),
        [
          ['ci', 'waiting', 'event', 1],
          ['ship', 'pending', 'approval', 0],
        ],
        'the plan waits on its first condition and the second step never started',
      )

      // An unrelated delivery is consumed and the wait re-arms: a plan is not done by any event that happens to arrive.
      yield* kernel.invoke(runsSignal, { event: 'plan.ci', runId: started.runId, data: { conclusion: 'failure' } }).pipe(withInvocation(alice))
      const unmatched = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.strictEqual(unmatched.phase, 'waiting')
      assert.strictEqual(unmatched.steps[0]?.state, 'waiting')
      assert.strictEqual(unmatched.steps[0]?.rounds, 1, 'an unrelated delivery re-arms the wait inside the same round')

      yield* kernel.invoke(runsSignal, { event: 'plan.ci', runId: started.runId, data: { conclusion: 'success' } }).pipe(withInvocation(alice))
      yield* untilApproval(started.runId)
      const gated2 = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        gated2.steps.map(entry => [entry.key, entry.state]),
        [
          ['ci', 'done'],
          ['ship', 'waiting'],
        ],
        'the event moved the plan off step 1 onto the person’s gate',
      )

      const approved = yield* kernel.invoke(plansApprove, { id: started.id, key: 'ship' }).pipe(withInvocation(alice))
      assert.isTrue(['running', 'completed'].includes(approved.state))
      yield* untilState(started.runId, 'completed')
      const complete = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.strictEqual(complete.phase, 'complete')
      assert.deepStrictEqual(
        complete.steps.map(entry => entry.state),
        ['done', 'done'],
      )

      const listed = yield* kernel.invoke(plansList, { threadId: thread.id }).pipe(withInvocation(alice))
      assert.deepInclude(listed[0], { id: started.id, state: 'completed', steps: 2, currentStep: null })
    }),
  )

  scenario('refuses an Approval step that names no reason, with the reasons it may name, and starts nothing', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'a gate nobody explained')
      const draft: PlanDefinition = {
        title: 'Deploy it',
        steps: [step('deploy', 'Deploy the build.', { _tag: 'Approval' })],
      }
      const refused = yield* Effect.flip(kernel.invoke(plansStart, { threadId: thread.id, plan: draft }).pipe(withInvocation(alice)))
      assert.strictEqual(refused._tag, 'PlansRefused')
      const hint = refused._tag === 'PlansRefused' ? refused.hint : ''
      for (const reason of ['destructive', 'production', 'money', 'secrets', 'permissions', 'requested-by-user']) assert.include(hint, reason)
      assert.lengthOf(yield* kernel.invoke(runsList, {}), 0, 'nothing was started, so nothing spends')
      assert.lengthOf(yield* kernel.invoke(plansList, { threadId: thread.id }).pipe(withInvocation(alice)), 0)
    }),
  )

  scenario('accepts an Approval step that names its reason', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'a gate with a reason')
      const draft: PlanDefinition = {
        title: 'Deploy it',
        steps: [step('deploy', 'Deploy the build to production.', { _tag: 'Approval', reason: 'production', by: ['bob'], note: 'the build is green' })],
      }
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: draft }).pipe(withInvocation(alice))
      assert.strictEqual(started.steps, 1)
    }),
  )

  scenario('promotes the thread’s open todos into one judged step each', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'todos to promote')
      yield* kernel
        .invoke(todosWrite, {
          threadId: thread.id,
          todos: [
            { content: 'Bump effect and its peers', status: 'completed' },
            { content: 'Run the suite and fix what breaks', status: 'in_progress' },
            { content: 'Land it with the receipt', status: 'pending' },
          ],
        })
        .pipe(withInvocation(alice))
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, stepsFrom: 'todos' }).pipe(withInvocation(alice))
      assert.strictEqual(started.steps, 2, 'the completed todo is left out')
      const detail = yield* kernel.invoke(plansGet, { threadId: thread.id }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        detail.plan?.steps.map(entry => [entry.key, entry.condition._tag]),
        [
          ['run-the-suite-and-fix-what-breaks-1', 'Judge'],
          ['land-it-with-the-receipt-2', 'Judge'],
        ],
      )
    }),
  )

  scenario('refuses a plan whose steps share a key', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'two steps, one key')
      const draft: PlanDefinition = {
        title: 'Twice the same step',
        steps: [step('fix', 'Fix it.', { _tag: 'Checks' }), step('fix', 'Fix it again.', { _tag: 'Checks' })],
      }
      const refused = yield* Effect.flip(kernel.invoke(plansStart, { threadId: thread.id, plan: draft }).pipe(withInvocation(alice)))
      assert.strictEqual(refused._tag, 'PlansRefused')
      assert.include(refused.message, 'share the key fix')
    }),
  )

  scenario('declares plans.start as the operation a remote caller needs to start the plan kind', kernel =>
    Effect.gen(function* () {
      const kinds = yield* kernel.invoke(runsKinds, {})
      const plan = kinds.find(kind => kind.kind === 'plan.run')
      assert.deepInclude(plan, { startOperation: 'plans.start' })
    }),
  )

  scenario('plans.approve says the plan waits on no person, and resume is a person’s decision', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'nothing to approve')
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: gated }).pipe(withInvocation(alice))
      const refused = yield* Effect.flip(kernel.invoke(plansApprove, { id: started.id }).pipe(withInvocation(alice)))
      assert.strictEqual(refused._tag, 'PlansRefused')
      assert.include(refused.message, 'waits on no person')

      const byAgent = yield* Effect.flip(kernel.invoke(plansResume, { id: started.id }).pipe(withInvocation(agentIn(thread.id))))
      assert.strictEqual(byAgent._tag, 'PlansRefused')
      assert.include(byAgent.message, 'only a person may resume')
      const relayed = yield* Effect.flip(
        kernel
          .invoke(plansResume, { id: started.id })
          .pipe(withInvocation({ participant: { id: 'bob', kind: 'human', onBehalfOf: { id: 'alice', kind: 'human' } }, scope: {}, correlationId: 'relayed' })),
      )
      assert.strictEqual(relayed._tag, 'PlansRefused')
      assert.include(relayed.message, 'only a person may resume', 'someone acting for a person is not that person')
    }),
  )

  scenario('plans.cancel ends a plan parked on a condition, and the plan reads back as cancelled', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'cancel it')
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: gated }).pipe(withInvocation(alice))
      assert.strictEqual(started.state, 'waiting')
      yield* untilState(started.runId, 'waiting')
      const cancelled = yield* kernel.invoke(plansCancel, { id: started.id, reason: 'wrong plan' }).pipe(withInvocation(alice))
      assert.strictEqual(cancelled.id, started.id)
      assert.strictEqual(cancelled.state, 'cancelled')
      const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.strictEqual(read.phase, 'cancelled')
      assert.deepStrictEqual(
        read.steps.map(entry => entry.state),
        ['failed', 'pending'],
      )
    }),
  )

  scenario('plans.reject parks the step instead of failing the plan, and plans.extend asks the person again', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'reject the gate')
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: gated }).pipe(withInvocation(alice))
      yield* kernel.invoke(runsSignal, { event: 'plan.ci', runId: started.runId, data: { conclusion: 'success' } }).pipe(withInvocation(alice))
      yield* untilApproval(started.runId)
      const rejected = yield* kernel.invoke(plansReject, { id: started.id, key: 'ship', reason: 'wrong version' }).pipe(withInvocation(alice))
      assert.isTrue(['waiting', 'running'].includes(rejected.state), 'a rejection parks the plan, it never fails it')
      yield* untilParked(started.runId)

      const parked = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        parked.steps.map(entry => entry.state),
        ['done', 'rejected'],
      )

      const agent = withInvocation(agentIn(thread.id))
      const request = { id: started.id, rounds: 1, justification: 'Try again' }
      const refused = yield* Effect.flip(kernel.invoke(plansExtend, request).pipe(agent))
      assert.strictEqual(refused._tag, 'PlansRefused')
      assert.include(refused.message, 'waits for a person')

      // Replaying the journal must use the sender recorded by runs, even if the payload claims otherwise.
      const data = { rounds: 1, justification: request.justification, by: 'alice', person: true }
      yield* kernel.invoke(runsSignal, { event: 'plan.extend', runId: started.runId, data }).pipe(agent)
      const held = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.strictEqual(held.steps[1]?.state, 'rejected')
      assert.strictEqual(held.steps[1]?.rounds, parked.steps[1]?.rounds)
      assert.strictEqual((yield* Effect.flip(kernel.invoke(plansExtend, request).pipe(agent)))._tag, 'PlansRefused')

      // A parked step waits for a person's decision, and the one command that continues it is plans.extend.
      yield* kernel
        .invoke(plansExtend, { id: started.id, rounds: 1, justification: 'The version is pinned now, ask the release owner again.' })
        .pipe(withInvocation(alice))
      yield* untilApproval(started.runId)
      const again = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.strictEqual(again.steps[1]?.state, 'waiting', 'the repair round asked the same person again')
      assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).pendingApproval?.key, `plan.${started.id}.ship.2`)

      yield* kernel.invoke(plansApprove, { id: started.id, key: 'ship' }).pipe(withInvocation(alice))
      yield* untilState(started.runId, 'completed')
      const complete = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.strictEqual(complete.phase, 'complete')
    }),
  )

  scenario('refuses a caller granted runs.start but not plans.start, so a device cannot start the plan kind', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'a plan a device may not start')
      const input = { planId: 'plan-1', definition: gated, runId: 'run-1', threadId: thread.id }
      const start = (runId: string) => kernel.invoke(runsStart, { kind: 'plan.run', input, runId, threadId: thread.id }).pipe(withInvocation(alice))
      const refused = yield* start('denied').pipe(Effect.provideService(CallerGrant, new Set([runsStart.id])), Effect.flip)
      assert.strictEqual(refused._tag, 'OperationDenied')
      if (refused._tag !== 'OperationDenied') return
      assert.include(refused.reason, 'plan.run')
      assert.include(refused.reason, plansStart.id, 'names the operation a caller needs')
      assert.deepStrictEqual(yield* kernel.invoke(runsList, {}), [], 'refused at admit: no run row was written')

      const granted = yield* kernel
        .invoke(plansStart, { threadId: thread.id, plan: gated })
        .pipe(withInvocation(alice), Effect.provideService(CallerGrant, new Set([runsStart.id, plansStart.id])))
      assert.strictEqual(granted.state, 'waiting', 'the granted caller started a plan that parked on its first condition')
    }),
  )

  // Multiplayer M6: a plan's gate binds like a tool call's: the approve names the digest of the gate it read.
  scenario('a gate approval binds to the gate the person read; one naming another is refused and changes nothing', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'a bound gate')
      const started = yield* kernel
        .invoke(plansStart, {
          threadId: thread.id,
          plan: { title: 'Ship', steps: [{ key: 'ship', title: 'Approve', condition: { _tag: 'Approval', reason: 'production' } }] },
        })
        .pipe(withInvocation(alice))
      yield* untilApproval(started.runId)
      const request = (yield* kernel.invoke(runsGet, { runId: started.runId })).pendingApproval?.request
      assert.strictEqual(request?.tool, 'plans.step', 'the wait names the gate it is for')

      const stale = yield* Effect.flip(kernel.invoke(plansApprove, { id: started.id, request: 'another-gate' }).pipe(withInvocation(alice)))
      assert.strictEqual(stale._tag, 'ApprovalChanged')
      assert.strictEqual((yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))).steps[0]?.state, 'waiting', 'nothing was recorded')

      yield* kernel.invoke(plansApprove, { id: started.id, request: request?.digest ?? '' }).pipe(withInvocation(alice))
      yield* untilState(started.runId, 'completed')
    }),
  )

  scenario('plans.get names a plan id that is too short to look one up', kernel =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(kernel.invoke(plansGet, { id: 'abc' }).pipe(withInvocation(alice)))
      assert.strictEqual(failure._tag, 'PlanIdInvalid')
      assert.strictEqual(failure._tag === 'PlanIdInvalid' ? failure.reason : '', 'too-short')
    }),
  )
})

describe('the approval rule', () => {
  const gate: Condition = { _tag: 'Approval', reason: 'production', by: ['bob'] }
  const approvers = PlanRules.approversOf({ owner: 'alice', step: { key: 'ship', condition: gate } })

  it('is the owner plus the participants the step names', () => {
    assert.deepStrictEqual([...approvers].sort(), ['alice', 'bob'])
  })

  it('refuses an agent, a stranger and whoever did the work', () => {
    const agent = PlanRules.mayApprove({ participant: { id: 'agent:default', kind: 'agent' }, owner: 'alice', approvers, workers: [] })
    assert.strictEqual(agent?.message, 'only a person may decide a plan approval (agent:default is agent)')
    const relayed = PlanRules.mayApprove({
      participant: { id: 'bob', kind: 'human', onBehalfOf: { id: 'alice', kind: 'human' } },
      owner: 'alice',
      approvers,
      workers: [],
    })
    assert.include(relayed?.message, 'only a person may decide a plan approval')
    const stranger = PlanRules.mayApprove({ participant: { id: 'carol', kind: 'human' }, owner: 'alice', approvers, workers: [] })
    assert.include(stranger?.message, 'carol is not an approver')
    const worker = PlanRules.mayApprove({ participant: { id: 'bob', kind: 'human' }, owner: 'alice', approvers, workers: ['bob'] })
    assert.include(worker?.message, 'did this step’s work and cannot approve it')
    assert.isNull(PlanRules.mayApprove({ participant: { id: 'bob', kind: 'human' }, owner: 'alice', approvers, workers: [] }))
  })

  it('needs no reason on a step that is not a gate', () => {
    const plan: PlanDefinition = { title: 'no gate', steps: [step('fix', 'Fix it.', { _tag: 'Checks' })] }
    assert.isNull(PlanRules.approvalRefusalOf(plan))
  })
})

scenario(
  'a missing judge cannot approve a step and names the switch',
  () =>
    Effect.gen(function* () {
      const result = yield* ConditionProbes.judge({ question: 'Done?', criteria: 'Verified', evidence: '', model: undefined, timeout: null })
      assert.strictEqual(result._tag, 'Unavailable')
      assert.include(result.reason, 'notre plugins enable decide')
    }),
  ['decide'],
)
