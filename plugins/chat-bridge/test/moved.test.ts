import { assert, describe, it } from '@effect/vitest'
import { runsList } from '@notrecode/runs/contracts'
import { Effect } from 'effect'
import { threadsCreate } from '@notrecode/threads/contracts'
import { chatBridgeBind, chatBridgeBindings } from '../src/index.ts'
import { messagesOf, serving, session, textOf } from './harness.ts'

/**
 * Multiplayer M50 (D127 PROPOSED): when the NOTREcode server holding a Discord conversation stays offline past the
 * relay's failover window, the relay hands the conversation to another server listening in that Discord server. Its
 * messages say so (`moved`): this server adopts the chat thread as it is, filed under the channel it listens in there,
 * opens nothing new on the platform, and from then on the conversation is an ordinary mirror here.
 */
const timeout = 20_000
const owner = 'discord-owner'

describe('a conversation moved here by failover', () => {
  it.live(
    'is adopted: a new thread bound to the same chat thread, its message recorded and answered there, nothing opened',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* serving(kernel)
          const moved = { url: 'https://chat.test/held-77' }
          yield* chat.say({ id: 'm1', place: 'held-77', guild: 'guild-1', authorId: owner, authorName: owner, text: 'still there?\nthe deploy', moved })
          const answer = yield* chat.nextPost
          assert.strictEqual(answer.place, 'held-77', 'answered where people already are')
          assert.deepStrictEqual(chat.opened, [], 'no new chat thread')
          const bindings = (yield* kernel.invoke(chatBridgeBindings, {})).bindings
          assert.deepStrictEqual(
            bindings.map(binding => ({ place: binding.place, channel: binding.channel, guild: binding.guild, url: binding.url, name: binding.name })),
            [{ place: 'held-77', channel: 'channel-1', guild: 'guild-1', url: 'https://chat.test/held-77', name: 'still there?' }],
          )
          const thread = bindings[0]?.thread ?? ''
          assert.deepStrictEqual((yield* messagesOf(kernel, thread)).filter(each => each.author.id === 'chat-bridge').map(textOf), [
            'discord-owner (Discord): still there?\nthe deploy',
          ])
          assert.lengthOf(yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' }), 1)
          assert.deepInclude(
            (yield* chat.places).map(place => [place.place, place.kind]),
            ['held-77', 'mirror'],
            'its own conversation in the watch list: the relay keeps it here',
          )
          yield* chat.say({ id: 'm2', place: 'held-77', guild: 'guild-1', authorId: owner, authorName: owner, text: 'and again', moved })
          yield* chat.nextPost
          assert.lengthOf((yield* kernel.invoke(chatBridgeBindings, {})).bindings, 1, 'adopted once')
        }),
      ),
    timeout,
  )

  it.live(
    'reads the chat thread’s earlier messages first (M60): the new server’s agent sees what was said before the move, and none of it is posted back',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* serving(kernel)
          yield* chat.offline({ id: 'e1', place: 'held-88', guild: 'guild-1', authorId: owner, authorName: 'ada', text: 'the build is red on main' })
          yield* chat.offline({
            id: 'e2',
            place: 'held-88',
            guild: 'guild-1',
            authorId: 'bot',
            authorName: 'notrebot',
            text: '**Agent**\nthe lockfile drifted',
          })
          const moved = { url: 'https://chat.test/held-88' }
          yield* chat.say({ id: 'm1', place: 'held-88', guild: 'guild-1', authorId: owner, authorName: owner, text: 'is it fixed?', moved })
          const answer = yield* chat.nextPost
          assert.strictEqual(answer.place, 'held-88')
          assert.deepStrictEqual(chat.earlierReads, ['m1'], 'read once, up to the moved message')
          const thread = (yield* kernel.invoke(chatBridgeBindings, {})).bindings[0]?.thread ?? ''
          const bridged = (yield* messagesOf(kernel, thread)).filter(each => each.author.id === 'chat-bridge').map(textOf)
          assert.lengthOf(bridged, 2)
          assert.match(bridged[0] ?? '', /^Earlier in this Discord thread/u)
          assert.include(bridged[0] ?? '', 'ada: the build is red on main')
          assert.include(bridged[0] ?? '', 'notrebot (bot): **Agent**\nthe lockfile drifted')
          assert.strictEqual(bridged[1], 'discord-owner (Discord): is it fixed?', 'the moved message comes after the history')
          assert.isFalse(
            chat.posts.some(post => post.text.includes('the build is red')),
            'the history stays in notrecode: it is never mirrored back to the chat',
          )
          assert.lengthOf(yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' }), 1, 'one turn, for the moved message')
        }),
      ),
    timeout,
  )

  it.live(
    'is not adopted without the hand-over, nor in a Discord server this one listens in no channel of',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* serving(kernel)
          yield* chat.say({ id: 'm1', place: 'held-1', guild: 'guild-1', authorId: owner, authorName: owner, text: 'not moved' })
          yield* chat.say({ id: 'm2', place: 'held-2', guild: 'guild-5', authorId: owner, authorName: owner, text: 'elsewhere', moved: { url: 'u' } })
          yield* chat.say({ id: 'm3', place: 'channel-1', guild: 'guild-1', authorId: owner, authorName: owner, text: 'marker' })
          // Handled in order: the marker's mirror is the first and only one.
          assert.strictEqual((yield* chat.nextPost).place, 'place-1')
          assert.deepStrictEqual(
            (yield* kernel.invoke(chatBridgeBindings, {})).bindings.map(binding => binding.place),
            ['place-1'],
          )
        }),
      ),
    timeout,
  )
})

describe('a conversation failover moved away from this server while it was off', () => {
  it.live(
    'is let go before recovery: no history read, nothing recorded or answered here, and it leaves the watch list',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'held here' })).id
          const bound = yield* kernel.invoke(chatBridgeBind, { thread })
          yield* chat.nextPost
          const place = bound.binding.place
          // While this server was off, the relay moved the conversation and its new owner answered in it.
          yield* chat.offline({ id: 'm9', place, guild: 'guild-1', authorId: owner, authorName: owner, text: 'answered by the new server' })
          yield* chat.movedWhileAway([place])
          const posted = chat.posts.length
          yield* serving(kernel)
          assert.deepStrictEqual((yield* kernel.invoke(chatBridgeBindings, {})).bindings, [], 'the binding is gone')
          assert.deepStrictEqual(chat.historyReads, [], 'its Discord history was not read again')
          assert.notInclude((yield* messagesOf(kernel, thread)).map(textOf).join('\n'), 'answered by the new server')
          assert.lengthOf(chat.posts, posted, 'nothing answered beside the new owner')
          assert.notInclude(
            (yield* chat.places).map(each => each.place),
            place,
            'the relay is no longer asked to read it',
          )
        }),
      ),
    timeout,
  )

  it.live(
    'a moved place this server does not mirror changes nothing',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'kept' })).id
          yield* kernel.invoke(chatBridgeBind, { thread })
          yield* chat.nextPost
          yield* chat.movedWhileAway(['someone-elses'])
          yield* serving(kernel)
          assert.lengthOf((yield* kernel.invoke(chatBridgeBindings, {})).bindings, 1)
        }),
      ),
    timeout,
  )
})

describe('a slash command or a button in a conversation that just moved here', () => {
  it.live(
    'says the conversation moved and what to do, instead of claiming it was never mirrored',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* serving(kernel)
          const command = yield* chat.command({ id: 'c1', kind: 'run', name: 'model', value: 'opus', place: 'held-9', authorId: owner, moved: true })
          assert.strictEqual(command._tag, 'Reply')
          assert.include(command._tag === 'Reply' ? command.text : '', 'moved to this NOTREcode server')
          const press = yield* chat.press({ id: 'p1', button: 'notre:run:r-1:approve', place: 'held-9', authorId: owner, moved: true })
          assert.strictEqual(press._tag, 'Reply')
          assert.include(press.text, 'before it moved')
          const plain = yield* chat.command({ id: 'c2', kind: 'run', name: 'model', value: 'opus', place: 'held-9', authorId: owner })
          assert.include(plain._tag === 'Reply' ? plain.text : '', 'not mirrored', 'without the hand-over, as before')
        }),
      ),
    timeout,
  )
})
