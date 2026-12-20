import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { plansApprove, plansGet, plansStart } from '@notrecode/plans/contracts'
import type { CheckDefinition } from '@notrecode/project-checks/contracts'
import { runsSignal } from '@notrecode/runs'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Exit, FileSystem, Ref, type Scope } from 'effect'
import { type DoneCondition, type Goal, goalsBlock, goalsCreate, goalsGet, goalsResume } from '../src/index.ts'
import { goalWhere, session, supervise } from './harness.ts'

/**
 * Plan 32 P2: a goal's "done when" may wait on a person (`Approval`) or on something outside (`Event`). The goal pays no
 * round for those: it starts a plan with one step per wait, reads that plan's steps beside its checks, and stops spending
 * while only the waits are left. The plan completing is what completes the goal.
 */

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const waiting = (goal: Goal) => goal.verdict?.status === 'unmet' && goal.planId !== undefined

/** A check that passes from its second run on: the first probe sees it red, the probe after one round sees it green. */
const greenAfterOneRound: CheckDefinition = {
  id: 'build',
  command: 'sh',
  args: ['-c', 'n=$(cat build.count 2>/dev/null || echo 0); n=$((n+1)); echo $n > build.count; test $n -ge 2'],
}

interface Answer {
  readonly kernel: KernelShape
  readonly goalId: string
  readonly planId: string
  readonly runId: string
}

const runIdOf = (kernel: KernelShape, planId: string) => Effect.map(kernel.invoke(plansGet, { id: planId }), plan => plan.plan?.plan.runId ?? '')

const scenario = (input: {
  readonly doneWhen: ReadonlyArray<DoneCondition>
  readonly checks?: ReadonlyArray<CheckDefinition>
  readonly held?: (goal: Goal) => boolean
  readonly answer: (input: Answer) => Effect.Effect<unknown, unknown>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-home-' })
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-root-' })
    const modelCalls = yield* Ref.make(0)

    return yield* session({
      home,
      ...(input.checks === undefined ? {} : { checks: { root, definitions: [...input.checks] } }),
      script: () => {
        Effect.runSync(Ref.update(modelCalls, count => count + 1))
        return { text: ['worked'] }
      },
      use: Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* supervise(kernel)
        const thread = yield* kernel.invoke(threadsCreate, { title: 'waits' })
        const created = yield* kernel.invoke(goalsCreate, {
          threadId: thread.id,
          objective: 'Ship once the release is signed off.',
          doneWhen: [...input.doneWhen],
        })
        const planId = created.planId ?? ''
        assert.notStrictEqual(planId, '', 'a goal with a wait holds the plan that waits')
        const held = yield* goalWhere(kernel, thread.id, input.held ?? waiting)
        const plan = yield* kernel.invoke(plansGet, { id: planId })
        const callsWhileWaiting = yield* Ref.get(modelCalls)
        yield* input.answer({ kernel, goalId: created.id, planId, runId: plan.plan?.plan.runId ?? '' })
        const done = yield* goalWhere(kernel, thread.id, goal => goal.phase !== 'active')
        const { events } = yield* kernel.invoke(goalsGet, { id: done.id })

        return { held, done, events, callsWhileWaiting, steps: plan.steps.map(step => [step.key, step.condition]) }
      }),
    })
  })

describe('a goal that waits on a person or an event', () => {
  it.live(
    'an approval holds the goal with no round spent, and the person approving completes it',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* scenario({
            doneWhen: [{ _tag: 'Approval', reason: 'requested-by-user', note: 'Sign off the release.' }],
            answer: input => input.kernel.invoke(plansApprove, { id: input.planId, key: 'when-1' }),
          })
          assert.deepStrictEqual(result.steps, [['when-1', 'approval']])
          assert.include(result.held.verdict?.residual ?? '', 'waits for a person to approve')
          assert.strictEqual(result.callsWhileWaiting, 0, 'a goal whose only open condition is a wait pays no round')
          assert.strictEqual(result.done.phase, 'complete')
          assert.strictEqual(result.done.verdict?.status, 'met')
          assert.include(
            result.events.map(event => event.kind),
            'completed',
          )
        }),
      ),
    60_000,
  )

  it.live(
    'an event delivered to the plan completes the goal',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* scenario({
            doneWhen: [{ _tag: 'Event', name: 'release.signed' }],
            answer: input => input.kernel.invoke(runsSignal, { event: 'release.signed', runId: input.runId, data: {} }),
          })
          assert.deepStrictEqual(result.steps, [['when-1', 'event']])
          assert.include(result.held.verdict?.residual ?? '', 'waits for event release.signed')
          assert.strictEqual(result.callsWhileWaiting, 0)
          assert.strictEqual(result.done.phase, 'complete')
        }),
      ),
    60_000,
  )

  it.live(
    'an event signalled while the goal still waits for an earlier approval is kept, and completes the goal after it',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* scenario({
            doneWhen: [
              { _tag: 'Approval', reason: 'requested-by-user', note: 'Sign off the release.' },
              { _tag: 'Event', name: 'release.published' },
            ],
            answer: input =>
              Effect.gen(function* () {
                yield* input.kernel.invoke(runsSignal, { event: 'release.published', runId: input.runId, data: {} })
                yield* input.kernel.invoke(plansApprove, { id: input.planId, key: 'when-1' })
              }),
          })
          assert.deepStrictEqual(result.steps, [
            ['when-1', 'approval'],
            ['when-2', 'event'],
          ])
          assert.strictEqual(result.done.phase, 'complete')
          assert.strictEqual(result.done.verdict?.status, 'met')
        }),
      ),
    60_000,
  )

  it.live(
    'a red check beside a wait still costs rounds; once the check is green only the wait is left and no round is paid',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* scenario({
            checks: [greenAfterOneRound],
            doneWhen: [
              { _tag: 'Checks', checks: ['build'] },
              { _tag: 'Approval', reason: 'requested-by-user', note: 'Sign off the release.' },
            ],
            held: goal => waiting(goal) && goal.rounds === 1 && !(goal.verdict?.residual ?? '').includes('build'),
            answer: input =>
              Effect.gen(function* () {
                const before = yield* input.kernel.invoke(goalsGet, { id: input.goalId })
                assert.strictEqual(before.goal?.rounds, 1, 'no round runs while only the wait is left')
                yield* input.kernel.invoke(plansApprove, { id: input.planId, key: 'when-1' })
              }),
          })
          assert.strictEqual(result.callsWhileWaiting, 1, 'exactly the one round the red check needed')
          assert.strictEqual(result.done.phase, 'complete')
          assert.strictEqual(result.done.rounds, 1)
        }),
      ),
    60_000,
  )

  it.live(
    'blocking the goal cancels its waits; resuming asks them again on a new plan',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* scenario({
            doneWhen: [{ _tag: 'Approval', reason: 'requested-by-user', note: 'Sign off the release.' }],
            answer: input =>
              Effect.gen(function* () {
                yield* input.kernel.invoke(goalsBlock, { id: input.goalId, reason: 'The release branch is frozen.' })
                const released = yield* input.kernel.invoke(plansGet, { id: input.planId })
                assert.strictEqual(released.phase, 'cancelled', 'a blocked goal holds no open plan')
                const resumed = yield* input.kernel.invoke(goalsResume, { id: input.goalId })
                const planId = resumed.planId ?? ''
                assert.notStrictEqual(planId, input.planId, 'resuming starts the waits on a new plan')
                yield* runIdOf(input.kernel, planId)
                yield* input.kernel.invoke(plansApprove, { id: planId, key: 'when-1' })
              }),
          })
          assert.strictEqual(result.done.phase, 'complete')
        }),
      ),
    60_000,
  )

  it.live(
    'a thread that already runs a plan refuses the goal, naming that plan and how to end it',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-home-' })
          const result = yield* session({
            home,
            script: () => ({ text: ['worked'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'busy' })
              const other = yield* kernel.invoke(plansStart, {
                threadId: thread.id,
                plan: { title: 'Other', steps: [{ key: 'ok', title: 'ok', condition: { _tag: 'Approval', reason: 'requested-by-user' } }] },
              })
              const refused = yield* Effect.exit(
                kernel.invoke(goalsCreate, {
                  threadId: thread.id,
                  objective: 'Ship once signed off.',
                  doneWhen: [{ _tag: 'Approval', reason: 'requested-by-user' }],
                }),
              )

              return { other: other.id, refused }
            }),
          })
          assert.isTrue(Exit.isFailure(result.refused))
          const text = JSON.stringify(result.refused)
          assert.include(text, result.other, 'the refusal names the plan that holds the thread')
          assert.include(text, 'notre plans cancel', 'and how to end it')
        }),
      ),
    60_000,
  )
})
