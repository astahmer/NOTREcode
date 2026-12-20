import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { guardsPlugin } from '@notrecode/guards'
import { type GuardSpec, guardsCompile, guardsCreate, guardsReview } from '@notrecode/guards/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { modelsPlugin, type ScriptedTurn, scriptedModels } from '@notrecode/models'
import { Effect, Layer, Ref, Schema, type Scope } from 'effect'
import type { Prompt } from 'effect/ai'
import { decideAsk } from '../src/contracts.ts'
import { decidePlugin, type DecideOptions } from '../src/index.ts'

const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'test' }
const database = temporaryDatabase('decide-guard.sqlite')

const asked = { question: 'is the flag up?', criteria: 'the flag service reports ok' }

const fixtureFlag = defineOperation({
  id: 'fixture.flag',
  kind: 'query',
  description: 'Fixture: the flag, or a failed read.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
  error: Schema.String,
})

const flagFixture = (flag: Ref.Ref<boolean | 'fails'>) =>
  definePlugin({
    id: 'fixture-flag',
    version: '1.0.0',
    operations: [fixtureFlag],
    setup: Effect.succeed([
      contribute(fixtureFlag).impl({
        name: 'fixture',
        run: () => Effect.flatMap(Ref.get(flag), reading => (reading === 'fails' ? Effect.fail('the flag service is down') : Effect.succeed({ ok: reading }))),
      }),
    ]),
  })

const judged = { text: ['{"verdict":"fail","reason":"the judge read the evidence"}'] }

const flagGuard = { reads: [{ as: 'flag', op: 'fixture.flag' }], clauses: [{ path: 'flag.ok', equals: true }] } satisfies Omit<GuardSpec, 'objective'>

/** A compiled flag guard whose only fixture is positive, so compile does not trust it. */
const untrustedCompile = {
  text: [
    JSON.stringify({
      spec: { objective: 'x', ...flagGuard },
      weakenings: [],
      fixtures: [{ kind: 'positive', why: 'up', expect: 'met', outputs: { flag: { ok: true } } }],
    }),
  ],
}

/** Decide with a guard on the flag and a scripted judge; `prompts` records every model turn it was asked for. */
const withGuard = <A>(input: {
  readonly flag: boolean | 'fails'
  readonly decide?: DecideOptions
  readonly turns?: ReadonlyArray<ScriptedTurn>
  readonly compiled?: boolean
  readonly prompts: Array<Prompt.Prompt>
  readonly use: (kernel: KernelShape, guardId: string) => Effect.Effect<A, unknown, Scope.Scope>
}) =>
  Effect.gen(function* () {
    const turns = input.turns ?? [judged]
    const kernel = yield* makeKernel([
      modelsPlugin(),
      scriptedModels({
        provider: 'scripted',
        models: ['judge'],
        price: { inputPerMillion: 1, outputPerMillion: 1 },
        turns,
        onPrompt: prompt => input.prompts.push(prompt),
      }),
      decidePlugin({ model: 'scripted/judge', ...input.decide }),
      guardsPlugin(),
      flagFixture(yield* Ref.make(input.flag)),
    ])
    const guard = input.compiled
      ? (yield* kernel.invoke(guardsCompile, { objective: 'the flag is up', operations: ['fixture.flag'], model: 'scripted/judge' })).guard
      : yield* kernel.invoke(guardsCreate, { objective: 'the flag is up', ...flagGuard })

    return yield* input.use(kernel, guard.id)
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database)))

describe('decide.ask answers from a guard before any model', () => {
  it.effect('a met guard passes with no model turn and no cost', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withGuard({
      flag: true,
      prompts,
      use: (kernel, guardId) =>
        Effect.gen(function* () {
          const outcome = yield* kernel.invoke(decideAsk, { ...asked, guardId }).pipe(withInvocation(alice))
          assert.deepInclude(outcome, { verdict: 'pass', decidedBy: 'decide/guard', model: null, costMicros: 0 })
          assert.match(outcome.reason, new RegExp(`^guard ${guardId} r1 is met`))
          assert.lengthOf(prompts, 0)
        }),
    })
  })

  it.effect('an unmet guard fails with its residual ahead of a green receipt the rules would pass, with no model turn', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withGuard({
      flag: false,
      decide: { rules: { enabled: true } },
      prompts,
      use: (kernel, guardId) =>
        Effect.gen(function* () {
          const outcome = yield* kernel.invoke(decideAsk, { ...asked, guardId, evidence: 'vitest run: exit code 0' }).pipe(withInvocation(alice))
          assert.deepInclude(outcome, { verdict: 'fail', decidedBy: 'decide/guard', costMicros: 0 })
          assert.include(outcome.reason, 'flag.ok')
          assert.lengthOf(prompts, 0)
        }),
    })
  })

  it.effect('an unknown guard falls through to the judge, which the caller asked for', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withGuard({
      flag: 'fails',
      prompts,
      use: (kernel, guardId) =>
        Effect.gen(function* () {
          const outcome = yield* kernel.invoke(decideAsk, { ...asked, guardId }).pipe(withInvocation(alice))
          assert.deepInclude(outcome, { verdict: 'fail', decidedBy: 'decide/judge-turn' })
          assert.lengthOf(prompts, 1, 'unknown is never a verdict: the judge decides')
        }),
    })
  })

  it.effect('an unknown guard asked the same question at the same evidence is answered from memory, with no second turn', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withGuard({
      flag: 'fails',
      turns: [judged, judged],
      prompts,
      use: (kernel, guardId) =>
        Effect.gen(function* () {
          const first = yield* kernel.invoke(decideAsk, { ...asked, guardId }).pipe(withInvocation(alice))
          const again = yield* kernel.invoke(decideAsk, { ...asked, guardId }).pipe(withInvocation(alice))
          assert.deepStrictEqual(again, { verdict: first.verdict, reason: first.reason, decidedBy: 'decide/guard-memo', model: null, costMicros: 0 })
          assert.lengthOf(prompts, 1)
          yield* kernel.invoke(decideAsk, { ...asked, guardId, evidence: 'something new' }).pipe(withInvocation(alice))
          assert.lengthOf(prompts, 2, 'another question asks the judge again')
        }),
    })
  })

  it.effect('a met guard compile does not trust still asks the judge, and its disagreement is journaled', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withGuard({
      flag: true,
      compiled: true,
      turns: [untrustedCompile, judged],
      prompts,
      use: (kernel, guardId) =>
        Effect.gen(function* () {
          const outcome = yield* kernel.invoke(decideAsk, { ...asked, guardId }).pipe(withInvocation(alice))
          assert.deepInclude(outcome, { verdict: 'fail', decidedBy: 'decide/judge-turn' })
          assert.lengthOf(prompts, 2, 'the compile turn, then the judge')
          assert.deepStrictEqual((yield* kernel.invoke(guardsReview, { id: guardId })).shadow, { agree: 0, disagree: 1 })
        }),
    })
  })

  it.effect('a guard that does not exist is refused, not guessed by a model', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withGuard({
      flag: true,
      prompts,
      use: kernel =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(kernel.invoke(decideAsk, { ...asked, guardId: 'nope' }).pipe(withInvocation(alice)))
          assert.strictEqual(refused._tag, 'DecideUndecided')
          assert.lengthOf(prompts, 0)
        }),
    })
  })
})
