import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { withInvocation } from '@notrecode/kernel/invocation'
import { statementPlans } from '@notrecode/storage/testing'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { messagesList, messagesSend, threadsArchive, threadsSearch } from '../src/contracts.ts'
import { makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { agent, createThread, database, send } from './harness.ts'

const search = (kernel: KernelShape, thread: string, query: string, limit?: number) =>
  kernel.invoke(threadsSearch, { thread, query, ...(limit === undefined ? {} : { limit }) })

const assertOneThread = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const thread = yield* createThread(kernel, { title: 'Landing queue' })
    const other = yield* createThread(kernel, { title: 'Other' })
    const rule = yield* send(
      kernel,
      thread.id,
      `${'Before that, the build. '.repeat(20)}Never restart the queue on a friday, ask first. ${'After that, the rest. '.repeat(20)}`,
    )
    const queue = yield* send(kernel, thread.id, 'the queue is slow today', agent)
    yield* send(kernel, thread.id, 'unrelated words')
    yield* send(kernel, other.id, 'friday queue friday queue')
    yield* kernel
      .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'ToolResult', callId: 'c1', output: 'marker-in-output', isError: false }] })
      .pipe(withInvocation(agent))

    const found = yield* search(kernel, thread.id, 'queue friday')
    assert.deepStrictEqual(
      found.hits.map(hit => [hit.thread.id, hit.matches, hit.messages?.map(message => message.id)]),
      [[thread.id, 2, [rule.id, queue.id]]],
      'only this thread, without its title, the message with the rare word first',
    )
    const [best, second] = found.hits[0]?.messages ?? []
    assert.include(best?.snippet ?? '', 'Never restart the queue on a friday, ask first.')
    assert.isBelow(best?.snippet.length ?? 0, 340)
    assert.deepStrictEqual([best?.author.id, second?.author.id], ['alice', 'claude'])
    assert.strictEqual(best?.at, rule.at)

    const opened = yield* kernel.invoke(messagesList, { thread: thread.id, around: best?.id ?? '', limit: 4 })
    assert.include(
      opened.messages.map(message => message.id),
      rule.id,
      'the id opens the message where it was said',
    )

    const capped = yield* search(kernel, thread.id, 'queue friday', 1)
    assert.deepStrictEqual([capped.hits[0]?.matches, capped.hits[0]?.messages?.length], [2, 1], 'the limit counts messages, `matches` counts all')

    const sentence = yield* search(kernel, thread.id, 'what did we say on the day that it was not to be done, a friday')
    assert.strictEqual(sentence.hits[0]?.messages?.[0]?.id, rule.id)
    assert.strictEqual(sentence.hits[0]?.matches, 1, 'the short words of a sentence match nothing by themselves')

    const output = yield* search(kernel, thread.id, 'marker-in-output')
    assert.deepStrictEqual(output, { hits: [], notSearched: ['tool calls and their output'] }, 'nothing found says what was not looked at')
    assert.deepStrictEqual((yield* search(kernel, thread.id, '!!!')).hits, [])

    yield* kernel.invoke(threadsArchive, { thread: thread.id })
    assert.strictEqual((yield* search(kernel, thread.id, 'friday')).hits.length, 1, 'an archived thread that is named is searched')
    assert.strictEqual((yield* Effect.flip(search(kernel, 'no-such-thread', 'friday')))._tag, 'ThreadNotFound')
  })

describe('threads.search in one thread', () => {
  it.live('lists the messages that match, best first, and says what it did not search', () =>
    Effect.gen(function* () {
      yield* assertOneThread(yield* makeKernelWithBus([threadsPlugin]))
    }).pipe(Effect.provide(database)),
  )

  it.live('answers the same while the index is not there', () =>
    Effect.gen(function* () {
      yield* assertOneThread(yield* makeKernelWithBus([makeThreadsPlugin({ search: 'like' })]))
    }).pipe(Effect.provide(database)),
  )

  it.live('without the index it stops in a very long thread and names the messages it did not reach', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ search: 'like' })])
      const thread = yield* createThread(kernel, { title: 'Long' })
      yield* send(kernel, thread.id, 'needle at the start')
      const filler = 'hay '.repeat(2_600)
      yield* Effect.forEach(Array.from({ length: 204 }), (_, index) => send(kernel, thread.id, `${filler}${index === 203 ? 'needle' : ''}`), { discard: true })

      const answer = yield* search(kernel, thread.id, 'needle')
      assert.strictEqual(answer.hits[0]?.matches, 1, 'the newest is found, the first is not reached')
      assert.deepStrictEqual(answer.notSearched, ['tool calls and their output', 'messages before seq 6'])
    }).pipe(Effect.provide(database)),
  )

  it.live('the index answers without reading the messages of the thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      const thread = yield* createThread(kernel, { title: 'Plan' })
      yield* send(kernel, thread.id, 'needle')
      const plans = yield* statementPlans(sql, search(kernel, thread.id, 'needle'), statement => statement.includes('thread_search_words MATCH'))
      const steps = JSON.stringify(plans)
      assert.include(steps, 'thread_search_entries_by_thread')
      assert.notMatch(steps, /SCAN (messages|thread_search_entries)/u)
    }).pipe(Effect.provide(database)),
  )
})
