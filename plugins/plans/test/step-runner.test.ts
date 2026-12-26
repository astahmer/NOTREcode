import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import type { CheckDefinition } from '@notrecode/project-checks/contracts'
import { runsCancel, runsGet, runsList, runsSignal } from '@notrecode/runs'
import { checksRuns } from '@notrecode/project-checks/contracts'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Option, Path, Queue, Ref, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { type PlanDefinition, plansCancel, plansGet, plansStart } from '../src/index.ts'
import { planRunKind } from '../src/contracts.ts'
import { alice, holdingTurns, session, spendingTurns, type TurnCounter, turnCounter, untilParked, untilState } from './harness.ts'

/**
 * The step engine on its own: a round is one attempt, a condition decides it, and a step that cannot go on parks on
 * `plan.extend` instead of failing the plan — never a second state machine, always the run's own journal. What a
 * condition *passes* on is proved end to end on a real installation in `verification/acceptance/test/14-plan-steps.test.ts`, where a
 * project has a workspace and a scripted model answers a judge; this suite proves the engine's own decisions.
 */

/** A scratch directory with the plans database beside it. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()

  return { root, home: path.join(root, 'plans.db') }
})

/**
 * A round's turn goes to a turn counter, not a model: the engine's decisions are what this suite proves. `realLoop`
 * keeps the native agent loop with no model configured, so a round's turn is refused as it is on a thread nobody
 * picked a model for.
 */
const scenario = (
  title: string,
  body: (kernel: KernelShape, agent: TurnCounter | undefined) => Effect.Effect<void, unknown, Kernel | SqlClient.SqlClient | Scope.Scope>,
  checks?: ReadonlyArray<CheckDefinition>,
  options: { readonly realLoop?: boolean; readonly holding?: boolean; readonly spendMicros?: number } = {},
) =>
  // A held turn is waited on with real time: the test clock never ends a wait that bounds a hang.
  (options.holding === true ? it.live : it.effect)(
    title,
    () =>
      Effect.gen(function* () {
        const { root, home } = yield* scratch
        const counter =
          options.realLoop === true
            ? undefined
            : yield* options.holding === true ? holdingTurns : options.spendMicros === undefined ? turnCounter : spendingTurns(options.spendMicros)
        const use = Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* body(kernel, counter)
        })
        const agent = counter === undefined ? {} : { agent: counter }
        const asked = checks === undefined ? { home, use, ...agent } : { home, use, ...agent, checks: { root, definitions: checks } }
        yield* session(asked)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

const threadOf = (kernel: KernelShape, title: string) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))

/** The run behind a thread's plan, for a plan whose `plans.start` is still driving it (the plan row is written after). */
const planRunOf = (kernel: KernelShape, threadId: string) =>
  kernel.invoke(runsList, { threadId, kind: planRunKind }).pipe(
    withInvocation(alice),
    Effect.flatMap(runs => (runs[0] === undefined ? Effect.die(`thread ${threadId} runs no plan`) : Effect.succeed({ runId: runs[0].runId }))),
  )

/**
 * Why a step parked, as the journal holds it: `run_activities.result` is the park's committed output, wrapped in the
 * envelope every activity commits (`{ value }`) — the durable record of the reason, which `plans.get` projects as the
 * activity's name alone.
 */
const ParkedJournaled = Schema.Struct({ value: Schema.Struct({ reason: Schema.String, hint: Schema.String }) })
const decodeParkedJournaled = Schema.decodeUnknownOption(ParkedJournaled)
const parkReasonOf = (runId: string, stepKey: string, park: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql<{
      readonly result: string
    }>`SELECT result FROM run_activities WHERE run_id = ${runId} AND name = ${`step:${stepKey}:parked-${park}`}`
    const [row] = rows
    if (row === undefined) return yield* Effect.die(`run ${runId} journaled no park ${park} of step ${stepKey}`)
    const journaled = decodeParkedJournaled(JSON.parse(row.result))
    if (Option.isNone(journaled)) return yield* Effect.die(`run ${runId} holds a park ${park} of step ${stepKey} this test cannot read: ${row.result}`)

    return journaled.value.value
  })

describe('the step engine', () => {
  scenario('a condition this installation cannot run parks the plan with what to load, instead of failing it', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'nothing to check with')
      const plan: PlanDefinition = {
        title: 'Prove it with checks nobody declared',
        steps: [
          {
            key: 'fix',
            title: 'Fix the duplicate charge',
            do: 'Fix the duplicate charge and keep the test that caught it.',
            condition: { _tag: 'Checks', checks: ['typecheck'] },
          },
        ],
      }
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice))
      assert.strictEqual(started.state, 'waiting', 'a plan is a commitment: a missing plugin parks it, it never fails it')

      const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
      assert.strictEqual(read.phase, 'waiting')
      assert.deepStrictEqual(
        read.steps.map(entry => [entry.key, entry.state, entry.condition, entry.rounds]),
        [['fix', 'waiting', 'checks', 1]],
        'the step took one round and parked on a condition it cannot run',
      )
    }),
  )

  scenario('an event step whose pattern cannot run parks with what to write, instead of waiting for a delivery that cannot match', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'a pattern no delivery meets')
      const plan: PlanDefinition = {
        title: 'Wait for CI',
        steps: [{ key: 'ci', title: 'Wait for CI', condition: { _tag: 'Event', name: 'plan.ci', where: [{ path: 'data.conclusion', matches: '^(?!fail)' }] } }],
      }
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice))
      yield* untilState(started.runId, 'waiting')
      const parked = yield* parkReasonOf(started.runId, 'ci', 1)
      assert.match(parked.reason, /where\.data\.conclusion: .*looks ahead or behind/u)
    }),
  )

  scenario(
    'a Checks step runs the declared checks and completes the plan on the receipt it produced',
    kernel =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a fix the checks prove')
        const plan: PlanDefinition = {
          title: 'Ship the fix the checks prove',
          steps: [
            {
              key: 'fix',
              title: 'Fix the duplicate charge',
              do: 'Fix the duplicate charge and keep the test that caught it.',
              condition: { _tag: 'Checks', checks: ['green'] },
            },
          ],
        }
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'completed', 'a passing receipt is what makes the step done')

        const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
        assert.strictEqual(read.phase, 'complete')
        assert.deepStrictEqual(
          read.steps.map(entry => [entry.key, entry.state, entry.condition]),
          [['fix', 'done', 'checks']],
        )
        // The step points at the receipt it ran, so the proof stays with the step instead of a claim about it.
        const receiptId = read.plan?.steps[0]?.receiptId ?? null
        assert.isString(receiptId, 'the step names the receipt its condition produced')
        const receipts = yield* kernel.invoke(checksRuns, { threadId: thread.id }).pipe(withInvocation(alice))
        assert.include(
          receipts.map(receipt => receipt.id),
          receiptId,
          'the receipt the plan names is the project’s own',
        )
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a plan on a thread nothing gives a route is refused at start, instead of parking at its first step',
    kernel =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'no model picked')
        const plan: PlanDefinition = {
          title: 'Fix it on a thread with no model',
          steps: [{ key: 'fix', title: 'Fix the duplicate charge', do: 'Fix the duplicate charge.', condition: { _tag: 'Checks', checks: ['green'] } }],
        }
        // Council 2026-12-15: an automation has no route of its own to give the thread, so its plan is never started.
        const automation = { participant: { id: 'trigger:nightly', kind: 'automation' as const }, scope: {}, correlationId: 'plans-test' }
        const refused = yield* Effect.flip(kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(automation)))
        assert.strictEqual(refused._tag, 'PlanRouteMissing')
        assert.lengthOf(yield* kernel.invoke(checksRuns, { threadId: thread.id }).pipe(withInvocation(alice)), 0, 'the condition never ran')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
    { realLoop: true },
  )

  scenario(
    "a round whose turn is refused (the thread's remembered route was lost) parks the step before its condition judges work that never happened",
    kernel =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'lost route')
        // Its account was removed since the thread picked it: no account pays for that route here any more.
        const route = { model: 'scripted/default', account: 'gone', effort: null }
        yield* kernel
          .invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
          .pipe(withInvocation(alice))
        const plan: PlanDefinition = {
          title: 'Fix it on a thread whose route was lost',
          steps: [{ key: 'fix', title: 'Fix the duplicate charge', do: 'Fix the duplicate charge.', condition: { _tag: 'Checks', checks: ['green'] } }],
        }
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'waiting', 'checks that pass anyway do not make a step done that no turn worked on')

        const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          read.steps.map(entry => [entry.key, entry.state, entry.rounds]),
          [['fix', 'waiting', 1]],
        )
        assert.include(read.plan?.run.activities.map(entry => entry.name) ?? [], 'step:fix:parked-1')
        assert.lengthOf(yield* kernel.invoke(checksRuns, { threadId: thread.id }).pipe(withInvocation(alice)), 0, 'the condition never ran')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
    { realLoop: true },
  )

  scenario('a cancelled plan undoes the steps that declared a rollback, newest first', kernel =>
    Effect.gen(function* () {
      const thread = yield* threadOf(kernel, 'a rollback to run')
      const plan: PlanDefinition = {
        title: 'Land it and be able to take it back',
        steps: [
          {
            key: 'announce',
            title: 'Announce the release',
            condition: { _tag: 'Event', name: 'plan.announced' },
            rollback: {
              _tag: 'Undo',
              run: [
                {
                  _tag: 'Invoke',
                  operation: 'messages.send',
                  input: { thread: '{{plan.thread}}', parts: [{ _tag: 'Text', text: 'the announcement was taken back' }] },
                },
              ],
            },
          },
          { key: 'land', title: 'Land the release', condition: { _tag: 'Event', name: 'plan.landed' } },
        ],
      }
      const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice))
      yield* kernel.invoke(runsSignal, { event: 'plan.announced', runId: started.runId, data: {} }).pipe(withInvocation(alice))
      yield* untilState(started.runId, 'waiting')

      yield* kernel.invoke(plansCancel, { id: started.id, reason: 'not this week' }).pipe(withInvocation(alice))
      yield* untilState(started.runId, 'cancelled')

      const said = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 20 }).pipe(withInvocation(alice))
      const text = said.messages.flatMap(message =>
        message.parts.flatMap(part => (part._tag === 'Text' && 'text' in part && typeof part.text === 'string' ? [part.text] : [])),
      )
      assert.include(text, 'the announcement was taken back', 'the step that declared a rollback undid itself')
    }),
  )

  scenario(
    'cancelling a plan cancels the turn its round waits on, and the plan stops',
    (kernel, agent) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a plan to stop')
        const plan: PlanDefinition = {
          title: 'Work until stopped',
          steps: [{ key: 'work', title: 'Do the work', do: 'Do the work.', condition: { _tag: 'Checks', checks: ['red'] } }],
        }
        // plans.start drives the plan until it settles or parks, and this round's turn holds: start it beside the test.
        yield* Effect.forkScoped(kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice)))
        const turn = yield* Queue.take(agent?.holding ?? (yield* Queue.unbounded<string>()))
        const started = yield* planRunOf(kernel, thread.id)

        yield* kernel.invoke(runsCancel, { runId: started.runId, reason: 'not now' }).pipe(withInvocation(alice))
        const stopped = yield* untilState(started.runId, 'cancelled').pipe(Effect.timeoutOption('5 seconds'))
        assert.isTrue(Option.isSome(stopped), 'the plan reached cancelled instead of waiting on its round turn')
        const turnRun = yield* kernel.invoke(runsGet, { runId: turn }).pipe(withInvocation(alice))
        assert.strictEqual(turnRun.state, 'cancelled', 'the round turn was cancelled with the plan')
      }),
    [{ id: 'red', command: 'false' }],
    { holding: true },
  )

  scenario(
    'plans.get and plans.cancel find a plan whose first round is still running',
    (kernel, agent) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a plan mid-round')
        const plan: PlanDefinition = {
          title: 'Work while someone looks',
          steps: [{ key: 'work', title: 'Do the work', do: 'Do the work.', condition: { _tag: 'Checks', checks: ['red'] } }],
        }
        yield* Effect.forkScoped(kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice)))
        yield* Queue.take(agent?.holding ?? (yield* Queue.unbounded<string>()))

        const found = yield* kernel.invoke(plansGet, { threadId: thread.id }).pipe(withInvocation(alice))
        assert.strictEqual(found.plan?.run.state, 'running', 'plans.get reads the plan while its first round runs')
        const cancelled = yield* kernel.invoke(plansCancel, { threadId: thread.id, reason: 'not now' }).pipe(withInvocation(alice))
        const stopped = yield* untilState(cancelled.runId, 'cancelled').pipe(Effect.timeoutOption('5 seconds'))
        assert.isTrue(Option.isSome(stopped), 'plans.cancel stopped the plan mid-round')
      }),
    [{ id: 'red', command: 'false' }],
    { holding: true },
  )

  scenario(
    'a round whose turn was cancelled parks the step instead of starting another round',
    (kernel, agent) =>
      Effect.gen(function* () {
        const holding = agent?.holding ?? (yield* Queue.unbounded<string>())
        const thread = yield* threadOf(kernel, 'a turn to stop')
        const plan: PlanDefinition = {
          title: 'Work until a person stops the turn',
          steps: [{ key: 'work', title: 'Do the work', do: 'Do the work.', condition: { _tag: 'Checks', checks: ['red'] } }],
        }
        yield* Effect.forkScoped(kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice)))
        const turn = yield* Queue.take(holding)
        const started = yield* planRunOf(kernel, thread.id)

        yield* kernel.invoke(runsCancel, { runId: turn, reason: 'wrong direction' }).pipe(withInvocation(alice))
        const next = yield* Effect.raceFirst(Effect.as(untilParked(started.runId), 'parked'), Effect.as(Queue.take(holding), 'another round')).pipe(
          Effect.timeoutOption('5 seconds'),
        )
        assert.deepStrictEqual(next, Option.some('parked'), 'the step parked on plan.extend after its turn was cancelled')
        assert.strictEqual(yield* Ref.get(agent?.calls ?? (yield* Ref.make(0))), 1, 'one turn, no second round')
      }),
    [{ id: 'red', command: 'false' }],
    { holding: true },
  )

  scenario(
    'a step stops at its own cost budget and parks on plan.extend, while the same step without one spends its rounds',
    (kernel, agent) =>
      Effect.gen(function* () {
        const calls = agent?.calls ?? (yield* Ref.make(0))
        const step: PlanDefinition['steps'][number] = {
          key: 'fix',
          title: 'Fix the duplicate charge',
          do: 'Fix the duplicate charge.',
          condition: { _tag: 'Checks', checks: ['red'] },
        }
        // One scripted round meters 4000 micro-dollars, four times the cap it is given: the round that crosses it is its last.
        const budgeted = yield* threadOf(kernel, 'a step with a budget of its own')
        const started = yield* kernel
          .invoke(plansStart, {
            threadId: budgeted.id,
            plan: { title: 'Fix it, but not at any price', steps: [{ ...step, loop: { maxRounds: 5, maxCostMicros: 1_000 } }] },
          })
          .pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'waiting', 'a step out of budget parks for a person: it never fails the plan')
        const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          read.steps.map(entry => [entry.key, entry.state, entry.rounds]),
          [['fix', 'waiting', 1]],
          'the round that reached the cap was the last one bought',
        )
        assert.strictEqual(yield* Ref.get(calls), 1, 'and the step spent exactly one turn')
        const park = yield* parkReasonOf(started.runId, 'fix', 1)
        assert.include(park.reason, '4000', 'the park names what the step spent')
        assert.include(park.reason, '1000', 'and the cap it reached')

        // The control: the same step with no `maxCostMicros` spends the rounds its `loop` gives it, and the round cap stops it.
        const free = yield* threadOf(kernel, 'the same step without a budget')
        const uncapped = yield* kernel
          .invoke(plansStart, { threadId: free.id, plan: { title: 'Fix it anyway', steps: [{ ...step, loop: { maxRounds: 2 } }] } })
          .pipe(withInvocation(alice))
        assert.strictEqual(uncapped.state, 'waiting')
        const control = yield* kernel.invoke(plansGet, { id: uncapped.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          control.steps.map(entry => [entry.key, entry.state, entry.rounds]),
          [['fix', 'waiting', 2]],
          'a step without a cost budget is unaffected: it uses both rounds it declares',
        )
        assert.strictEqual(yield* Ref.get(calls), 3, 'two more rounds, and no budget cut them short')
        const stopped = yield* parkReasonOf(uncapped.runId, 'fix', 1)
        assert.include(stopped.reason, '2 rounds', 'the round cap is what stopped it, not a budget it never declared')
      }),
    [{ id: 'red', command: 'false' }],
    { spendMicros: 4_000 },
  )
})
