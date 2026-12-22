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
import { type MessagePart, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { cardQuestion, kinds, suggestedPartKind, suggestionLine } from '../src/component-advice.ts'
import type { NotreUiOptions } from '../src/options.ts'
import { notreuiPlugin } from '../src/plugin.ts'
import { Catalog } from '../src/ui/registry.ts'

/** The judge's suggestion of components: what a person's message carries to the agent, and what it costs. */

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

const texts = (parts: ReadonlyArray<MessagePart>) => parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))

const chat = (options: NotreUiOptions, answer: ((question: string, evidence: string) => Answer) | null) =>
  Effect.gen(function* () {
    const asked = yield* Ref.make<ReadonlyArray<string>>([])
    const kernel = yield* makeKernelWithBus([threadsPlugin, notreuiPlugin(options), ...(answer === null ? [] : [judge(asked, answer)])])
    const thread = yield* kernel.invoke(threadsCreate, { title: 'sales' }).pipe(withInvocation(alice))
    const send = (text: string, as = alice, extra: ReadonlyArray<MessagePart> = []) =>
      kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }, ...extra] }).pipe(withInvocation(as))

    return { kernel, send, asked: Ref.get(asked) }
  })

const provided = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.scoped, Effect.provide(temporaryDatabase('notreui-advice.db')), Effect.provide(NodeServices.layer))

const trend = kinds.find(kind => kind.components.includes('LineChart'))
const table = kinds.find(kind => kind.components.includes('Table'))

/** A card suits a message about sales; its answer holds a trend and a table. */
const salesJudge = (question: string, evidence: string): Answer =>
  evidence.includes('sales') && (question === cardQuestion || question === trend?.question || question === table?.question) ? 'pass' : 'fail'

describe('notreui component advice', () => {
  it('suggests only names the catalog draws', () => {
    for (const name of kinds.flatMap(kind => kind.components)) assert.strictEqual(Catalog.canonicalName(name), name)
  })

  it.effect('hands the agent the components the judge picked, out of the person`s bubble', () =>
    provided(
      Effect.gen(function* () {
        const { send, asked } = yield* chat({ componentAdvice: 'decide' }, salesJudge)
        const sent = yield* send('Show me the sales of each shop this month')
        const line = suggestionLine(['LineChart', 'AreaChart', 'Table', 'Comparison'])
        assert.deepStrictEqual(texts(sent.parts), ['Show me the sales of each shop this month', line])
        assert.isTrue(sent.parts.some(part => part._tag === 'Text' && part.text === line && part.audience === 'agent'))
        assert.strictEqual((yield* asked).length, 1 + kinds.length)
      }),
    ),
  )

  it.effect('an ordinary message costs one question and changes nothing', () =>
    provided(
      Effect.gen(function* () {
        const { send, asked } = yield* chat({ componentAdvice: 'decide' }, salesJudge)
        assert.deepStrictEqual(texts((yield* send('Rename this function')).parts), ['Rename this function'])
        assert.deepStrictEqual(yield* asked, [cardQuestion])
      }),
    ),
  )

  it.effect('asks nothing by default', () =>
    provided(
      Effect.gen(function* () {
        const off = yield* chat({}, salesJudge)
        assert.deepStrictEqual(texts((yield* off.send('sales?')).parts), ['sales?'])
        assert.deepStrictEqual(yield* off.asked, [])
        const [caller] = yield* off.kernel.invoke(decisionCallers, {}).pipe(withInvocation(alice))
        assert.strictEqual(caller?.active, false, 'Settings › Decide lists it as off')
      }),
    ),
  )

  it.effect('skips an agent and a retried send', () =>
    provided(
      Effect.gen(function* () {
        const on = yield* chat({ componentAdvice: 'decide' }, salesJudge)
        yield* on.send('sales are up', bot)
        yield* on.send('sales?', alice, [{ _tag: 'Extension', kind: suggestedPartKind, data: { components: ['Table'] } }])
        assert.deepStrictEqual(yield* on.asked, [])
        const [caller] = yield* on.kernel.invoke(decisionCallers, {}).pipe(withInvocation(alice))
        assert.strictEqual(caller?.active, true)
      }),
    ),
  )

  for (const answer of ['abstain', 'fault'] as const)
    it.effect(`a judge that answers with ${answer} leaves the message as it was`, () =>
      provided(
        Effect.gen(function* () {
          const { send } = yield* chat({ componentAdvice: 'decide' }, () => answer)
          assert.deepStrictEqual(texts((yield* send('sales?')).parts), ['sales?'])
        }),
      ),
    )

  it.effect('sends without a judge loaded', () =>
    provided(
      Effect.gen(function* () {
        const { send } = yield* chat({ componentAdvice: 'decide' }, null)
        assert.deepStrictEqual(texts((yield* send('sales?')).parts), ['sales?'])
      }),
    ),
  )

  it.effect('stops waiting for a judge that never answers', () =>
    provided(
      Effect.gen(function* () {
        const { send, asked } = yield* chat({ componentAdvice: 'decide' }, () => 'silent')
        const sending = yield* Effect.forkChild(send('sales?'))
        while ((yield* asked).length === 0) yield* Effect.yieldNow
        yield* TestClock.adjust('8 seconds')
        assert.deepStrictEqual(texts((yield* Fiber.join(sending)).parts), ['sales?'])
      }),
    ),
  )
})
