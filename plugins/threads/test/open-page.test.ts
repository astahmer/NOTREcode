import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'

import { Effect, Stream, Tracer } from 'effect'
import { messagesList } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { alice, createThread, database, send, seqs, texts, watchMessages } from './harness.ts'

/** Records the spans the effect under it opens, so a case can count what the read actually ran. */
const recordingTracer = () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span: options => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  })
  return { spans, tracer }
}

/** The compiled SQL of every statement the spans recorded: the driver opens one span per statement it executes. */
const statements = (spans: ReadonlyArray<Tracer.NativeSpan>) =>
  spans.flatMap(span => {
    const text = span.attributes.get('db.query.text')
    return typeof text === 'string' ? [text] : []
  })

/** `count` messages `m1…mN` in one thread, so every seq is its index. */
const threadOf = (count: number) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([threadsPlugin])
    const thread = yield* createThread(kernel)
    yield* Effect.forEach(
      Array.from({ length: count }, (_, index) => index + 1),
      index => send(kernel, thread.id, `m${index}`),
      { concurrency: 1 },
    )

    return { kernel, thread }
  })

describe('messages.watch: the bounded first page', () => {
  it.live('opens on the newest `tail` messages, in one snapshot, with the cursor of the page before it', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(200)
      const watch = yield* watchMessages(kernel, { thread: thread.id, tail: 20 })
      const first = watch.first
      assert.strictEqual(first._tag, 'Snapshot')
      if (first._tag !== 'Snapshot') return
      assert.lengthOf(first.messages, 20, 'one page, not the history')
      assert.deepStrictEqual(
        seqs(first),
        Array.from({ length: 20 }, (_, index) => 181 + index),
      )
      assert.deepStrictEqual(
        texts(first),
        Array.from({ length: 20 }, (_, index) => `m${181 + index}`),
      )
      assert.strictEqual(first.cursor, 200, 'the live deltas resume after the page')
      assert.strictEqual(first.earlier, 181, 'the page before it starts below the oldest message it carries')
    }).pipe(Effect.provide(database)),
  )

  it.live('pages backwards with messages.list and every page joins the one above it without a gap or a repeat', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(200)
      const watch = yield* watchMessages(kernel, { thread: thread.id, tail: 20 })
      const first = watch.first
      if (first._tag !== 'Snapshot') return assert.fail('the first element is a snapshot')
      const pages: Array<ReadonlyArray<number>> = [seqs(first)]
      let cursor: number | null | undefined = first.earlier
      while (typeof cursor === 'number') {
        const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', cursor, limit: 20 })
        pages.push(page.messages.map(message => message.seq).toReversed())
        cursor = page.next
      }
      // Each page is ascending; walked from the newest back, the whole thread is 1…200 once.
      const flat = pages.toReversed().flat()
      assert.deepStrictEqual(
        flat,
        Array.from({ length: 200 }, (_, index) => index + 1),
        'every seq once, ascending, no gap',
      )
      assert.lengthOf(pages, 10, '200 messages in pages of 20')
      assert.isNull(cursor, 'the last page reports no page before it')
    }).pipe(Effect.provide(database)),
  )

  it.live('paging stays stable while messages are appended: a page in flight never repeats or skips a seq', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(100)
      const watch = yield* watchMessages(kernel, { thread: thread.id, tail: 10 })
      const first = watch.first
      if (first._tag !== 'Snapshot') return assert.fail('the first element is a snapshot')
      const pageBelow = first.earlier
      assert.strictEqual(pageBelow, 91)
      // Appends land above the page being read, and the live stream reports them from the page's own cursor.
      yield* Effect.forEach(
        Array.from({ length: 5 }, (_, index) => index + 101),
        index => send(kernel, thread.id, `m${index}`),
        { concurrency: 1 },
      )
      const older = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', cursor: pageBelow ?? 0, limit: 10 })
      const olderSeqs = older.messages.map(message => message.seq).toReversed()
      assert.deepStrictEqual(
        olderSeqs,
        Array.from({ length: 10 }, (_, index) => 81 + index),
      )
      const overlap = olderSeqs.filter(seq => seqs(first).includes(seq))
      assert.deepStrictEqual(overlap, [], 'the page below never repeats a seq of the page above')
      const delta = yield* watch.next
      assert.deepStrictEqual(seqs(delta), [101], 'the appends arrive as deltas after the page, never inside it')
    }).pipe(Effect.provide(database)),
  )

  it.live('replaying from the snapshot cursor yields the same sequence the live stream delivered', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(50)
      const live = yield* watchMessages(kernel, { thread: thread.id, tail: 10 })
      const first = live.first
      if (first._tag !== 'Snapshot') return assert.fail('the first element is a snapshot')
      const liveSeqs = [...seqs(first)]
      for (let index = 0; index < 3; index++) {
        yield* send(kernel, thread.id, `after-${index}`)
        liveSeqs.push(...seqs(yield* live.next))
      }
      // A reconnect asks for everything after the page's cursor: the same messages, in the same order, once each.
      const replayed = yield* watchMessages(kernel, { thread: thread.id, cursor: first.cursor })
      const replayedFirst = replayed.first
      if (replayedFirst._tag !== 'Snapshot') return assert.fail('the reconnect starts with a snapshot')
      assert.deepStrictEqual(seqs(replayedFirst), liveSeqs.slice(-3))
      assert.isUndefined(replayedFirst.earlier, 'an unbounded snapshot carries no page cursor')
    }).pipe(Effect.provide(database)),
  )

  it.live('a watch without `tail` opens on its newest page and says nothing older exists; one with a cursor answers what came after it, and no `earlier`', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(30)
      const watch = yield* watchMessages(kernel, { thread: thread.id })
      const first = watch.first
      if (first._tag !== 'Snapshot') return assert.fail('the first element is a snapshot')
      assert.lengthOf(first.messages, 30)
      assert.isNull(first.earlier, 'the thread fits the default page')
      const resumed = yield* watchMessages(kernel, { thread: thread.id, cursor: 10 })
      const resumedFirst = resumed.first
      if (resumedFirst._tag !== 'Snapshot') return assert.fail('the resumed watch starts with a snapshot')
      assert.deepStrictEqual(
        seqs(resumedFirst),
        Array.from({ length: 20 }, (_, index) => 11 + index),
      )
      assert.isUndefined(resumedFirst.earlier)
    }).pipe(Effect.provide(database)),
  )

  it.live('a tail larger than the history is the whole thread, and `earlier` says nothing else is there', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(5)
      const watch = yield* watchMessages(kernel, { thread: thread.id, tail: 20 })
      const first = watch.first
      if (first._tag !== 'Snapshot') return assert.fail('the first element is a snapshot')
      assert.deepStrictEqual(seqs(first), [1, 2, 3, 4, 5])
      assert.isNull(first.earlier, 'nothing older exists')
    }).pipe(Effect.provide(database)),
  )

  it.live('an empty thread answers with an empty page and no cursor either way', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      const watch = yield* watchMessages(kernel, { thread: thread.id, tail: 10 })
      const first = watch.first
      if (first._tag !== 'Snapshot') return assert.fail('the first element is a snapshot')
      assert.deepStrictEqual([first.messages.length, first.cursor, first.earlier], [0, 0, null])
      yield* send(kernel, thread.id, 'first', alice)
      assert.deepStrictEqual(seqs(yield* watch.next), [1], 'the page never swallows a later message')
    }).pipe(Effect.provide(database)),
  )

  it.live('a `tail` above the page ceiling is refused rather than silently clamped', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      const failure = yield* Effect.flip(Stream.runCollect(Stream.take(kernel.streamEncoded('messages.watch', { thread: thread.id, tail: 5001 }), 1)))
      assert.strictEqual(failure._tag, 'InvalidInput')
    }).pipe(Effect.provide(database)),
  )

  it.live('the bounded read is one statement of `tail + 1` rows: the page plus the row below it', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* threadOf(60)
      const { spans, tracer } = recordingTracer()
      const watch = yield* watchMessages(kernel, { thread: thread.id, tail: 15 }).pipe(Effect.provideService(Tracer.Tracer, tracer))
      const first = watch.first
      if (first._tag !== 'Snapshot') return assert.fail('the first element is a snapshot')
      const reads = statements(spans).filter(statement => statement.includes('FROM messages'))
      assert.lengthOf(reads, 1, `the page is one statement, not one per message: ${reads.join(' | ')}`)
      // The page and the row below it, newest first, so the bound is the database's work and not a slice of the history.
      assert.match(reads[0] ?? '', /ORDER BY seq DESC LIMIT \?$/u, 'the page is bounded in the SQL')
      assert.strictEqual(first.earlier, 46, 'the oldest kept seq, which is where the next page starts')
      assert.lengthOf(first.messages, 15)
    }).pipe(Effect.provide(database)),
  )
})
