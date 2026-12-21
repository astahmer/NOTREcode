import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import {
  ForkSource,
  messagesList,
  threadsAdopt,
  threadsArchive,
  threadsExport,
  threadsFork,
  threadsGet,
  threadsImport,
  threadsList,
  threadsSearch,
} from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { alice, createThread, database, send, text } from './harness.ts'

const idsOf = (messages: ReadonlyArray<{ readonly id: string }>): ReadonlyArray<string> => messages.map(message => message.id)
const seqsOf = (messages: ReadonlyArray<{ readonly seq: number }>): ReadonlyArray<number> => messages.map(message => message.seq)

describe('threads.fork', () => {
  it.live('copies a thread another plugin read for it into a local fork that points at the shared id (M74, D175)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const local = yield* createThread(kernel, { title: 'Local' })
      yield* send(kernel, local.id, 'mine')
      const shared = 'notre://z6MkHost/thread/t1'
      const message = (seq: number, value: string) => ({
        id: `m${seq}`,
        thread: shared,
        seq,
        parts: [text(value)],
        author: { id: 'host-alice', kind: 'human' as const, installation: 'did:key:z6MkHost' },
        onBehalfOf: null,
        correlationId: `c${seq}`,
        at: seq,
      })
      const source = {
        thread: { ...local, id: shared, title: 'Shared plan', project: null, createdBy: { id: 'host-alice', kind: 'human' as const, installation: null } },
        messages: [message(1, 'one'), message(2, 'two'), message(3, 'three')],
      }
      const vouched = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(ForkSource, source))

      const fork = yield* vouched(kernel.invoke(threadsFork, { threadId: shared, atSeq: 2 }).pipe(withInvocation(alice)))
      assert.deepStrictEqual(fork.forkedFrom, { threadId: shared, seq: 2 })
      assert.strictEqual(fork.title, 'Shared plan (fork)')
      assert.strictEqual(fork.createdBy.id, 'alice', "the copy is the caller's")
      assert.deepStrictEqual(
        (yield* kernel.invoke(messagesList, { thread: fork.id })).messages.map(each => each.parts),
        [[text('one')], [text('two')]],
      )

      // The source is used only for the thread it names: a fork of a local thread copies the local thread.
      const ownFork = yield* vouched(kernel.invoke(threadsFork, { threadId: local.id }).pipe(withInvocation(alice)))
      assert.deepStrictEqual(ownFork.forkedFrom, { threadId: local.id, seq: 1 })
    }).pipe(Effect.provide(database)),
  )

  it.live('copies messages up to atSeq into a new thread and records forkedFrom', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const source = yield* createThread(kernel, { title: 'Fix login flow', project: 'web' })
      yield* Effect.forEach(['one', 'two', 'three'], value => send(kernel, source.id, value))

      const fork = yield* kernel.invoke(threadsFork, { threadId: source.id, atSeq: 2 }).pipe(withInvocation(alice))
      assert.notStrictEqual(fork.id, source.id)
      assert.deepStrictEqual(fork.forkedFrom, { threadId: source.id, seq: 2 })
      assert.strictEqual(fork.title, 'Fix login flow (fork)')
      assert.strictEqual(fork.project, 'web')
      assert.isNull(fork.archivedAt)
      assert.deepStrictEqual(fork.createdBy, { id: 'alice', kind: 'human', installation: null })
      assert.isNull(fork.importedFrom)

      const copied = (yield* kernel.invoke(messagesList, { thread: fork.id })).messages
      assert.deepStrictEqual(seqsOf(copied), [1, 2])
      const sourceIds = idsOf((yield* kernel.invoke(messagesList, { thread: source.id })).messages)
      assert.isTrue(
        copied.every(message => !sourceIds.includes(message.id)),
        'forked messages get new ids',
      )
      assert.deepStrictEqual(copied[0]?.parts, [text('one')])
      assert.strictEqual(copied[0]?.author.id, 'alice')
      assert.strictEqual(copied[1]?.correlationId, 'corr-alice', 'provenance of the copied messages is kept')

      assert.deepStrictEqual((yield* kernel.invoke(threadsGet, { thread: fork.id })).forkedFrom, { threadId: source.id, seq: 2 })
      assert.isNull((yield* kernel.invoke(threadsGet, { thread: source.id })).forkedFrom, 'the source records no fork')
      assert.deepStrictEqual(seqsOf((yield* kernel.invoke(messagesList, { thread: source.id })).messages), [1, 2, 3], 'the source is untouched')
      assert.include(
        (yield* kernel.invoke(threadsList, {})).threads.map(thread => thread.id),
        fork.id,
        'the fork is listed',
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('omitting atSeq copies every message; a past-the-end or zero atSeq is clamped', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const source = yield* createThread(kernel, { title: 'Whole' })
      yield* Effect.forEach(['a', 'b'], value => send(kernel, source.id, value))

      const whole = yield* kernel.invoke(threadsFork, { threadId: source.id })
      assert.deepStrictEqual(whole.forkedFrom, { threadId: source.id, seq: 2 })
      assert.deepStrictEqual(seqsOf((yield* kernel.invoke(messagesList, { thread: whole.id })).messages), [1, 2])

      const clamped = yield* kernel.invoke(threadsFork, { threadId: source.id, atSeq: 99 })
      assert.deepStrictEqual(clamped.forkedFrom, { threadId: source.id, seq: 2 })
      assert.deepStrictEqual(seqsOf((yield* kernel.invoke(messagesList, { thread: clamped.id })).messages), [1, 2])

      const empty = yield* kernel.invoke(threadsFork, { threadId: source.id, atSeq: 0 })
      assert.deepStrictEqual(empty.forkedFrom, { threadId: source.id, seq: 0 })
      assert.deepStrictEqual((yield* kernel.invoke(messagesList, { thread: empty.id })).messages, [])
    }).pipe(Effect.provide(database)),
  )

  it.live('an unknown source fails typed; a fork keeps its title within the contract', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsFork, { threadId: 'nope' })))._tag, 'ThreadNotFound')
      const long = yield* createThread(kernel, { title: 'x'.repeat(200) })
      const fork = yield* kernel.invoke(threadsFork, { threadId: long.id })
      assert.isAtMost(fork.title.length, 200)
      assert.isTrue(fork.title.endsWith('(fork)'))
    }).pipe(Effect.provide(database)),
  )
})

describe('threads.export and threads.import', () => {
  it.live('export writes a versioned document with the thread and every message in seq order', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Export me', project: 'web' })
      yield* Effect.forEach(['first', 'second'], value => send(kernel, thread.id, value))
      const document = yield* kernel.invoke(threadsExport, { threadId: thread.id })
      assert.strictEqual(document.format, 'notrecode.threads.export')
      assert.strictEqual(document.version, 1)
      assert.isNumber(document.exportedAt)
      assert.deepStrictEqual(document.thread.id, thread.id)
      assert.deepStrictEqual(seqsOf(document.messages), [1, 2])
      assert.deepStrictEqual(document.messages[0]?.parts, [text('first')])
      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsExport, { threadId: 'nope' })))._tag, 'ThreadNotFound')
    }).pipe(Effect.provide(database)),
  )

  it.live('import requires the explicit asNew opt-in', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      const document = yield* kernel.invoke(threadsExport, { threadId: thread.id })
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('threads.import', { document })))._tag, 'InvalidInput')
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('threads.import', { document, asNew: false })))._tag, 'InvalidInput')
      assert.strictEqual(
        (yield* Effect.flip(kernel.invokeEncoded('threads.import', { document: { ...document, version: 2 }, asNew: true })))._tag,
        'InvalidInput',
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('export then import round-trips a thread with new ids and the source ids as provenance', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const source = yield* createThread(kernel, { title: 'Round trip', project: 'web' })
      yield* send(kernel, source.id, 'first message')
      yield* send(kernel, source.id, 'second message')
      const original = yield* kernel.invoke(threadsExport, { threadId: source.id })

      const imported = yield* kernel.invoke(threadsImport, { document: original, asNew: true })
      assert.notStrictEqual(imported.id, source.id, 'the thread id is new')
      assert.deepStrictEqual(
        imported.importedFrom,
        { threadId: source.id, exportedAt: original.exportedAt, messageIds: idsOf(original.messages) },
        'the source ids stay as metadata',
      )
      assert.strictEqual(imported.title, original.thread.title)
      assert.strictEqual(imported.project, original.thread.project)
      assert.deepStrictEqual(imported.createdBy, original.thread.createdBy)
      assert.deepStrictEqual(
        [imported.createdAt, imported.updatedAt, imported.archivedAt],
        [original.thread.createdAt, original.thread.updatedAt, original.thread.archivedAt],
        'timestamps and archived state are preserved',
      )
      assert.isNull(imported.forkedFrom)

      const roundTrip = yield* kernel.invoke(threadsExport, { threadId: imported.id })
      const originalIds = idsOf(original.messages)
      assert.isTrue(
        roundTrip.messages.every(message => !originalIds.includes(message.id)),
        'every message id is new',
      )
      assert.deepStrictEqual(
        roundTrip.messages.map(message => ({ ...message, id: '', thread: '' })),
        original.messages.map(message => ({ ...message, id: '', thread: '' })),
        'parts, seq, author, onBehalfOf, correlationId and at survive the round trip',
      )
      assert.deepStrictEqual({ ...roundTrip.thread, id: '', importedFrom: null }, { ...original.thread, id: '', importedFrom: null })

      // The imported messages are searchable like any other message.
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsSearch, { query: 'second message', includeArchived: true })).hits.map(hit => hit.thread.id),
        [imported.id, source.id].sort(),
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('import keeps fork lineage and archived state, so a fork survives a move', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const source = yield* createThread(kernel, { title: 'Source' })
      yield* send(kernel, source.id, 'kept')
      const fork = yield* kernel.invoke(threadsFork, { threadId: source.id })
      yield* kernel.invoke(threadsArchive, { thread: fork.id })
      const document = yield* kernel.invoke(threadsExport, { threadId: fork.id })

      const imported = yield* kernel.invoke(threadsImport, { document, asNew: true })
      assert.deepStrictEqual(imported.forkedFrom, { threadId: source.id, seq: 1 })
      assert.isNotNull(imported.archivedAt)
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsList, {})).threads.map(thread => thread.id),
        [source.id],
        'an imported archived thread stays hidden from the default list',
      )
    }).pipe(Effect.provide(database)),
  )
})

describe('threads.adopt', () => {
  it.live('adopts an exported thread with the same thread id, message ids and seq; a thread already here is refused', () =>
    Effect.gen(function* () {
      // The source installation: its own database, where the thread already exists.
      const document = yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const source = yield* createThread(kernel, { title: 'Moving', project: 'web' })
        yield* send(kernel, source.id, 'first message')
        yield* send(kernel, source.id, 'second message')
        const document = yield* kernel.invoke(threadsExport, { threadId: source.id })
        const refused = yield* Effect.flip(kernel.invoke(threadsAdopt, { document }))
        assert.strictEqual(refused._tag, 'ThreadAlreadyExists')
        assert.deepStrictEqual(seqsOf((yield* kernel.invoke(threadsExport, { threadId: source.id })).messages), [1, 2], 'a refused adopt changes nothing')

        return document
      }).pipe(Effect.provide(database))

      // The new host: a fresh database.
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const adopted = yield* kernel.invoke(threadsAdopt, { document })
        assert.deepStrictEqual(adopted, document.thread, 'the thread keeps its id, lineage and timestamps')

        const copy = yield* kernel.invoke(threadsExport, { threadId: document.thread.id })
        assert.deepStrictEqual(idsOf(copy.messages), idsOf(document.messages), 'message ids are kept')
        assert.deepStrictEqual(seqsOf(copy.messages), [1, 2], 'seq is kept')
        assert.deepStrictEqual(copy.messages, document.messages)
        assert.deepStrictEqual(
          (yield* kernel.invoke(threadsSearch, { query: 'second message' })).hits.map(hit => hit.thread.id),
          [document.thread.id],
          'adopted messages are searchable',
        )

        assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsAdopt, { document })))._tag, 'ThreadAlreadyExists', 'adopting twice is refused')
      }).pipe(Effect.provide(database))
    }),
  )
})
