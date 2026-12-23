import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { type Message, type MessagePart, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { postOnce } from '../src/post-once.ts'

const database = temporaryDatabase('post-once.db')
const alice = human('alice')
const claude = agent('claude')
const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })

const bodies = (messages: ReadonlyArray<Message>) => messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))

describe('postOnce', () => {
  it.effect('finds the message it already posted behind 60 newer ones', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Long turn' }).pipe(withInvocation(alice))
      const step = postOnce({ threadId: thread.id, parts: [text('step')], key: 'run-1:step-1', as: claude }).pipe(Effect.provideService(Kernel, kernel))
      const first = yield* step
      yield* Effect.forEach(
        Array.from({ length: 60 }, (_, index) => `filler ${index}`),
        value => kernel.invoke(messagesSend, { thread: thread.id, parts: [text(value)] }).pipe(withInvocation(alice)),
      )

      const again = yield* step
      assert.strictEqual(again.id, first.id, 'the re-run returns the message it already posted')
      const page = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 500 })
      assert.lengthOf(page.messages, 61, 'and posts nothing a second time')
      assert.deepStrictEqual(
        bodies(page.messages).filter(body => body === 'step'),
        ['step'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a message another run made of the same line is answered with theirs, and nothing is posted', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Two readers' }).pipe(withInvocation(alice))
      const post = (key: string, once: string) =>
        postOnce({ threadId: thread.id, parts: [text(once)], key, once, as: claude }).pipe(Effect.provideService(Kernel, kernel))
      const theirs = yield* post('run-1:7.0/1', 'session-a:7.0/parts')
      const mine = yield* post('run-2:7.0/1', 'session-a:7.0/parts')
      assert.deepStrictEqual([mine.id, mine.correlationId], [theirs.id, 'run-1:7.0/1'])
      yield* post('run-2:8.0/1', 'session-a:8.0/parts')
      const page = yield* kernel.invoke(messagesList, { thread: thread.id })
      assert.deepStrictEqual(bodies(page.messages), ['session-a:7.0/parts', 'session-a:8.0/parts'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a line of a CLI session posted again after a crash is stored once, with no look-up before the write', () =>
    Effect.gen(function* () {
      const looked: Array<string | undefined> = []
      const lists = definePlugin({
        id: 'fixture-message-lists',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(messagesList).around({
            name: 'lists',
            wrap: next => input =>
              Effect.andThen(
                Effect.sync(() => looked.push(input.correlationId)),
                next(input),
              ),
          }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, lists])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Crashed turn' }).pipe(withInvocation(alice))
      const line = postOnce({ threadId: thread.id, parts: [text('line')], key: 'run-1:7.0/1', once: 'session-a:7.0/parts', as: claude }).pipe(
        Effect.provideService(Kernel, kernel),
      )
      const first = yield* line
      const again = yield* line
      assert.deepStrictEqual([again.id, again.correlationId], [first.id, 'run-1:7.0/1'])
      assert.deepStrictEqual(looked, [])
      assert.deepStrictEqual(bodies((yield* kernel.invoke(messagesList, { thread: thread.id })).messages), ['line'])
    }).pipe(Effect.provide(database)),
  )
})
