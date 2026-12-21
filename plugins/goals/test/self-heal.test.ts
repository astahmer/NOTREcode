import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { CheckDefinition } from '@notrecode/project-checks/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Ref } from 'effect'
import { type Goal, goalsContinue, goalsCreate, goalsGet, goalsUpdate } from '../src/index.ts'
import { goalWhere, roundOf, session, supervise } from './harness.ts'

/**
 * Plan 32 §7.5 S2: self-heal is switched on and off on an open goal (`goals.update`), and a red `Checks` condition gets
 * the judge's second opinion with the failing check's own output as the evidence. The checks still decide.
 */
const red: CheckDefinition = { id: 'tests', command: 'sh', args: ['-c', 'echo "cart total: expected 11, got 8" >&2; exit 1'] }

const run = (input: {
  readonly selfHeal: 'create' | 'update' | 'never'
  readonly maxRounds: number
  readonly reviewAfter?: number
  readonly complete?: boolean
  readonly withJudgeCondition?: boolean
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-home-' })
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-root-' })
    const judgeCalls = yield* Ref.make(0)

    return yield* session({
      home,
      script: request => ({ text: [`worked on round ${roundOf(request)}`] }),
      checks: { root, definitions: [red] },
      judge: () =>
        Effect.as(
          Ref.update(judgeCalls, count => count + 1),
          'pass' as const,
        ),
      use: Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* supervise(kernel)
        const thread = yield* kernel.invoke(threadsCreate, { title: 'red checks' })
        const created = yield* kernel.invoke(goalsCreate, {
          threadId: thread.id,
          objective: 'Make the cart total right.',
          doneWhen: [
            { _tag: 'Checks', checks: ['tests'] },
            ...(input.withJudgeCondition === true ? [{ _tag: 'Judge' as const, criteria: 'The cart total is right for every basket.' }] : []),
          ],
          maxRounds: input.maxRounds,
          start: input.selfHeal !== 'update',
          ...(input.selfHeal === 'create'
            ? {
                selfHeal: {
                  ...(input.reviewAfter === undefined ? {} : { reviewAfter: input.reviewAfter }),
                  ...(input.complete === undefined ? {} : { complete: input.complete }),
                },
              }
            : {}),
        })
        if (input.selfHeal === 'update') {
          const on = yield* kernel.invoke(goalsUpdate, { id: created.id, selfHeal: {} })
          assert.deepStrictEqual(on.selfHeal, {}, 'goals.update switches self-heal on')
          const off = yield* kernel.invoke(goalsUpdate, { id: created.id, selfHeal: null })
          assert.isUndefined(off.selfHeal, 'null switches it off again')
          yield* kernel.invoke(goalsUpdate, { id: created.id, selfHeal: {} })
          yield* kernel.invoke(goalsContinue, { goalId: created.id, runId: null, state: 'plan-completed' })
        }
        const goal = yield* goalWhere(kernel, thread.id, (each: Goal) => each.phase === 'complete' || (each.phase !== 'active' && each.rounds > 0))
        const { events } = yield* kernel.invoke(goalsGet, { id: goal.id })

        return { goal, opinions: events.filter(event => event.kind === 'second-opinion'), judgeCalls: yield* Ref.get(judgeCalls) }
      }),
    })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('self-heal on a red Checks condition', () => {
  it.live(
    'a judge that calls the work done beside red checks is journaled with the check’s own output, and the checks still decide',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ selfHeal: 'create', maxRounds: 2, reviewAfter: 10 })
        assert.deepStrictEqual([result.goal.phase, result.goal.verdict?.status], ['blocked', 'unmet'])
        assert.isAtLeast(result.opinions.length, 1)
        assert.include(result.opinions[0]?.detail ?? '', 'checks tests')
        assert.include(result.opinions[0]?.detail ?? '', 'expected 11, got 8')
        assert.strictEqual(result.judgeCalls, result.opinions.length, 'one judge call per journaled opinion')
      }),
    30_000,
  )

  it.live(
    'goals.update switches self-heal on for an open goal',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ selfHeal: 'update', maxRounds: 1 })
        assert.isAtLeast(result.opinions.length, 1)
      }),
    30_000,
  )

  it.live(
    'a judge disputing the red checks on two probes in a row pauses the goal for review instead of spending its rounds',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ selfHeal: 'create', maxRounds: 6 })
        assert.deepStrictEqual([result.goal.phase, result.goal.reason?.code, result.goal.rounds], ['paused', 'disputed', 1])
        assert.include(result.goal.reason?.message ?? '', 'notre checks get --run-id')
      }),
    30_000,
  )

  it.live(
    'reviewAfter sets how many disputed probes in a row the goal tolerates',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ selfHeal: 'create', maxRounds: 6, reviewAfter: 3 })
        assert.deepStrictEqual([result.goal.phase, result.goal.reason?.code, result.goal.rounds], ['paused', 'disputed', 2])
      }),
    30_000,
  )

  it.live(
    'with selfHeal.complete on, a judge calling the work done beside red checks completes the goal, its reason the evidence',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ selfHeal: 'create', maxRounds: 6, complete: true })
        assert.deepStrictEqual([result.goal.phase, result.goal.reason], ['complete', null])
        assert.include(result.goal.evidence ?? '', 'self-heal: the judge called the work done')
        assert.include(result.goal.evidence ?? '', 'checks tests')
        assert.include(result.goal.evidence ?? '', 'expected 11, got 8')
        assert.strictEqual(result.judgeCalls, 1, 'one judge call decided it')
      }),
    30_000,
  )

  it.live(
    'selfHeal.complete never overrules a Judge condition the red checks kept from being asked',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ selfHeal: 'create', maxRounds: 6, complete: true, withJudgeCondition: true })
        assert.deepStrictEqual([result.goal.phase, result.goal.reason?.code], ['paused', 'disputed'])
      }),
    30_000,
  )

  it.live(
    'without self-heal, red checks ask no judge',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ selfHeal: 'never', maxRounds: 2 })
        assert.deepStrictEqual([result.opinions.length, result.judgeCalls], [0, 0])
      }),
    30_000,
  )
})
