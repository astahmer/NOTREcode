import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { messagesList, messagesSend, threadsArchive, threadsRename, threadsSearch } from '../src/contracts.ts'
import { makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { agent, createThread, database, send } from './harness.ts'

interface Scenario {
  readonly login: string
  readonly docs: string
  readonly tools: string
}

/** Three threads whose titles, message texts and non-text parts cover what search must and must not find. */
const seed = (kernel: KernelShape): Effect.Effect<Scenario, unknown> =>
  Effect.gen(function* () {
    const login = yield* createThread(kernel, { title: 'Fix login flow', project: 'web' })
    yield* send(kernel, login.id, 'login broke; login again after the deploy')
    const docs = yield* createThread(kernel, { title: 'Write docs', project: 'docs' })
    yield* send(kernel, docs.id, 'the login section is thin')
    const tools = yield* createThread(kernel, { title: 'Investigate crash' })
    yield* kernel
      .invoke(messagesSend, {
        thread: tools.id,
        parts: [
          { _tag: 'ToolCall', callId: 'c1', tool: 'read', input: { path: 'secret-token.json' } },
          { _tag: 'ToolResult', callId: 'c1', output: 'secret-token here', isError: false },
        ],
      })
      .pipe(withInvocation(agent))

    return { login: login.id, docs: docs.id, tools: tools.id }
  })

const assertSearch = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const { login, docs, tools } = yield* seed(kernel)
    const hits = (yield* kernel.invoke(threadsSearch, { query: 'login' })).hits
    assert.deepStrictEqual(
      hits.map(hit => hit.thread.id),
      [login, docs],
      'the thread with more matched entries comes first',
    )
    assert.deepStrictEqual([hits[0]?.matches, hits[1]?.matches], [2, 1], 'the title and the message, then one message')
    assert.include(hits[0]?.snippet ?? '', 'login broke')
    assert.include(hits[1]?.snippet ?? '', 'login section')
    const said = yield* kernel.invoke(messagesList, { thread: docs })
    assert.strictEqual(hits[1]?.message, said.messages[0]?.id, 'a pick opens the thread at the message the snippet is from')

    assert.deepStrictEqual(
      (yield* kernel.invoke(threadsSearch, { query: 'docs' })).hits.map(hit => hit.thread.id),
      [docs],
    )
    assert.deepStrictEqual(
      (yield* kernel.invoke(threadsSearch, { query: 'Fix' })).hits.map(hit => [hit.thread.id, hit.message]),
      [[login, undefined]],
      'a title names no message',
    )
    // Search as you type (dogfood 2026-12-05 d-phone #2): a word still being typed matches the words it starts.
    assert.deepStrictEqual(
      (yield* kernel.invoke(threadsSearch, { query: 'logi' })).hits.map(hit => hit.thread.id),
      [login, docs],
      'a partial word finds the words it starts',
    )
    assert.deepStrictEqual(
      (yield* kernel.invoke(threadsSearch, { query: 'investig' })).hits.map(hit => hit.thread.id),
      [tools],
    )
    assert.deepStrictEqual(
      (yield* kernel.invoke(threadsSearch, { query: 'login', project: 'docs' })).hits.map(hit => hit.thread.id),
      [docs],
      'the project filter applies',
    )
    assert.deepStrictEqual(
      (yield* kernel.invoke(threadsSearch, { query: 'login', limit: 1 })).hits.map(hit => hit.thread.id),
      [login],
      'the limit caps the hits',
    )

    // Tool inputs and outputs are not text parts: searching inside them finds nothing.
    assert.deepStrictEqual((yield* kernel.invoke(threadsSearch, { query: 'secret-token' })).hits, [])
    // An archived thread is out of search unless includeArchived says otherwise.
    yield* kernel.invoke(threadsArchive, { thread: docs })
    assert.deepStrictEqual(
      (yield* kernel.invoke(threadsSearch, { query: 'login' })).hits.map(hit => hit.thread.id),
      [login],
    )
    assert.deepStrictEqual(
      (yield* kernel.invoke(threadsSearch, { query: 'login', includeArchived: true })).hits.map(hit => hit.thread.id),
      [login, docs],
    )
  })

describe('threads.search', () => {
  it.live('finds titles and message text with snippets and match counts (FTS5)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      yield* assertSearch(kernel)
      // Node's SQLite builds FTS5, so this run exercised the index rather than the fallback.
      const invalid = yield* Effect.flip(kernel.invokeEncoded('threads.search', { query: '   ' }))
      assert.strictEqual(invalid._tag, 'InvalidInput')
      assert.deepStrictEqual((yield* kernel.invoke(threadsSearch, { query: '!!!' })).hits, [], 'a query with no word searches nothing')
      assert.deepStrictEqual((yield* kernel.invoke(threadsSearch, { query: 'nothing-matches-this' })).hits, [])
    }).pipe(Effect.provide(database)),
  )

  it.live('the LIKE fallback returns the same hits, snippets and counts', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ search: 'like' })])
      yield* assertSearch(kernel)
    }).pipe(Effect.provide(database)),
  )

  it.live('a rename reindexes the title, and a message sent later becomes searchable', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'alpha' })
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsSearch, { query: 'alpha' })).hits.map(hit => hit.thread.id),
        [thread.id],
      )
      yield* kernel.invoke(threadsRename, { thread: thread.id, title: 'beta' })
      assert.deepStrictEqual((yield* kernel.invoke(threadsSearch, { query: 'alpha' })).hits, [], 'the old title left the index')
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsSearch, { query: 'beta' })).hits.map(hit => hit.thread.id),
        [thread.id],
      )
      yield* send(kernel, thread.id, 'gamma arrives later')
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsSearch, { query: 'gamma' })).hits.map(hit => hit.thread.id),
        [thread.id],
      )
      assert.strictEqual((yield* kernel.invoke(threadsSearch, { query: 'gamma' })).hits[0]?.matches, 1)
    }).pipe(Effect.provide(database)),
  )

  it.live('a pasted thread id, its unique prefix or a link to it names that thread first, archived or not', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const { login, docs } = yield* seed(kernel)
      const first = (query: string) => Effect.map(kernel.invoke(threadsSearch, { query }), answer => answer.hits.map(hit => hit.thread.id))
      assert.deepStrictEqual(yield* first(docs), [docs], 'the whole id')
      assert.deepStrictEqual(yield* first(docs.slice(0, 8)), [docs], 'the unique prefix a list shows')
      assert.deepStrictEqual(yield* first(`http://127.0.0.1:7340/?thread=${docs}&panel=p1`), [docs], 'a link carries the id in `thread`')
      yield* kernel.invoke(threadsArchive, { thread: login })
      assert.deepStrictEqual(yield* first(login), [login], 'an archived thread opens by its id, as Linear opens an archived issue')
      const [hit] = (yield* kernel.invoke(threadsSearch, { query: docs })).hits
      assert.deepStrictEqual({ snippet: hit?.snippet, matches: hit?.matches }, { snippet: 'Write docs', matches: 1 })
      assert.deepStrictEqual(yield* first(docs.slice(0, 3)), [], 'too short to name one thread: plain text search')
    }).pipe(Effect.provide(database)),
  )

  it.live('a long message yields one clipped line around the first match', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Long log' })
      yield* send(kernel, thread.id, `${'x'.repeat(400)} needle at the end ${'y'.repeat(400)}`)
      const [hit] = (yield* kernel.invoke(threadsSearch, { query: 'needle' })).hits
      assert.isDefined(hit)
      assert.include(hit?.snippet ?? '', 'needle')
      assert.isAtMost((hit?.snippet ?? '').length, 162, 'the snippet stays one short line')
      assert.isTrue((hit?.snippet ?? '').startsWith('…'))
      assert.isTrue((hit?.snippet ?? '').endsWith('…'))
    }).pipe(Effect.provide(database)),
  )
})
