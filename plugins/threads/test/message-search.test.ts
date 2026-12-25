import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { withInvocation } from '@notrecode/kernel/invocation'
import { statementPlans } from '@notrecode/storage/testing'
import { Effect, type Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type MessagePart, messagesList, messagesSend, threadsArchive, threadsSearch } from '../src/contracts.ts'
import { agentRedactionPlugin, makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { agent, createThread, database, send } from './harness.ts'

const search = (kernel: KernelShape, thread: string, query: string, limit?: number) =>
  kernel.invoke(threadsSearch, { thread, query, ...(limit === undefined ? {} : { limit }) })

const unread = 'tool calls and their output, because a message holds every word (`toolOutput: true` reads them too)'

const call = (callId: string, tool: string, input: Schema.Json): MessagePart => ({ _tag: 'ToolCall', callId, tool, input })
const result = (callId: string, output: Schema.Json): MessagePart => ({ _tag: 'ToolResult', callId, output, isError: false })

const work = (kernel: KernelShape, thread: string, parts: ReadonlyArray<MessagePart>) =>
  kernel.invoke(messagesSend, { thread, parts }).pipe(withInvocation(agent))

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

    const [output] = (yield* search(kernel, thread.id, 'marker-in-output')).hits
    assert.deepStrictEqual(
      [output?.matches, output?.messages, output?.outputs?.map(({ kind, snippet }) => ({ kind, snippet }))],
      [1, [], [{ kind: 'result', snippet: 'marker-in-output' }]],
      'words no message holds are looked for in the tool output',
    )
    const nothing = yield* search(kernel, thread.id, 'never-said-anywhere')
    assert.deepStrictEqual(nothing, { hits: [], notSearched: [] })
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
      assert.deepStrictEqual(answer.notSearched, [unread, 'messages before seq 6'])
    }).pipe(Effect.provide(database)),
  )

  it.live('the index answers without reading the messages of the thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      const thread = yield* createThread(kernel, { title: 'Plan' })
      yield* send(kernel, thread.id, 'needle')
      const plans = yield* statementPlans(sql, search(kernel, thread.id, 'needle'), statement => /thread_search|FROM messages/u.test(statement))
      const steps = JSON.stringify(plans)
      assert.include(steps, 'thread_search_entries_by_thread')
      assert.notMatch(steps, /SCAN (messages|thread_search_entries)/u)
    }).pipe(Effect.provide(database)),
  )

  it.live('tool calls and their output: the rare words first, never a search itself or a picture', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Build' })
      const build = yield* work(kernel, thread.id, [call('c1', 'shell.run', { command: 'node build.ts --profile' })])
      const failed = yield* work(kernel, thread.id, [result('c1', { stdout: 'line one\nneedle at 4711 bytes', exitCode: 3 })])
      yield* work(kernel, thread.id, [result('c2', 'bytes and bytes')])
      yield* work(kernel, thread.id, [call('c3', 'mcp__notrecode__threads_search', { query: 'needle bytes' })])
      yield* work(kernel, thread.id, [result('c3', 'needle bytes, as a search found them')])
      yield* work(kernel, thread.id, [result('c4', { image: `needlebytes${'A'.repeat(4_000)}` })])
      yield* send(kernel, thread.id, 'how many bytes was it?')

      const { hits, notSearched } = yield* search(kernel, thread.id, 'needle bytes')
      assert.deepStrictEqual(notSearched, [])
      assert.strictEqual(hits[0]?.messages?.length, 1, 'the message that holds one of the words is still listed')
      assert.deepStrictEqual(
        hits[0]?.outputs?.map(output => [output.id, output.kind]).slice(0, 1),
        [[failed.id, 'result']],
        'a word after a line break is a word',
      )
      assert.strictEqual(hits[0]?.outputs?.length, 2)
      const [called] = (yield* search(kernel, thread.id, 'profile')).hits[0]?.outputs ?? []
      assert.deepStrictEqual([called?.id, called?.tool, called?.snippet], [build.id, 'shell.run', 'shell.run node build.ts --profile'])

      const opened = yield* kernel.invoke(messagesList, { thread: thread.id, around: failed.id, limit: 1 })
      assert.deepStrictEqual(
        opened.messages.map(message => message.id),
        [failed.id],
        'the description opens a found output this way',
      )

      yield* kernel.invoke(threadsArchive, { thread: thread.id })
      assert.strictEqual((yield* search(kernel, thread.id, '4711')).hits.length, 1)
    }).pipe(Effect.provide(database)),
  )

  it.live('a message that holds every word is the answer, unless the caller asks for the tool output too', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Build' })
      yield* work(kernel, thread.id, [result('c1', 'needle in the output')])
      yield* send(kernel, thread.id, 'needle in a message')

      const plain = yield* search(kernel, thread.id, 'needle')
      assert.deepStrictEqual([plain.hits[0]?.outputs, plain.notSearched], [undefined, [unread]])
      const asked = yield* kernel.invoke(threadsSearch, { thread: thread.id, query: 'needle', toolOutput: true })
      assert.deepStrictEqual([asked.hits[0]?.matches, asked.hits[0]?.outputs?.length, asked.notSearched], [1, 1, []])
    }).pipe(Effect.provide(database)),
  )

  it.live('it stops in a thread with very much tool output and says from where', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ toolOutputBytes: 300_000 })])
      const thread = yield* createThread(kernel, { title: 'Long' })
      yield* work(kernel, thread.id, [result('c0', 'needle at the start')])
      const filler = 'hay '.repeat(25_000)
      yield* Effect.forEach([1, 2, 3, 4], index => work(kernel, thread.id, [result(`c${index}`, filler)]), { discard: true })

      const answer = yield* search(kernel, thread.id, 'needle')
      assert.deepStrictEqual(answer.hits, [])
      assert.deepStrictEqual(answer.notSearched, ['tool calls and their output before seq 4'])
    }).pipe(Effect.provide(database)),
  )

  it.live('an agent finds an output without the key in it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, agentRedactionPlugin()])
      const thread = yield* createThread(kernel, { title: 'Keys' })
      const key = `sk-${'a1b2c3d4'.repeat(20)}`
      yield* work(kernel, thread.id, [result('c1', `the key ${key} was accepted by needle`)])
      yield* send(kernel, thread.id, `use ${key} for the haystack`)

      const read = (query: string) => Effect.map(search(kernel, thread.id, query).pipe(withInvocation(agent)), answer => JSON.stringify(answer.hits))
      for (const query of ['needle', 'haystack']) {
        const found = yield* read(query)
        assert.include(found, query)
        assert.notInclude(found, 'a1b2c3d4')
      }
    }).pipe(Effect.provide(database)),
  )
})
