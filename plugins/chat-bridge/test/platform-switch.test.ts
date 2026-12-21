import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { chatBridgeBind, chatBridgeBindings, chatBridgeThread } from '../src/index.ts'
import { serving, session } from './harness.ts'

/**
 * Multiplayer M57 (D140 PROPOSED): an installation that moves `chat-bridge.platform` from Discord to Slack keeps the
 * mirrors Discord opened in its database. Each binding carries the platform it was opened on, and the bridge reads and
 * posts only its own platform's: Slack is never asked to post into a Discord thread, nor to read its history.
 */
const timeout = 25_000

describe('a bridge reads only its own platform’s mirrors (M57)', () => {
  it.live(
    'after switching from Discord to Slack, the Discord mirror is neither read, listed nor posted to; binding the thread again opens it on Slack',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-chat-bridge-switch-' }), 'home')
        const discordThread = yield* session({ home }, ({ kernel, chat }) =>
          Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'Bridged on Discord' })
            const { binding } = yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
            yield* chat.nextPost
            assert.strictEqual(binding.platform, 'discord')

            return thread.id
          }),
        )
        yield* session({ home, platform: 'slack' }, ({ kernel, chat }) =>
          Effect.gen(function* () {
            yield* serving(kernel)
            assert.deepStrictEqual(chat.historyReads, [], 'the Discord thread’s history is not read through Slack')
            assert.deepStrictEqual((yield* kernel.invoke(chatBridgeBindings, {})).bindings, [], 'Slack lists no Discord mirror')
            assert.deepStrictEqual(yield* kernel.invoke(chatBridgeThread, { thread: discordThread }), { pause: null, offer: null })

            const slackThread = yield* kernel.invoke(threadsCreate, { title: 'Bridged on Slack' })
            const { binding: slackBinding } = yield* kernel.invoke(chatBridgeBind, { thread: slackThread.id })
            assert.strictEqual(slackBinding.platform, 'slack')
            yield* chat.nextPost
            // Written first: were the Discord mirror still read, its line would reach Slack before the Slack thread's.
            yield* kernel.invoke(messagesSend, { thread: discordThread, parts: [{ _tag: 'Text', text: 'for discord only' }] })
            yield* kernel.invoke(messagesSend, { thread: slackThread.id, parts: [{ _tag: 'Text', text: 'for slack' }] })
            const next = yield* chat.nextPost
            assert.include(next.text, 'for slack')
            assert.strictEqual(next.place, slackBinding.place)
            assert.isFalse(
              chat.posts.some(post => post.text.includes('for discord only') || post.place === 'place-1'),
              'nothing is posted to the Discord thread',
            )

            const rebound = yield* kernel.invoke(chatBridgeBind, { thread: discordThread })
            assert.isTrue(rebound.created, 'binding it again on Slack opens a Slack thread for it')
            assert.strictEqual(rebound.binding.platform, 'slack')
            assert.strictEqual(rebound.binding.place, 'slack-place-2')
          }),
        )
        yield* session({ home }, ({ kernel }) =>
          Effect.gen(function* () {
            const listed = (yield* kernel.invoke(chatBridgeBindings, {})).bindings
            assert.deepStrictEqual(listed, [], 'the Discord mirror was superseded when the thread was bound on Slack; Discord lists none')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
