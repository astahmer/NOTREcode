import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { runsList } from '@notrecode/runs/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { chatBridgeBind, chatBridgeCatchUp, chatBridgePause, chatBridgeResume, chatBridgeThread } from '../src/index.ts'
import { messagesOf, serving, session, textOf } from './harness.ts'

const say = (id: string, text: string, authorId = 'discord-owner') => ({ id, place: 'place-1', guild: 'guild-1', authorId, authorName: authorId, text })

describe('Discord catch-up', () => {
  it.live(
    'contributes its pause and catch-up row to the thread composer dock',
    () =>
      session({}, ({ kernel }) =>
        Effect.gen(function* () {
          const entries = yield* kernel.invoke(uiContributions, { slot: 'thread.composer.dock' })
          assert.include(
            entries.map(entry => entry.plugin),
            'chat-bridge',
          )
        }),
      ),
    20_000,
  )
  it.live(
    'records missed messages in order and offers exactly one turn for allowed authors',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'Paused' })).id
          yield* kernel.invoke(chatBridgeBind, { thread })
          yield* chat.nextPost
          yield* kernel.invoke(chatBridgePause, { thread })
          yield* chat.nextPost
          yield* chat.offline(say('1', 'first missed'))
          yield* chat.offline(say('2', 'guest message', 'guest'))
          yield* chat.offline(say('3', 'second missed'))
          yield* kernel.invoke(chatBridgeResume, { thread })
          yield* chat.nextPost

          const messages = yield* messagesOf(kernel, thread)
          assert.deepStrictEqual(messages.map(textOf), [
            'discord-owner (Discord): first missed',
            'guest (Discord): guest message',
            'discord-owner (Discord): second missed',
          ])
          assert.strictEqual((yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' })).length, 0)
          const state = yield* kernel.invoke(chatBridgeThread, { thread })
          assert.deepStrictEqual(state.offer, { through: '3', count: 2 })
          yield* kernel.invoke(chatBridgeCatchUp, { thread, through: '3', action: 'run' })
          assert.include((yield* chat.nextPost).text, 'parser fixed')
          assert.strictEqual((yield* kernel.invoke(chatBridgeCatchUp, { thread, through: '3', action: 'run' })).decided, false)
          assert.strictEqual((yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' })).length, 1)
        }),
      ),
    20_000,
  )

  it.live(
    'starts from the stored cursor when the listener returns; dismiss does not start a turn',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'Offline' })).id
          yield* kernel.invoke(chatBridgeBind, { thread })
          yield* chat.nextPost
          yield* chat.offline(say('1', 'before restart'))
          yield* Effect.scoped(serving(kernel))
          yield* chat.offline(say('2', 'while the server was down'))
          yield* serving(kernel)
          assert.deepStrictEqual(chat.historyReads, ['place-1', '1'])
          assert.strictEqual((yield* messagesOf(kernel, thread)).length, 2)
          assert.deepStrictEqual((yield* kernel.invoke(chatBridgeThread, { thread })).offer, { through: '2', count: 2 })
          assert.strictEqual((yield* kernel.invoke(chatBridgeCatchUp, { thread, through: '1', action: 'dismiss' })).decided, false)
          assert.strictEqual((yield* kernel.invoke(chatBridgeCatchUp, { thread, through: '2', action: 'dismiss' })).decided, true)
          assert.isNull((yield* kernel.invoke(chatBridgeThread, { thread })).offer)
          assert.strictEqual((yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' })).length, 0)
        }),
      ),
    20_000,
  )
})
