import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, type ScriptedTurn, scriptedModels } from '@notrecode/models'
import { agentTurnPerson } from '@notrecode/runtime-contracts/turn-admission'
import { ComposerSuggestions } from '@notrecode/runtime-contracts/composer-suggestions'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import type { Prompt } from 'effect/ai'
import { nextPromptRead } from '../src/contracts.ts'
import { nextPromptPlugin, type NextPromptOptions } from '../src/plugin.ts'

const alice = human('alice', { correlationId: 'test' })
const bob = human('bob', { correlationId: 'test-bob' })
const coder = agent('coder', { correlationId: 'test-coder' })

type TurnPerson = typeof agentTurnPerson.output.Type

/** The agent loop's answer to whose turn it is, fixed per test: the loop itself is not what is tested here. */
const turnOf = (answer: TurnPerson) =>
  definePlugin({
    id: 'next-prompt-test-turns',
    version: '1.0.0',
    operations: [agentTurnPerson],
    setup: Effect.succeed([contribute(agentTurnPerson).impl({ name: 'fixed', run: () => Effect.succeed(answer) })]),
  })

const aliceTurn: TurnPerson = { _tag: 'Person', person: alice.participant, onlyPerson: true }

const text = (value: string) => [{ _tag: 'Text' as const, text: value }]

interface Options {
  readonly turn?: TurnPerson
  readonly turns?: ReadonlyArray<ScriptedTurn>
  readonly plugin?: NextPromptOptions
}

const scenario = (title: string, options: Options, body: (kernel: KernelShape, prompts: ReadonlyArray<Prompt.Prompt>) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'next-prompt.db')
      yield* Effect.gen(function* () {
        const prompts: Array<Prompt.Prompt> = []
        const kernel = yield* makeKernelWithBus([
          uiHostPlugin(),
          threadsPlugin,
          modelsPlugin(),
          scriptedModels({
            provider: 'scripted',
            models: ['small'],
            price: { inputPerMillion: 1, outputPerMillion: 1 },
            turns: options.turns ?? [{ text: ['Now add a test for it'], usage: { inputTokens: 30, outputTokens: 6 } }],
            onPrompt: prompt => prompts.push(prompt),
          }),
          turnOf(options.turn ?? aliceTurn),
          nextPromptPlugin(options.plugin ?? { model: 'scripted/small' }),
        ])
        yield* body(kernel, prompts)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

/** A thread where alice asked and the agent answered: the shape a prediction follows. */
const answered = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: 'hello' }).pipe(withInvocation(alice))
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: text('write hello.py') }).pipe(withInvocation(alice))
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: text('Created hello.py, which prints hello.') }).pipe(withInvocation(coder))

    return thread.id
  })

describe('next prompt', () => {
  scenario('predicts the person’s next message after their turn, from the thread, with t3code’s instruction', {}, (kernel, prompts) =>
    Effect.gen(function* () {
      const threadId = yield* answered(kernel)
      const read = yield* kernel.invoke(nextPromptRead, { threadId, runId: '' }).pipe(withInvocation(alice))
      assert.strictEqual(read.text, 'Now add a test for it')
      const prompt = prompts[0]!
      const system = prompt.content.find(message => message.role === 'system')
      assert.include(JSON.stringify(system), "Predict the human user's next message")
      assert.include(JSON.stringify(prompt.content), 'Created hello.py')
    }),
  )

  scenario('asks the model once per turn: a second read answers from memory', {}, (kernel, prompts) =>
    Effect.gen(function* () {
      const threadId = yield* answered(kernel)
      yield* kernel.invoke(nextPromptRead, { threadId }).pipe(withInvocation(alice))
      const again = yield* kernel.invoke(nextPromptRead, { threadId }).pipe(withInvocation(alice))
      assert.strictEqual(again.text, 'Now add a test for it')
      assert.strictEqual(prompts.length, 1)
    }),
  )

  scenario('predicts nothing for another person, nor for a turn an agent or automation started', {}, kernel =>
    Effect.gen(function* () {
      const threadId = yield* answered(kernel)
      assert.isNull((yield* kernel.invoke(nextPromptRead, { threadId }).pipe(withInvocation(bob))).text, 'bob is not the thread’s person')
      assert.isNull((yield* kernel.invoke(nextPromptRead, { threadId }).pipe(withInvocation(coder))).text, 'an agent gets none')
    }),
  )

  scenario(
    'a delegated turn runs for an agent: no prediction, no model request',
    { turn: { _tag: 'Person', person: coder.participant, onlyPerson: true } },
    (kernel, prompts) =>
      Effect.gen(function* () {
        const threadId = yield* answered(kernel)
        assert.isNull((yield* kernel.invoke(nextPromptRead, { threadId }).pipe(withInvocation(alice))).text)
        assert.strictEqual(prompts.length, 0)
      }),
  )

  scenario('a turn someone else also wrote into gets none', { turn: { ...aliceTurn, onlyPerson: false } }, kernel =>
    Effect.gen(function* () {
      const threadId = yield* answered(kernel)
      assert.isNull((yield* kernel.invoke(nextPromptRead, { threadId }).pipe(withInvocation(alice))).text)
    }),
  )

  scenario('an unanswered message gets none: the person spoke last', {}, (kernel, prompts) =>
    Effect.gen(function* () {
      const thread = yield* kernel.invoke(threadsCreate, { title: 'waiting' }).pipe(withInvocation(alice))
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: text('write hello.py') }).pipe(withInvocation(alice))
      assert.isNull((yield* kernel.invoke(nextPromptRead, { threadId: thread.id }).pipe(withInvocation(alice))).text)
      assert.strictEqual(prompts.length, 0)
    }),
  )

  scenario(
    'a model that declines offers nothing',
    { turns: [{ text: ['No clear next step, so no suggestion.'], usage: { inputTokens: 30, outputTokens: 9 } }] },
    kernel =>
      Effect.gen(function* () {
        const threadId = yield* answered(kernel)
        assert.isNull((yield* kernel.invoke(nextPromptRead, { threadId }).pipe(withInvocation(alice))).text)
      }),
  )

  scenario('without a model nothing is predicted', { plugin: {} }, (kernel, prompts) =>
    Effect.gen(function* () {
      const threadId = yield* answered(kernel)
      assert.isNull((yield* kernel.invoke(nextPromptRead, { threadId }).pipe(withInvocation(alice))).text)
      assert.strictEqual(prompts.length, 0)
    }),
  )

  scenario('offers itself to the empty composer through the composer seam', {}, kernel =>
    Effect.gen(function* () {
      const entries = yield* kernel.invoke(uiContributions, { evaluated: false }).pipe(withInvocation(alice))
      const found = ComposerSuggestions.of(entries)
      assert.deepStrictEqual(
        found.map(entry => [entry.plugin, entry.offers, entry.query.operation]),
        [['next-prompt', 'empty', 'nextPrompt.read']],
      )
    }),
  )
})
