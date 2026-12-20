import { assert, describe, it } from '@effect/vitest'
import { messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'
import { chatBridgeBind, chatBridgeBindings, chatBridgeChannelsAdd, chatBridgeMove } from '../src/index.ts'
import { messagesOf, serving, session, textOf } from './harness.ts'

const timeout = 20_000

describe('mirrors in several channels and servers', () => {
  it.live(
    'tells a polling listener which watched place is a mirror and which a channel, so a routed relay owns only the mirrors',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Mirrored' })
          yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeChannelsAdd, { channels: ['channel-2'] })
          const places = yield* chat.places
          assert.deepStrictEqual(
            places.map(place => [place.place, place.kind]),
            [
              ['place-1', 'mirror'],
              ['channel-2', 'channel'],
            ],
          )
        }),
      ),
    timeout,
  )

  it.live(
    'binds each thread into the channel and server it names, the configured ones by default',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const first = yield* kernel.invoke(threadsCreate, { title: 'Default channel' })
          const second = yield* kernel.invoke(threadsCreate, { title: 'Other server' })
          yield* kernel.invoke(chatBridgeBind, { thread: first.id })
          yield* kernel.invoke(chatBridgeBind, { thread: second.id, channel: 'channel-9', guild: 'guild-9' })
          assert.deepStrictEqual(chat.opened, [
            { name: 'Default channel', channel: undefined, guild: undefined },
            { name: 'Other server', channel: 'channel-9', guild: 'guild-9' },
          ])
          const bindings = (yield* kernel.invoke(chatBridgeBindings, {})).bindings.map(binding => ({
            thread: binding.thread,
            channel: binding.channel,
            guild: binding.guild,
          }))
          assert.deepStrictEqual(bindings, [
            { thread: first.id, channel: 'channel-1', guild: 'guild-1' },
            { thread: second.id, channel: 'channel-9', guild: 'guild-9' },
          ])
          yield* serving(kernel)
          assert.deepStrictEqual(chat.listenedGuilds(), ['guild-1', 'guild-9'], 'the listener is told every server a mirror lives in')
        }),
      ),
    timeout,
  )

  it.live(
    'moves a mirror to another channel only with confirm, leaves a pointer in the old thread, and listens in the new one only',
    () =>
      session({}, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Moving' })
          yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
          yield* chat.nextPost
          yield* serving(kernel)
          const preview = yield* kernel.invoke(chatBridgeMove, { thread: thread.id, channel: 'channel-2' })
          assert.isFalse(preview.moved)
          assert.strictEqual(preview.binding.place, 'place-1', 'a preview changes nothing')
          const moved = yield* kernel.invoke(chatBridgeMove, { thread: thread.id, channel: 'channel-2', confirm: true })
          assert.isTrue(moved.moved)
          assert.deepInclude(moved.binding, { place: 'place-2', channel: 'channel-2', guild: 'guild-1' })
          const pointer = yield* chat.nextPost
          assert.strictEqual(pointer.place, 'place-1')
          assert.include(pointer.text, 'https://chat.test/place-2')
          const header = yield* chat.nextPost
          assert.strictEqual(header.place, 'place-2')
          yield* chat.say({ id: 'd-old', place: 'place-1', guild: 'guild-1', authorId: 'guest', authorName: 'guest', text: 'in the old thread' })
          yield* chat.say({ id: 'd-new', place: 'place-2', guild: 'guild-1', authorId: 'guest', authorName: 'guest', text: 'in the new thread' })
          yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
            Stream.filter(event =>
              event._tag === 'Delta'
                ? textOf(event.message).includes('in the new thread')
                : event._tag === 'Snapshot' && event.messages.some(each => textOf(each).includes('in the new thread')),
            ),
            Stream.runHead,
            Effect.timeout('6 seconds'),
          )
          const fromChat = (yield* messagesOf(kernel, thread.id)).filter(message => message.author.id === 'chat-bridge').map(textOf)
          assert.deepStrictEqual(fromChat, ['guest (Discord): in the new thread'], 'the old thread is no longer a mirror')
        }),
      ),
    timeout,
  )
})
