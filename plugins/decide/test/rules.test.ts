import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, type ScriptedTurn, scriptedModels } from '@notrecode/models'
import { Redacted, Schema, type Scope } from 'effect'
import { Effect } from 'effect'
import type { Prompt } from 'effect/ai'
import { FetchHttpClient } from 'effect/http'
import { decideBuiltin } from '../src/builtin.ts'
import { decideAsk } from '../src/contracts.ts'
import { decidePlugin, type DecideOptions, type ResolveSecret } from '../src/index.ts'
import { jevSite, testKey } from './fixtures/jev.ts'

const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'test' }

/** Real timers and a real socket for the Jev arm: `it.effect` runs on the TestClock, which never lets a fetch finish. */
const live = (name: string, body: () => Effect.Effect<void, unknown, Scope.Scope>) => it.live(name, () => Effect.scoped(body()))

const fakePrice = { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 }

const resolveKey: ResolveSecret = () => Effect.succeed(Redacted.make(testKey))

const judgeTurn = (text: string): ScriptedTurn => ({ text: [text] })

const asked = {
  question: 'did the release pass its checks?',
  criteria: 'typecheck, lint and the touched tests pass',
}

const greenReceipt = `${asked.question} — evidence:\nnode --run typecheck: exit code 0\nnode --run lint: exit code 0\nvitest run: exit code 0`

/** A kernel with the decision plugin and a scripted judge; `prompts` records every model turn it was asked for. */
const withDecide = <A>(input: {
  readonly decide: DecideOptions
  readonly turns: ReadonlyArray<ScriptedTurn>
  readonly prompts: Array<Prompt.Prompt>
  readonly use: (kernel: KernelShape) => Effect.Effect<A, unknown, Scope.Scope>
}) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([
      modelsPlugin(),
      scriptedModels({ provider: 'scripted', models: ['judge'], price: fakePrice, turns: input.turns, onPrompt: prompt => input.prompts.push(prompt) }),
      decidePlugin({ model: 'scripted/judge', ...input.decide }),
    ])
    return yield* Effect.scoped(input.use(kernel))
  })

describe('decide.ask rules before the model', () => {
  it.effect('a rule decides a green receipt with no model turn and no cost', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withDecide({
      turns: [judgeTurn('{"verdict":"fail","reason":"never asked"}')],
      prompts,
      decide: { rules: { enabled: true } },
      use: kernel =>
        Effect.gen(function* () {
          const outcome = yield* kernel.invoke(decideAsk, { ...asked, evidence: greenReceipt }).pipe(withInvocation(alice))
          assert.deepInclude(outcome, { verdict: 'pass', decidedBy: 'decide/rule', model: null, costMicros: 0 })
          assert.include(outcome.reason, 'every declared check exited 0')
          assert.lengthOf(prompts, 0, 'a deterministic rule that decides spends no model turn')
        }),
    })
  })

  it.effect('a nonzero exit code fails by rule, and the model is still never asked', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withDecide({
      turns: [judgeTurn('{"verdict":"pass","reason":"never asked"}')],
      prompts,
      decide: { rules: { enabled: true, modelFallback: true } },
      use: kernel =>
        Effect.gen(function* () {
          const outcome = yield* kernel
            .invoke(decideAsk, {
              ...asked,
              evidence: 'node --run typecheck: exit code 0\nvitest run: exit code 1',
            })
            .pipe(withInvocation(alice))
          assert.deepInclude(outcome, { verdict: 'fail', decidedBy: 'decide/rule', model: null, costMicros: 0 })
          assert.lengthOf(prompts, 0, 'the rule ran before the fallback it was given')
        }),
    })
  })

  it.effect('a stale receipt is not a pass: the rule abstains', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withDecide({
      turns: [judgeTurn('{"verdict":"fail","reason":"the receipt is stale"}')],
      prompts,
      decide: { rules: { enabled: true, modelFallback: true } },
      use: kernel =>
        Effect.gen(function* () {
          const outcome = yield* kernel
            .invoke(decideAsk, { ...asked, evidence: 'checks.run receipt c0ffee: exit code 0 (stale, revision moved)' })
            .pipe(withInvocation(alice))
          assert.strictEqual(outcome.decidedBy, 'decide/judge-turn')
          assert.lengthOf(prompts, 1)
        }),
    })
  })

  it.effect('no rule matches and the model fallback is off: a refusal naming the setting, never a model turn', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withDecide({
      turns: [judgeTurn('{"verdict":"pass","reason":"never asked"}')],
      prompts,
      decide: { rules: { enabled: true } },
      use: kernel =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(kernel.invoke(decideAsk, { ...asked, evidence: 'the suite looked green to me' }).pipe(withInvocation(alice)))
          assert.strictEqual(failure._tag, 'DecideUndecided')
          assert.include(failure._tag === 'DecideUndecided' ? failure.hint : '', 'modelFallback')
          assert.lengthOf(prompts, 0, 'the LLM fallback is off by default')
        }),
    })
  })

  it.effect('modelFallback on: an undecided question reaches the judge turn exactly as before', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withDecide({
      turns: [judgeTurn('{"verdict":"fail","reason":"the evidence shows no check"}')],
      prompts,
      decide: { rules: { enabled: true, modelFallback: true } },
      use: kernel =>
        Effect.gen(function* () {
          const outcome = yield* kernel.invoke(decideAsk, { ...asked, evidence: 'no check was run' }).pipe(withInvocation(alice))
          assert.deepInclude(outcome, { verdict: 'fail', decidedBy: 'decide/judge-turn', model: 'scripted/judge' })
          assert.lengthOf(prompts, 1)
        }),
    })
  })

  it.effect('decide.rules set in the config document reaches the plugin the runtime loads', () =>
    Effect.gen(function* () {
      const prompts: Array<Prompt.Prompt> = []
      const config = Schema.decodeUnknownSync(decideBuiltin.config)({ model: 'scripted/judge', rules: { enabled: true } })
      assert.deepStrictEqual(config.rules, { enabled: true }, 'the builtin config keeps the documented setting')
      const loaded = yield* Effect.promise(() => decideBuiltin.load(config))
      const kernel = yield* makeKernel([
        modelsPlugin(),
        scriptedModels({ provider: 'scripted', models: ['judge'], price: fakePrice, turns: [], onPrompt: prompt => prompts.push(prompt) }),
        ...loaded,
      ])
      const outcome = yield* kernel.invoke(decideAsk, { ...asked, evidence: greenReceipt }).pipe(withInvocation(alice))
      assert.strictEqual(outcome.decidedBy, 'decide/rule')
      assert.lengthOf(prompts, 0)
    }).pipe(Effect.scoped),
  )

  it.effect('rules off by default: the judge turn still decides as it always did', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withDecide({
      turns: [judgeTurn('{"verdict":"pass","reason":"the receipt is green"}')],
      prompts,
      decide: {},
      use: kernel =>
        Effect.gen(function* () {
          const outcome = yield* kernel.invoke(decideAsk, { ...asked, evidence: greenReceipt }).pipe(withInvocation(alice))
          assert.strictEqual(outcome.decidedBy, 'decide/judge-turn')
          assert.lengthOf(prompts, 1, 'nothing new runs until the owner turns the rule layer on')
        }),
    })
  })

  it.effect('rule, then jev, then the LLM: a classifier verdict stops before the judge turn', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withDecide({
      turns: [judgeTurn('{"verdict":"fail","reason":"never asked"}')],
      prompts,
      decide: { rules: { enabled: true, modelFallback: true }, jev: { enabled: true, endpoint: 'http://127.0.0.1:1/jev/pass' } },
      use: kernel =>
        Effect.gen(function* () {
          // Port 1 refuses the connection, so Jev abstains and the chain reaches the judge turn: the order is rule -> jev -> model.
          const outcome = yield* kernel
            .invoke(decideAsk, { ...asked, evidence: 'no check was run' })
            .pipe(withInvocation(alice), Effect.provide(FetchHttpClient.layer))
          assert.deepInclude(outcome, { verdict: 'fail', decidedBy: 'decide/judge-turn' })
          assert.lengthOf(prompts, 1)
        }),
    })
  })
})

describe('the rule layer with Jev answering', () => {
  live('uses the classifier when no rule matches and never asks the model', () =>
    Effect.gen(function* () {
      const server = yield* jevSite
      const prompts: Array<Prompt.Prompt> = []
      yield* withDecide({
        turns: [judgeTurn('{"verdict":"fail","reason":"never asked"}')],
        prompts,
        decide: { rules: { enabled: true }, jev: { enabled: true, endpoint: `${server.baseUrl}/jev/pass` }, resolveSecret: resolveKey },
        use: kernel =>
          Effect.gen(function* () {
            const outcome = yield* kernel
              .invoke(decideAsk, { ...asked, evidence: 'the reviewer said it looks fine' })
              .pipe(withInvocation(alice), Effect.provide(FetchHttpClient.layer))
            assert.deepInclude(outcome, { verdict: 'pass', decidedBy: 'decide/jev', model: null, costMicros: 0 })
            assert.lengthOf(prompts, 0, 'Jev sits between the rule layer and the model fallback')
          }),
      })
    }),
  )
})
