import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  messagesList,
  messagesSend,
  threadsArchive,
  threadsArchiveHolds,
  threadsExport,
  threadsFork,
  threadsImport,
  threadsKeepForForks,
  threadsDelete,
  threadsDeletable,
  threadsSearch,
  threadsTurns,
} from '../src/contracts.ts'
import { threadsFacts, threadsMark, threadsMarkAllRead } from '../src/facts-contracts.ts'
import { agentRedactionPlugin, threadsPlugin } from '../src/index.ts'
import { threadsArchiveMessages } from '../src/message-archive-contracts.ts'
import { threadsSee } from '../src/seen-contracts.ts'
import { makeStore } from '../src/store.ts'
import { agent, alice, bob, createThread, database, send, seqs, text, texts, watchMessages } from './harness.ts'

/** A fork refers to the messages it starts with: nothing here may differ from a fork that copied them, except the rows. */

const onDisk = Layer.mergeAll(database, NodeFileSystem.layer, NodePath.layer)

const decodeCount = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ n: Schema.Number })]))

/** How many messages the database holds for a thread itself. */
const stored = (thread: string) =>
  Effect.flatMap(SqlClient.SqlClient, sql => Effect.flatMap(sql`SELECT COUNT(*) AS n FROM messages WHERE thread_id = ${thread}`, decodeCount)).pipe(
    Effect.map(([row]) => row.n),
  )

type Asked = Omit<typeof messagesList.input.Type, 'thread'>

const page = (kernel: KernelShape, thread: string, asked: Asked = {}) => kernel.invoke(messagesList, { thread, ...asked }).pipe(withInvocation(alice))

const seqsOf = (kernel: KernelShape, thread: string, asked: Asked = {}) =>
  Effect.map(page(kernel, thread, asked), found => found.messages.map(each => each.seq))

const fork = (kernel: KernelShape, thread: string, atSeq?: number) =>
  kernel.invoke(threadsFork, { threadId: thread, ...(atSeq === undefined ? {} : { atSeq }) }).pipe(withInvocation(alice))

const search = (kernel: KernelShape, thread: string, query: string) =>
  Effect.map(kernel.invoke(threadsSearch, { thread, query }), found => found.hits.flatMap(hit => hit.messages?.map(message => message.id) ?? []))

/** Everything a reader sees of a thread. */
const read = (kernel: KernelShape, thread: string) => Effect.map(page(kernel, thread), found => found.messages)

/** Questions 1, 3 and 5 of alice, each answered by an agent, and a fork at 4 with two messages of its own. */
const forkedWith = (...plugins: Parameters<typeof makeKernelWithBus>[0]) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([threadsPlugin, ...plugins])
    const source = (yield* createThread(kernel, { title: 'Source' })).id
    for (const [value, as] of [
      ['question one', alice],
      ['answer two', agent],
      ['question three', alice],
      ['answer four', agent],
      ['question five', alice],
      ['answer six', agent],
    ] as const)
      yield* send(kernel, source, value, as)
    const child = (yield* fork(kernel, source, 4)).id
    yield* send(kernel, child, 'own question', alice)
    yield* send(kernel, child, 'own answer', agent)

    return { kernel, source, child }
  })

const forked = forkedWith()

const archiveAndPurge = (kernel: KernelShape, thread: string) =>
  Effect.gen(function* () {
    yield* kernel.invoke(threadsArchive, { thread })
    assert.deepStrictEqual((yield* kernel.invoke(threadsDelete, { threads: [thread], confirm: true })).purged, [thread])
  })

describe('a fork refers to the messages it starts with', () => {
  it.live('stores none of them, and goes on after them', () =>
    Effect.gen(function* () {
      const { kernel, source, child } = yield* forked
      assert.strictEqual(yield* stored(child), 2, 'only what was written in the fork')
      const all = yield* read(kernel, child)
      assert.deepStrictEqual(
        all.map(message => [message.seq, message.thread, message.parts[0]]),
        [
          [1, child, text('question one')],
          [2, child, text('answer two')],
          [3, child, text('question three')],
          [4, child, text('answer four')],
          [5, child, text('own question')],
          [6, child, text('own answer')],
        ],
      )
      const ofSource = new Set((yield* read(kernel, source)).map(message => message.id))
      assert.isTrue(all.every(message => !ofSource.has(message.id)))
      assert.strictEqual(new Set(all.map(message => message.id)).size, 6)
      assert.deepStrictEqual(
        (yield* read(kernel, child)).map(message => message.id),
        all.map(message => message.id),
        'the ids stay',
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('pages in both orders, around a message, by a filter and from the end run through the place they meet', () =>
    Effect.gen(function* () {
      const { kernel, child } = yield* forked
      const first = yield* page(kernel, child, { limit: 3 })
      assert.deepStrictEqual([first.messages.map(each => each.seq), first.next], [[1, 2, 3], 3])
      const second = yield* page(kernel, child, { limit: 3, cursor: 3 })
      assert.deepStrictEqual([second.messages.map(each => each.seq), second.next], [[4, 5, 6], null])
      const newest = yield* page(kernel, child, { limit: 3, order: 'desc' })
      assert.deepStrictEqual([newest.messages.map(each => each.seq), newest.next], [[6, 5, 4], 4])
      assert.deepStrictEqual(yield* seqsOf(kernel, child, { limit: 3, order: 'desc', cursor: 4 }), [3, 2, 1])

      const all = yield* read(kernel, child)
      for (const at of [3, 5]) {
        const wanted = [at - 1, at, at + 1, at + 2].filter(seq => seq <= 6)
        assert.deepStrictEqual(yield* seqsOf(kernel, child, { limit: 4, around: all[at - 1]?.id ?? '' }), wanted)
        assert.deepStrictEqual(yield* seqsOf(kernel, child, { limit: 4, aroundSeq: at }), wanted, 'named by its place')
      }
      assert.deepStrictEqual(yield* seqsOf(kernel, child, { around: 'nobody' }), [])

      assert.deepStrictEqual(yield* seqsOf(kernel, child, { author: 'human' }), [1, 3, 5])
      assert.deepStrictEqual(yield* seqsOf(kernel, child, { author: 'human', order: 'desc', limit: 2 }), [5, 3])
      assert.deepStrictEqual(yield* seqsOf(kernel, child, { notBy: 'claude' }), [1, 3, 5])
      assert.deepStrictEqual(yield* seqsOf(kernel, child, { correlationId: 'corr-run-1' }), [2, 4, 6])
      assert.deepStrictEqual(yield* seqsOf(kernel, child, { author: 'human', within: 4 }), [3, 5], 'the newest four places')
    }).pipe(Effect.provide(database)),
  )

  it.live('a watch, the turns, an export and the counts take them in', () =>
    Effect.gen(function* () {
      const { kernel, child } = yield* forked
      const watched = yield* watchMessages(kernel, { thread: child, tail: 3 })
      assert.deepStrictEqual(seqs(watched.first), [4, 5, 6])
      const resumed = yield* watchMessages(kernel, { thread: child, cursor: 2 })
      assert.deepStrictEqual(seqs(resumed.first), [3, 4, 5, 6])
      yield* send(kernel, child, 'later')
      assert.deepStrictEqual(texts(yield* watched.next), ['later'])

      const { turns } = yield* kernel.invoke(threadsTurns, { thread: child })
      const all = yield* read(kernel, child)
      assert.deepStrictEqual(
        turns.map(turn => turn.seq).toSorted((left, right) => left - right),
        [1, 3, 5, 7],
      )
      assert.isTrue(turns.every(turn => all.some(message => message.seq === turn.seq)))
      assert.deepStrictEqual((yield* kernel.invoke(threadsExport, { threadId: child })).messages, all)

      yield* kernel.invoke(threadsArchive, { thread: child })
      const purgeable = yield* kernel.invoke(threadsDeletable, { olderThanDays: 0 })
      assert.deepStrictEqual(
        purgeable.threads.map(entry => [entry.thread.id, entry.messages]),
        [[child, 7]],
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('a search in the fork finds them by the ids the fork shows, and nothing past the cut', () =>
    Effect.gen(function* () {
      const { kernel, source, child } = yield* forked
      const all = yield* read(kernel, child)
      const idAt = (seq: number) => all[seq - 1]?.id ?? ''
      assert.deepStrictEqual((yield* search(kernel, child, 'question')).toSorted(), [idAt(1), idAt(3), idAt(5)].toSorted())
      assert.deepStrictEqual(yield* search(kernel, child, 'three'), [idAt(3)])
      assert.deepStrictEqual(yield* search(kernel, child, 'five'), [], 'said in the source after the cut')
      assert.deepStrictEqual(yield* search(kernel, child, 'Source'), [], "the source's title is no message")
      assert.deepStrictEqual(yield* search(kernel, source, 'own'), [], 'the source does not show what the fork wrote')
    }).pipe(Effect.provide(database)),
  )

  it.live('a search without the index and one of tool output read them too, newest first', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const source = (yield* createThread(kernel, { title: 'Source' })).id
      yield* send(kernel, source, 'build one')
      yield* kernel
        .invoke(messagesSend, { thread: source, parts: [{ _tag: 'ToolResult', callId: 'c1', output: 'the compiler said marmalade today', isError: false }] })
        .pipe(withInvocation(agent))
      yield* send(kernel, source, 'build three')
      const child = (yield* fork(kernel, source)).id
      yield* send(kernel, source, 'build past the cut')
      yield* send(kernel, child, 'build four')
      const all = yield* read(kernel, child)
      const idsOf = (...of: ReadonlyArray<number>) => of.map(seq => all[seq - 1]?.id)

      const store = makeStore({ sql: yield* SqlClient.SqlClient })
      const first = yield* store.searchEntries({ thread: child, before: undefined, limit: 2 })
      assert.deepStrictEqual(
        first.map(entry => entry.id),
        idsOf(4, 3),
      )
      const rest = yield* store.searchEntries({ thread: child, before: first.at(-1)?.entry, limit: 2 })
      assert.deepStrictEqual(
        rest.map(entry => entry.id),
        idsOf(1),
      )

      const { hits } = yield* kernel.invoke(threadsSearch, { thread: child, query: 'marmalade', toolOutput: true }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        hits.flatMap(hit => hit.outputs?.map(output => output.id) ?? []),
        idsOf(2),
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('a fork of a fork refers to the thread that stores each message', () =>
    Effect.gen(function* () {
      const { kernel, child } = yield* forked
      const grandchild = (yield* fork(kernel, child, 5)).id
      yield* send(kernel, grandchild, 'third level')
      assert.strictEqual(yield* stored(grandchild), 1)
      assert.deepStrictEqual(
        (yield* read(kernel, grandchild)).flatMap(message => message.parts),
        ['question one', 'answer two', 'question three', 'answer four', 'own question', 'third level'].map(text),
      )
      const early = (yield* fork(kernel, grandchild, 2)).id
      assert.deepStrictEqual(yield* seqsOf(kernel, early), [1, 2])
      assert.deepStrictEqual(yield* seqsOf(kernel, (yield* fork(kernel, child, 0)).id), [])
    }).pipe(Effect.provide(database)),
  )

  it.live('somebody else’s message among them is unread until it is seen', () =>
    Effect.gen(function* () {
      const { kernel, source } = yield* forked
      const child = (yield* fork(kernel, source, 4)).id
      const unread = Effect.map(kernel.invoke(threadsFacts, { threads: [child] }).pipe(withInvocation(bob)), found => found.facts[0]?.unread)
      yield* kernel.invoke(threadsSee, { thread: child, seq: 2 }).pipe(withInvocation(bob))
      assert.isTrue(yield* unread)
      yield* kernel.invoke(threadsSee, { thread: child, seq: 4 }).pipe(withInvocation(bob))
      assert.isFalse(yield* unread)
      yield* kernel.invoke(threadsMark, { thread: child, unread: true }).pipe(withInvocation(bob))
      assert.isTrue(yield* unread)
      yield* kernel.invoke(threadsMarkAllRead, {}).pipe(withInvocation(bob))
      assert.isFalse(yield* unread)
    }).pipe(Effect.provide(database)),
  )
})

describe('what happens to the source later', () => {
  it.live('new messages of the source do not reach the fork', () =>
    Effect.gen(function* () {
      const { kernel, source, child } = yield* forked
      const before = yield* read(kernel, child)
      yield* send(kernel, source, 'seven')
      assert.deepStrictEqual(yield* read(kernel, child), before)
    }).pipe(Effect.provide(database)),
  )

  it.effect('the archive leaves the messages of a source in the database, and a frozen thread comes back when it is forked', () =>
    Effect.gen(function* () {
      const { kernel, source, child } = yield* forked
      const before = yield* read(kernel, child)
      const cold = (yield* createThread(kernel, { title: 'Cold' })).id
      for (const value of ['cold one', 'cold two', 'cold three']) yield* send(kernel, cold, value)
      yield* kernel.invoke(threadsArchive, { thread: source })
      yield* kernel.invoke(threadsArchive, { thread: cold })
      yield* TestClock.adjust('31 days')
      yield* kernel.invoke(threadsArchiveMessages, { apply: true })
      assert.deepStrictEqual([yield* stored(source), yield* stored(cold)], [6, 1])
      assert.deepStrictEqual(yield* read(kernel, child), before)

      const thawed = (yield* fork(kernel, cold)).id
      assert.deepStrictEqual([yield* stored(cold), yield* stored(thawed)], [3, 0])
      assert.deepStrictEqual(yield* seqsOf(kernel, thawed), [1, 2, 3])
    }).pipe(Effect.provide(onDisk)),
  )

  it.live('deleted, its forks show the same: one takes the messages, the others refer to that one', () =>
    Effect.gen(function* () {
      const { kernel, source, child } = yield* forked
      const short = (yield* fork(kernel, source, 2)).id
      const grandchild = (yield* fork(kernel, child, 5)).id
      const threads = [child, short, grandchild]
      const before = yield* Effect.forEach(threads, thread => read(kernel, thread))
      const found = yield* search(kernel, grandchild, 'question')

      yield* archiveAndPurge(kernel, source)
      assert.deepStrictEqual(yield* Effect.forEach(threads, thread => read(kernel, thread)), before)
      assert.deepStrictEqual(yield* search(kernel, grandchild, 'question'), found)
      assert.deepStrictEqual(yield* Effect.forEach([source, ...threads], stored), [0, 6, 0, 0], 'stored once')
      const sql = yield* SqlClient.SqlClient
      assert.deepStrictEqual(yield* sql`SELECT id FROM thread_search_entries WHERE thread_id = ${source}`, [], 'nothing of it can be found')

      yield* archiveAndPurge(kernel, child)
      assert.deepStrictEqual(yield* Effect.forEach([short, grandchild], thread => read(kernel, thread)), before.slice(1))
      yield* send(kernel, grandchild, 'still open')
      assert.deepStrictEqual(yield* seqsOf(kernel, grandchild), [1, 2, 3, 4, 5, 6])

      yield* archiveAndPurge(kernel, grandchild)
      assert.deepStrictEqual(yield* read(kernel, short), before[1])
      yield* archiveAndPurge(kernel, short)
      assert.deepStrictEqual(yield* sql`SELECT id FROM messages`, [])
      assert.deepStrictEqual(yield* sql`SELECT source FROM thread_shared`, [])
      assert.deepStrictEqual(yield* sql`SELECT seq FROM message_marks`, [])
    }).pipe(Effect.provide(database)),
  )
})

describe('a purge of a thread with forks', () => {
  /** Unfinished work on the thread with a message of its own that says so. */
  const busy = definePlugin({
    id: 'busy',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(threadsArchiveHolds).finalize({
        name: 'busy',
        map: (output, input) =>
          Effect.succeed(input.thread === held.thread ? { holds: [...output.holds, { by: 'busy', reason: 'a turn runs', hint: 'stop it' }] } : output),
      }),
    ]),
  })
  const held = { thread: '' }

  const lines = Effect.gen(function* () {
    held.thread = ''
    const { kernel, source, child } = yield* forkedWith(busy)
    const grandchild = (yield* fork(kernel, child, 5)).id
    const other = (yield* fork(kernel, source, 2)).id
    yield* kernel.invoke(threadsArchive, { thread: source })

    return { kernel, source, child, grandchild, other }
  })

  it.live('names every fork first, and deletes nothing', () =>
    Effect.gen(function* () {
      const { kernel, source, child, grandchild, other } = yield* lines
      const threads = [source, child, grandchild, other]
      const before = yield* Effect.forEach(threads, thread => read(kernel, thread))

      const { purged, preview } = yield* kernel.invoke(threadsDelete, { threads: [source], forks: [child] })
      assert.deepStrictEqual(purged, [])
      assert.deepStrictEqual(
        preview?.map(each => [each.thread, each.messages, each.forkCount]),
        [[source, 6, 3]],
      )
      assert.sameMembers(preview?.[0]?.forks.map(each => each.thread) ?? [], [child, grandchild, other])
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsDeletable, { olderThanDays: 0 })).threads.map(each => [each.thread.id, each.forks]),
        [[source, 3]],
      )
      assert.deepStrictEqual(yield* Effect.forEach(threads, thread => read(kernel, thread)), before)
    }).pipe(Effect.provide(database)),
  )

  it.live('deletes only the forks it is told to, and the others show the same', () =>
    Effect.gen(function* () {
      const { kernel, source, child, grandchild, other } = yield* lines
      const kept = [grandchild, other]
      const before = yield* Effect.forEach(kept, thread => read(kernel, thread))

      const { purged, skipped } = yield* kernel.invoke(threadsDelete, { threads: [source], forks: [child], confirm: true })
      assert.sameMembers([...purged], [source, child])
      assert.deepStrictEqual(skipped, [])
      assert.deepStrictEqual(yield* Effect.forEach(kept, thread => read(kernel, thread)), before)
      assert.deepStrictEqual(yield* Effect.forEach([source, child], stored), [0, 0])
    }).pipe(Effect.provide(database)),
  )

  it.live('leaves a thread that is no fork of it, one with unfinished work, and the forks of a thread restored since', () =>
    Effect.gen(function* () {
      const { kernel, source, child, grandchild, other } = yield* lines
      const stranger = (yield* createThread(kernel, { title: 'Stranger' })).id
      held.thread = child
      const refused = yield* kernel.invoke(threadsDelete, { threads: [source], forks: [stranger, child, other], confirm: true })
      assert.deepStrictEqual(refused.purged, [source, other])
      assert.deepStrictEqual(refused.skipped, [
        { thread: stranger, reason: 'not-a-fork' },
        { thread: child, reason: 'held' },
      ])
      assert.deepStrictEqual(yield* seqsOf(kernel, child), [1, 2, 3, 4, 5, 6])

      const restored = yield* kernel.invoke(threadsDelete, { threads: [child], forks: [grandchild], confirm: true })
      assert.deepStrictEqual(restored.purged, [])
      assert.deepStrictEqual(yield* seqsOf(kernel, grandchild), [1, 2, 3, 4, 5])
    }).pipe(Effect.provide(database)),
  )
})

describe('a caller who does not read a thread as it is stored', () => {
  it.live('gets a copy of what they read', () =>
    Effect.gen(function* () {
      const secret = 'sk-live1234567890abcdef'
      const kernel = yield* makeKernelWithBus([threadsPlugin, agentRedactionPlugin()])
      const source = (yield* createThread(kernel)).id
      yield* send(kernel, source, 'plain')
      yield* kernel.invoke(messagesSend, { thread: source, parts: [text(`key ${secret}`)] }).pipe(withInvocation(alice))

      const copy = (yield* kernel.invoke(threadsFork, { threadId: source }).pipe(withInvocation({ ...agent, scope: { thread: source } }))).id
      assert.strictEqual(yield* stored(copy), 2)
      assert.notInclude(JSON.stringify(yield* read(kernel, copy)), secret, 'not even for a person who may read the source')
      const own = (yield* fork(kernel, source)).id
      assert.strictEqual(yield* stored(own), 0)
      assert.include(JSON.stringify(yield* read(kernel, own)), secret)
    }).pipe(Effect.provide(database)),
  )

  it.effect('gets what plugins kept for messages that moved to an archive file, when the source is deleted', () =>
    Effect.gen(function* () {
      const asked: Array<{ readonly from: string; readonly to: string }> = []
      const copies = definePlugin({
        id: 'copies',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(threadsKeepForForks).finalize({
            name: 'copies',
            map: (output, input) =>
              Effect.sync(() => {
                asked.push(...input.copies)

                return output
              }),
          }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, agentRedactionPlugin(), copies])
      const source = (yield* createThread(kernel, { title: 'Source' })).id
      for (const value of ['key sk-live1234567890abcdef', 'thanks', 'done']) yield* send(kernel, source, value)
      const written = yield* read(kernel, source)
      const copy = (yield* kernel.invoke(threadsFork, { threadId: source }).pipe(withInvocation({ ...agent, scope: { thread: source } }))).id
      const taken = yield* read(kernel, copy)
      yield* kernel.invoke(threadsArchive, { thread: source })
      yield* TestClock.adjust('31 days')
      yield* kernel.invoke(threadsArchiveMessages, { apply: true })
      assert.strictEqual(yield* stored(source), 1, 'the older messages are in the file')

      assert.deepStrictEqual((yield* kernel.invoke(threadsDelete, { threads: [source], confirm: true })).purged, [source])
      assert.deepStrictEqual(
        asked.map(({ from, to }) => [from, to]),
        written.map((message, index) => [message.id, taken[index]?.id]),
      )
    }).pipe(withInvocation(alice), Effect.provide(onDisk)),
  )

  it.live('gets a copy of what they read of an imported thread too, and a page of it hides the same words', () =>
    Effect.gen(function* () {
      const secret = 'sk-live1234567890abcdef'
      const kernel = yield* makeKernelWithBus([threadsPlugin, agentRedactionPlugin()])
      const written = (yield* createThread(kernel)).id
      yield* send(kernel, written, 'plain')
      yield* send(kernel, written, `key ${secret}`)
      const document = yield* kernel.invoke(threadsExport, { threadId: written }).pipe(withInvocation(alice))
      const source = (yield* kernel.invoke(threadsImport, { document, asNew: true }).pipe(withInvocation(alice))).id
      const asAgent = withInvocation({ ...agent, scope: { thread: source } })

      const seen = (yield* kernel.invoke(messagesList, { thread: source }).pipe(asAgent)).messages
      assert.lengthOf(seen, 2)
      assert.notInclude(JSON.stringify(seen), secret)
      assert.include(JSON.stringify(yield* read(kernel, source)), secret, 'the person still reads it')

      const copy = (yield* kernel.invoke(threadsFork, { threadId: source }).pipe(asAgent)).id
      assert.strictEqual(yield* stored(copy), 2)
      assert.notInclude(JSON.stringify(yield* read(kernel, copy)), secret)
    }).pipe(Effect.provide(database)),
  )
})
