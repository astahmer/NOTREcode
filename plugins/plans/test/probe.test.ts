import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { guardsCreate } from '@notrecode/guards/contracts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import type { CheckDefinition } from '@notrecode/project-checks/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Ref, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { type PlanDefinition, plansGet, plansStart } from '../src/index.ts'
import { alice, session, turnCounter, turnTokens } from './harness.ts'

/**
 * Slice 1 of the HarnessMM-style probe (plans/32-plans-as-steps.md §5): a `Checks` step asked for `probe: "first"`
 * evaluates its own check *before* it spends a round, so a guard that already holds marks the step done with its receipt
 * and no agent turn at all. The failing-first pair is the same plan with and without `probe`: the counting agent loop
 * says one call when the round is spent, zero when the guard already passed.
 */

/** A scratch directory with the plans database inside it. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()

  return { root, home: path.join(root, 'plans.db') }
})

const scenario = (
  title: string,
  body: (kernel: KernelShape, calls: Effect.Effect<number>) => Effect.Effect<void, unknown, Kernel | SqlClient.SqlClient | Scope.Scope>,
  checks: ReadonlyArray<CheckDefinition>,
) =>
  it.effect(
    title,
    () =>
      Effect.gen(function* () {
        const { root, home } = yield* scratch
        const counter = yield* turnCounter
        const calls = Effect.map(Ref.get(counter.calls), count => count)
        const use = Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* body(kernel, calls)
        })
        yield* session({ home, use, checks: { root, definitions: checks }, agent: counter })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

const threadOf = (kernel: KernelShape, title: string) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))

/** One `Checks` step whose instruction the counting agent would run when the probe does not short-circuit. */
const fixStep = (input: { readonly probe?: 'first'; readonly checks: string; readonly maxRounds?: number }): PlanDefinition => {
  const step = {
    key: 'fix',
    title: 'Fix the duplicate charge',
    do: 'Fix the duplicate charge and keep the test that caught it.',
    condition: { _tag: 'Checks' as const, checks: [input.checks] },
  }
  const probed = input.probe === undefined ? step : { ...step, probe: input.probe }
  const looped = input.maxRounds === undefined ? probed : { ...probed, loop: { maxRounds: input.maxRounds } }
  return { title: 'Ship the fix the checks prove', steps: [looped] }
}

describe('a probe asks the guard before it spends a round', () => {
  scenario(
    'a step whose checks already pass is done on its receipt, with zero agent turns',
    (kernel, calls) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'the guard already holds')
        const started = yield* kernel
          .invoke(plansStart, { threadId: thread.id, plan: fixStep({ probe: 'first', checks: 'green' }) })
          .pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'completed', 'the probe proved the step without a round')

        const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          read.steps.map(entry => [entry.key, entry.state, entry.condition, entry.rounds]),
          [['fix', 'done', 'checks', 1]],
          'the probe is journaled as the step’s one round',
        )
        assert.isString(read.plan?.steps[0]?.receiptId ?? null, 'the step keeps the receipt that proved it')
        assert.strictEqual(yield* calls, 0, 'a guard that already holds costs no model call')
        assert.deepStrictEqual(
          read.plan?.steps.map(entry => [entry.decidedBy, entry.roundTokens]),
          [['probe', 0]],
          'the meter says the probe decided the step and no round spent a token',
        )
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a step that names one check passes on it, though the project declares another required check',
    (kernel, calls) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'one check of two')
        const started = yield* kernel
          .invoke(plansStart, { threadId: thread.id, plan: fixStep({ probe: 'first', checks: 'green' }) })
          .pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'completed', 'the named check passed, so the step is done')
        assert.strictEqual(yield* calls, 0, 'a check the step does not name never holds it back')
      }),
    [
      { id: 'green', command: 'echo', args: ['ok'] },
      { id: 'other', command: 'false' },
    ],
  )

  scenario(
    'the same step without the field spends the round: the probe is what makes the difference',
    (kernel, calls) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'no probe declared')
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: fixStep({ checks: 'green' }) }).pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'completed')
        assert.strictEqual(yield* calls, 1, 'the default is the round first, as before the field existed')
        const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          read.plan?.steps.map(entry => [entry.decidedBy, entry.roundTokens]),
          [['rounds', turnTokens.inputTokens + turnTokens.outputTokens]],
          'the meter reads the round’s own turn tokens, by its run id',
        )
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a probe that fails is journaled, then the round it proved necessary runs',
    (kernel, calls) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'the guard does not hold yet')
        const started = yield* kernel
          .invoke(plansStart, { threadId: thread.id, plan: fixStep({ probe: 'first', checks: 'red', maxRounds: 1 }) })
          .pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'waiting', 'a check that fails parks the step at its cap')
        assert.strictEqual(yield* calls, 1, 'the round still ran: a probe never replaces work that is needed')
        const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
        assert.isTrue(
          read.plan?.run.activities.some(activity => activity.name === 'step:fix:probe-1'),
          'the failed probe is evidence in the journal',
        )
      }),
    [{ id: 'red', command: 'false' }],
  )
})

describe('a probe is only asked for where a cheap guard exists', () => {
  scenario(
    'refuses `probe: "first"` on a Judge step, naming the reason before anything spends',
    kernel =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a judge cannot be probed')
        const plan: PlanDefinition = {
          title: 'Judge a note nobody wrote yet',
          steps: [
            {
              key: 'write',
              title: 'Write the release note',
              do: 'Write the release note for the effect upgrade in one paragraph.',
              condition: { _tag: 'Judge', criteria: 'The note names the version, what changed and what a reader must do.' },
              probe: 'first',
            },
          ],
        }
        const outcome = yield* Effect.result(kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(alice)))
        assert.strictEqual(outcome._tag, 'Failure')
        assert.strictEqual(outcome._tag === 'Failure' ? outcome.failure._tag : null, 'PlansRefused')
      }),
    [],
  )
})

/**
 * Plan 32 P4: a `Guard` step is done when a stored guard (`guards.eval`, no model) is `met`. Probed first, a guard
 * that already holds finishes the step with no agent turn; `unmet` or `unknown` spends the round, as a failed check does.
 */
describe('a Guard step asks a stored guard', () => {
  const guardOnTitle = (kernel: KernelShape, input: { readonly threadId: string; readonly title: string }) =>
    kernel
      .invoke(guardsCreate, {
        objective: `the thread is titled ${input.title}`,
        reads: [{ as: 'thread', op: 'threads.get', input: { thread: input.threadId } }],
        clauses: [{ path: 'thread.title', equals: input.title }],
      })
      .pipe(withInvocation(alice))
  const guardStep = (input: { readonly guardId: string; readonly probe?: 'first' }): PlanDefinition => ({
    title: 'Rename the thread',
    steps: [
      {
        key: 'rename',
        do: 'Rename the thread.',
        condition: { _tag: 'Guard', guardId: input.guardId },
        ...(input.probe === undefined ? {} : { probe: input.probe }),
        loop: { maxRounds: 1 },
      },
    ],
  })

  scenario(
    'a probed guard that is met finishes the step with zero agent turns',
    (kernel, calls) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'already renamed')
        const guard = yield* guardOnTitle(kernel, { threadId: thread.id, title: 'already renamed' })
        const started = yield* kernel
          .invoke(plansStart, { threadId: thread.id, plan: guardStep({ guardId: guard.id, probe: 'first' }) })
          .pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'completed')
        assert.strictEqual(yield* calls, 0, 'a met guard costs no model call')
        const read = yield* kernel.invoke(plansGet, { id: started.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          read.steps.map(entry => [entry.key, entry.state, entry.condition]),
          [['rename', 'done', 'guard']],
        )
      }),
    [],
  )

  scenario(
    'an unmet guard spends the round and parks the step at its cap with the residual',
    (kernel, calls) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'not renamed')
        const guard = yield* guardOnTitle(kernel, { threadId: thread.id, title: 'renamed' })
        const started = yield* kernel
          .invoke(plansStart, { threadId: thread.id, plan: guardStep({ guardId: guard.id, probe: 'first' }) })
          .pipe(withInvocation(alice))
        assert.strictEqual(started.state, 'waiting')
        assert.strictEqual(yield* calls, 1, 'the probe said unmet, so the round ran')
      }),
    [],
  )

  scenario(
    'a guard that does not exist is refused before the plan spends anything',
    kernel =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'no such guard')
        const outcome = yield* Effect.result(
          kernel.invoke(plansStart, { threadId: thread.id, plan: guardStep({ guardId: 'nope' }) }).pipe(withInvocation(alice)),
        )
        assert.strictEqual(outcome._tag === 'Failure' ? outcome.failure._tag : null, 'PlansRefused')
      }),
    [],
  )
})
