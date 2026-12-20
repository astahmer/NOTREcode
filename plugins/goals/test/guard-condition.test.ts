import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { guardsCreate, guardsReview } from '@notrecode/guards/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Ref, Schema } from 'effect'
import { type DoneCondition, type Goal, goalsCreate, goalsGet } from '../src/index.ts'
import { goalWhere, roundOf, session, supervise } from './harness.ts'

/**
 * A goal's `Guard` condition (plan 32 §6.4 C4): decided by `guards.eval`, with no model. A guard that holds completes
 * the goal with zero model calls; one that does not names its residual in the round prompt and keeps the judge unasked.
 */
const fixtureState = defineOperation({
  id: 'fixture.state',
  kind: 'query',
  description: 'The state the guard reads.',
  input: Schema.Struct({}),
  output: Schema.Struct({ state: Schema.String }),
})

const fixture = (state: Ref.Ref<string>) =>
  definePlugin({
    id: 'fixture',
    version: '0.1.0',
    operations: [fixtureState],
    setup: Effect.succeed([
      contribute(fixtureState).impl({ name: 'ref', strength: 'default', run: () => Effect.map(Ref.get(state), value => ({ state: value })) }),
    ]),
  })

interface Scenario {
  readonly state: string
  /** What the state becomes once the agent worked this round. */
  readonly after?: { readonly round: number; readonly state: string }
  readonly judge?: boolean
  /** Opt the goal into the judge's second opinion when the guard fails (plan 32 §7.5). */
  readonly selfHeal?: boolean
  readonly maxRounds: number
}

const run = (scenario: Scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-home-' })
    const state = yield* Ref.make(scenario.state)
    const modelCalls = yield* Ref.make(0)
    const judgeCalls = yield* Ref.make(0)
    const script = (request: ModelRequest): ScriptedTurn => {
      Effect.runSync(Ref.update(modelCalls, count => count + 1))
      const round = roundOf(request)
      if (scenario.after !== undefined && round >= scenario.after.round) Effect.runSync(Ref.set(state, scenario.after.state))

      return { text: [`worked on round ${round}`] }
    }

    return yield* session({
      home,
      script,
      plugins: [fixture(state)],
      ...(scenario.judge === true
        ? {
            judge: () =>
              Effect.as(
                Ref.update(judgeCalls, count => count + 1),
                'pass' as const,
              ),
          }
        : {}),
      use: Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* supervise(kernel)
        const guard = yield* kernel.invoke(guardsCreate, {
          objective: 'the fixture is green',
          reads: [{ as: 'fixture', op: 'fixture.state' }],
          clauses: [{ path: 'fixture.state', equals: 'green' }],
        })
        const thread = yield* kernel.invoke(threadsCreate, { title: 'guarded' })
        const doneWhen: ReadonlyArray<DoneCondition> = [
          { _tag: 'Guard', guardId: guard.id },
          ...(scenario.judge === true ? [{ _tag: 'Judge' as const, criteria: 'The fixture is green and the work is reviewed.' }] : []),
        ]
        yield* kernel.invoke(goalsCreate, {
          threadId: thread.id,
          objective: 'Turn the fixture green.',
          doneWhen: [...doneWhen],
          maxRounds: scenario.maxRounds,
          ...(scenario.selfHeal === true ? { selfHeal: {} } : {}),
        })
        const goal = yield* goalWhere(kernel, thread.id, (each: Goal) => each.phase !== 'active')
        const { events } = yield* kernel.invoke(goalsGet, { id: goal.id })
        const review = yield* kernel.invoke(guardsReview, { id: guard.id })
        const prompts = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 200 })).messages.flatMap(message =>
          message.parts.flatMap(part => (part._tag === 'Text' && part.text.includes('<goal_round>') ? [part.text] : [])),
        )

        return { goal, prompts, events, review, guardId: guard.id, modelCalls: yield* Ref.get(modelCalls), judgeCalls: yield* Ref.get(judgeCalls) }
      }),
    })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('a goal’s Guard condition', () => {
  it.live(
    'a guard that already holds completes the goal with zero model calls',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ state: 'green', maxRounds: 3 })
        assert.deepStrictEqual([result.goal.phase, result.goal.rounds, result.modelCalls], ['complete', 0, 0])
        assert.strictEqual(result.goal.verdict?.status, 'met')
      }),
    30_000,
  )

  it.live(
    'an unmet guard names its residual in the round prompt and keeps the judge unasked',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ state: 'red', judge: true, maxRounds: 2 })
        assert.deepStrictEqual([result.goal.phase, result.goal.rounds, result.modelCalls, result.judgeCalls], ['blocked', 2, 2, 0])
        for (const prompt of result.prompts) assert.include(prompt, 'fixture.state is red, not green')
      }),
    30_000,
  )

  it.live(
    'the guard turning true completes the goal on the next probe, and only then is the judge asked',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ state: 'red', after: { round: 1, state: 'green' }, judge: true, maxRounds: 4 })
        assert.deepStrictEqual([result.goal.phase, result.goal.rounds, result.modelCalls, result.judgeCalls], ['complete', 1, 1, 1])
      }),
    30_000,
  )

  it.live(
    'with selfHeal, a judge that calls the work done beside an unmet guard is journaled and named for review, and never completes the goal',
    () =>
      Effect.gen(function* () {
        const result = yield* run({ state: 'red', judge: true, selfHeal: true, maxRounds: 2 })
        assert.deepStrictEqual(
          [result.goal.phase, result.goal.reason?.code, result.goal.verdict?.status],
          ['paused', 'disputed', 'unmet'],
          'the guard decides, the judge only flags it, and two disputes in a row pause the goal for review',
        )
        const opinions = result.events.filter(event => event.kind === 'second-opinion')
        assert.isAtLeast(opinions.length, 1)
        assert.include(opinions[0]?.detail ?? '', `guard ${result.guardId}`)
        assert.include(opinions[0]?.detail ?? '', 'fixture.state is red, not green')
        assert.include(opinions[0]?.detail ?? '', `notre guards review ${result.guardId}`)
        assert.strictEqual(result.judgeCalls, opinions.length, 'one judge call per journaled opinion')
        assert.isAtLeast(result.review.shadow.disagree, 1, 'the guard journal counts the disagreement')
      }),
    30_000,
  )
})
