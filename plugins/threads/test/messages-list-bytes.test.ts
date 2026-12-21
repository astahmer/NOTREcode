import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { Effect } from 'effect'
import { type Message, messagesList } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { createThread, database, send } from './harness.ts'

/** One page of `messages.list`, named so the walk's cursor and page keep their types. */
type Page = typeof messagesList.output.Type

/** 20 kB of text: the size of one tool result in a real thread. */
const heavy = (index: number) => `message ${index}: ${'the reader walks this thread a page at a time. '.repeat(450)}`

const bytesOf = (messages: ReadonlyArray<Message>) => new TextEncoder().encode(JSON.stringify(messages)).length

describe('messages.list with a byte bound', () => {
  it.layer(database)(it => {
    it.effect('stops the page at maxBytes and its cursor continues, with no message twice and none skipped', () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const thread = yield* createThread(kernel)
        yield* Effect.forEach(
          Array.from({ length: 10 }, (_, index) => heavy(index)),
          text => send(kernel, thread.id, text),
        )

        const unbounded = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 10 })
        assert.lengthOf(unbounded.messages, 10, 'without a bound, one page holds every message `limit` asks for')
        assert.isAbove(bytesOf(unbounded.messages), 200_000, 'and that page weighs what the messages weigh')

        const first = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 10, maxBytes: 50_000 })
        assert.isBelow(bytesOf(first.messages), 60_000, 'a bounded page answers about what its reader can hold')
        assert.isNotEmpty(first.messages, 'and always at least one message')
        assert.isNotNull(first.next, 'the rest of the thread is the next page')

        const walked = [...first.messages]
        let cursor: number | null = first.next
        while (cursor !== null) {
          const next: Page = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 10, maxBytes: 50_000, cursor })
          assert.isBelow(bytesOf(next.messages), 60_000, 'every page of the walk is bounded')
          walked.push(...next.messages)
          cursor = next.next
        }

        assert.deepStrictEqual(
          walked.map(message => message.seq),
          unbounded.messages.map(message => message.seq),
          'the walk holds every message once, in order',
        )
      }),
    )

    it.effect('keeps a message heavier than the bound on its own page instead of looping on it', () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const thread = yield* createThread(kernel)
        yield* send(kernel, thread.id, heavy(1))
        yield* send(kernel, thread.id, heavy(2))

        const page = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 10, maxBytes: 1 })
        assert.lengthOf(page.messages, 1, 'the bound never empties a page')
        assert.strictEqual(page.next, page.messages[0]?.seq, 'and the next page starts after the one it answered')
      }),
    )
  })
})
