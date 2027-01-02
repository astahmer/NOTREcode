import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { messagesList, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { UndeclaredTools } from '@notrecode/tools-core/unasked'
import { Effect, Schema } from 'effect'
import type { DelegationOptions } from '../src/plugin.ts'
import { delegationSuggestTasks, SuggestedTasks } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

/**
 * `delegation.suggestTasks` posts one card of follow-up tasks in a thread: one message carrying the
 * `delegation.suggestedTasks` part with one id per task. It starts nothing and spends nothing; the setting
 * `delegation.suggestedTasks.enabled` turns its tool off.
 */

const database = temporaryDatabase('delegation-suggested-tasks.db')

const alice = human('alice', { correlationId: 'test-suggest' })
const lead: Invocation = { participant: { id: 'lead', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } }, scope: {}, correlationId: 'lead' }

const exposureBase = definePlugin({
  id: 'fixture-exposure',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const input: typeof delegationSuggestTasks.input.Type = {
  thread: '',
  tasks: [
    { title: 'Add the changelog', prompt: 'Write the changelog entry.\nThen commit it.' },
    { title: 'Check the failing test', prompt: 'Find why the test is red.', folder: '/work/project' },
  ],
}

describe('delegation.suggestTasks', () => {
  it.effect('posts one message with the part and one id per task, and starts nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, delegationPlugin()])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Planning' }).pipe(withInvocation(alice))
      const sent = yield* kernel.invoke(delegationSuggestTasks, { ...input, thread: thread.id }).pipe(withInvocation(lead))
      assert.isAbove(sent.messageId.length, 0)
      assert.deepStrictEqual(
        sent.tasks.map(task => [task.id, task.title, task.folder]),
        [
          ['task-1', 'Add the changelog', undefined],
          ['task-2', 'Check the failing test', '/work/project'],
        ],
      )
      assert.notStrictEqual(sent.tasks[0]?.id, sent.tasks[1]?.id)

      const messages = (yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(lead))).messages
      assert.lengthOf(messages, 1, 'one suggestion message, nothing else')
      assert.strictEqual(messages[0]?.id, sent.messageId)
      const part = messages[0]?.parts.find(entry => entry._tag === 'Extension' && entry.kind === 'delegation.suggestedTasks')
      assert.isDefined(part, 'the message carries the suggestedTasks part')
      if (part?._tag !== 'Extension') return
      const decoded = Schema.decodeUnknownSync(SuggestedTasks)(part.data)
      assert.deepStrictEqual(decoded, { tasks: sent.tasks })
      // Nothing started: the thread it suggested into is the only thread there is.
      const threads = (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(lead))).threads
      assert.deepStrictEqual(
        threads.map(each => each.id),
        [thread.id],
      )
    }).pipe(Effect.provide(database), Effect.scoped),
  )

  it.effect('an agent’s suggestion asks nobody: the approval rules list it as work inside the thread', () =>
    Effect.sync(() => {
      // A changing tool the rules know nothing about asks a person in general words; a card that starts nothing must not.
      assert.isFalse(UndeclaredTools.possible(delegationSuggestTasks))
    }),
  )

  it.effect('more than 8 tasks are refused', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, delegationPlugin()])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Planning' }).pipe(withInvocation(alice))
      const nine = Array.from({ length: 9 }, (_, index) => ({ title: `Task ${index + 1}`, prompt: `Do task ${index + 1}.` }))
      const refused = yield* Effect.flip(kernel.invokeEncoded(delegationSuggestTasks.id, { thread: thread.id, tasks: nine }).pipe(withInvocation(lead)))
      assert.strictEqual(refused._tag, 'InvalidInput')
    }).pipe(Effect.provide(database), Effect.scoped),
  )

  it.effect('setting suggestedTasks.enabled off removes the suggestTasks tool', () =>
    Effect.gen(function* () {
      const exposed = (options: DelegationOptions) =>
        Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([exposureBase, delegationPlugin(options)])
          return yield* kernel.invoke(toolsExposed, {})
        }).pipe(Effect.provide(database), Effect.scoped)
      const on = yield* exposed({})
      const foundOn = on.find(entry => entry._tag === 'Tool' && entry.operation === delegationSuggestTasks.id)
      assert.isDefined(foundOn, 'on by default: every channel offers delegation.suggestTasks')
      const off = yield* exposed({ suggestedTasks: { enabled: false } })
      assert.isUndefined(off.find(entry => entry._tag === 'Tool' && entry.operation === delegationSuggestTasks.id))
    }),
  )
})
