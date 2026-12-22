import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { decisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { kinds } from '../src/component-advice.ts'
import { notreuiSuggest } from '../src/contracts.ts'
import { instructionsText } from '../src/instructions.ts'
import type { NotreUiOptions } from '../src/options.ts'
import { notreuiPlugin } from '../src/plugin.ts'
import { Catalog } from '../src/ui/registry.ts'

/** The judge's suggestion of components: what an agent gets when it asks, and that nothing else asks. */

const alice = human('alice')
const bot = agent('bot')

/** A rules judge in the seam's place: a real `decide.ask` implementation, so this plugin needs no decide package. */
const Ask = defineOperation({
  id: 'decide.ask',
  kind: 'mutation',
  description: 'A rules judge: passes the questions a rule names.',
  input: Schema.Struct({ question: Schema.String, criteria: Schema.String, evidence: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ verdict: Schema.String, reason: Schema.String }),
  error: Schema.Struct({ message: Schema.String }),
})

type Answer = 'pass' | 'fail' | 'abstain' | 'fault' | 'silent'

const judge = (asked: Ref.Ref<ReadonlyArray<string>>, answer: (question: string, evidence: string) => Answer) =>
  definePlugin({
    id: 'notreui-test-judge',
    version: '0.0.0',
    operations: [Ask, decisionCallers],
    setup: Effect.succeed([
      contribute(decisionCallers).impl({ name: 'none', strength: 'default', run: () => Effect.succeed([]) }),
      contribute(Ask).impl({
        name: 'rules',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            yield* Ref.update(asked, all => [...all, input.question])
            const verdict = answer(input.question, input.evidence ?? '')
            if (verdict === 'silent') return yield* Effect.never
            if (verdict === 'fault') return yield* Effect.fail({ message: 'no model answers' })

            return { verdict, reason: 'by rule' }
          }),
      }),
    ]),
  })

const setup = (options: NotreUiOptions, answer: ((question: string, evidence: string) => Answer) | null) =>
  Effect.gen(function* () {
    const asked = yield* Ref.make<ReadonlyArray<string>>([])
    const kernel = yield* makeKernelWithBus([threadsPlugin, notreuiPlugin(options), ...(answer === null ? [] : [judge(asked, answer)])])
    const suggest = (data: string) => kernel.invoke(notreuiSuggest, { data }).pipe(withInvocation(bot))

    return { kernel, suggest, asked: Ref.get(asked) }
  })

const provided = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.scoped, Effect.provide(temporaryDatabase('notreui-advice.db')), Effect.provide(NodeServices.layer))

const trend = kinds.find(kind => kind.components.includes('LineChart'))
const table = kinds.find(kind => kind.components.includes('Table'))

const salesJudge = (question: string, evidence: string): Answer =>
  evidence.includes('sales') && (question === trend?.question || question === table?.question) ? 'pass' : 'fail'

describe('notreui component advice', () => {
  it('suggests only names the catalog draws', () => {
    for (const name of kinds.flatMap(kind => kind.components)) assert.strictEqual(Catalog.canonicalName(name), name)
  })

  it('tells agents they may ask only while the setting is on', () => {
    assert.notInclude(instructionsText(), 'notreui.suggest')
    assert.include(instructionsText({ advises: true }), 'notreui.suggest')
  })

  it.effect('names the components the judge picked for the data an agent describes', () =>
    provided(
      Effect.gen(function* () {
        const { suggest, asked } = yield* setup({ componentAdvice: 'decide' }, salesJudge)
        assert.deepStrictEqual((yield* suggest('sales of each shop per month')).components, ['LineChart', 'AreaChart', 'Table', 'Comparison'])
        assert.strictEqual((yield* asked).length, kinds.length)
        assert.deepStrictEqual((yield* suggest('a poem')).components, [])
      }),
    ),
  )

  it.effect('a message a person sends asks the judge nothing and is stored as written', () =>
    provided(
      Effect.gen(function* () {
        const { kernel, asked } = yield* setup({ componentAdvice: 'decide' }, () => 'pass')
        const thread = yield* kernel.invoke(threadsCreate, { title: 'sales' }).pipe(withInvocation(alice))
        const parts = [{ _tag: 'Text' as const, text: 'Show me the sales of each shop' }]
        const sent = yield* kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(alice))
        assert.deepStrictEqual(sent.parts, parts)
        assert.deepStrictEqual(yield* asked, [])
      }),
    ),
  )

  it.effect('off by default: the judge is not asked and the answer says how to turn it on', () =>
    provided(
      Effect.gen(function* () {
        const { kernel, suggest, asked } = yield* setup({}, salesJudge)
        const answer = yield* suggest('sales per month')
        assert.deepStrictEqual(answer.components, [])
        assert.include(answer.note, 'notre config set notreui.componentAdvice decide')
        assert.deepStrictEqual(yield* asked, [])
        const [caller] = yield* kernel.invoke(decisionCallers, {}).pipe(withInvocation(alice))
        assert.strictEqual(caller?.active, false, 'Settings › Decide lists it as off')
      }),
    ),
  )

  for (const answer of ['abstain', 'fault'] as const)
    it.effect(`a judge that answers with ${answer} suggests nothing`, () =>
      provided(
        Effect.gen(function* () {
          const { suggest } = yield* setup({ componentAdvice: 'decide' }, () => answer)
          const given = yield* suggest('sales')
          assert.deepStrictEqual(given.components, [])
          assert.include(given.note, 'No judge answered')
        }),
      ),
    )

  it.effect('answers without a judge loaded', () =>
    provided(
      Effect.gen(function* () {
        const { suggest } = yield* setup({ componentAdvice: 'decide' }, null)
        assert.include((yield* suggest('sales')).note, 'No judge answered')
      }),
    ),
  )

  it.effect('stops waiting for a judge that never answers', () =>
    provided(
      Effect.gen(function* () {
        const { suggest, asked } = yield* setup({ componentAdvice: 'decide' }, () => 'silent')
        const asking = yield* Effect.forkChild(suggest('sales'))
        while ((yield* asked).length === 0) yield* Effect.yieldNow
        yield* TestClock.adjust('8 seconds')
        assert.include((yield* Fiber.join(asking)).note, 'No judge answered')
      }),
    ),
  )
})
