import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Clock, Effect, Tracer } from 'effect'
import { TestClock } from 'effect/testing'
import { threadsFork, threadsLink } from '../src/contracts.ts'
import { emptyFacts, type ThreadFacts, threadsFacts, threadsMark } from '../src/facts-contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { threadsSee } from '../src/seen-contracts.ts'
import { agent, alice, createThread, database, recordingTracer, send, statements } from './harness.ts'

/**
 * A row's facts for many threads at once. One thread at a time, every thread paid a read of its own place, its marks, its
 * messages, its `updated_at` and its parent: 809 statements for a page of 100 rows. The reads are set reads now, so the
 * facts of every kind of thread are pinned here, one call for all of them, and a page of 100 costs a fixed few.
 */

/** A thread with no message answers `emptyFacts` with `empty`: only what the sqlite read fills differs. */
const expected = (thread: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({ ...emptyFacts(thread), empty: true, ...over })

/** A facts answer as sorted `field=value` lines: a change shows as the one line that differs. */
const listed = (facts: ThreadFacts) =>
  Object.entries(facts)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)

describe('a row of the thread list, read with the others', () => {
  it.effect('pins the facts of every kind of thread: unread, read, done, pinned, snoozed, a parent, a fork, an unknown id', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const factsOf = (ids: ReadonlyArray<string>) =>
        Effect.map(kernel.invoke(threadsFacts, { threads: ids }).pipe(withInvocation(alice)), found => found.facts)
      const mark = (thread: string, input: Omit<typeof threadsMark.input.Type, 'thread'>) =>
        kernel.invoke(threadsMark, { thread, ...input }).pipe(withInvocation(alice))
      const see = (thread: string, seq: number) => kernel.invoke(threadsSee, { thread, seq }).pipe(withInvocation(alice))
      const threadWith = (title: string, lines: ReadonlyArray<readonly [string, typeof agent | undefined]>) =>
        Effect.gen(function* () {
          const thread = yield* createThread(kernel, { title })
          for (const [value, as] of lines) yield* send(kernel, thread.id, value, as ?? alice)

          return thread.id
        })

      // Never opened: a message nobody has read, and no place of alice's yet.
      const neverOpened = yield* threadWith('Never opened', [['hello', undefined]])
      // Unread: alice read up to the first message, someone else answered after it.
      const unread = yield* threadWith('Unread', [
        ['hello', undefined],
        ['an answer', agent],
      ])
      yield* see(unread, 1)
      // Read: the same thread, read to its newest message.
      const read = yield* threadWith('Read', [
        ['hello', undefined],
        ['an answer', agent],
      ])
      yield* see(read, 2)
      // The newest message is alice's own: his place is one behind it.
      const ownNewest = yield* threadWith('Own newest', [
        ['mine', undefined],
        ['an answer', agent],
      ])
      yield* see(ownNewest, 2)
      yield* send(kernel, ownNewest, 'mine again')
      // Done, and done then reopened by someone else.
      const done = yield* threadWith('Done', [['hello', undefined]])
      yield* mark(done, { done: true })
      const doneReopened = yield* threadWith('Done reopened', [['hello', undefined]])
      yield* mark(doneReopened, { done: true })
      yield* send(kernel, doneReopened, 'an answer', agent)
      // Pinned, snoozed into the future, and snoozed until a time already past.
      const pinned = yield* threadWith('Pinned', [['hello', undefined]])
      yield* mark(pinned, { pinned: true })
      const later = Date.UTC(2100, 0, 1)
      const snoozed = yield* threadWith('Snoozed', [['hello', undefined]])
      yield* mark(snoozed, { snoozedUntil: later })
      const woken = yield* threadWith('Snoozed until it passes', [['hello', undefined]])
      // Snoozed until an hour from now, and the clock below moves two hours past it: a snooze the facts keep only while
      // it lasts.
      yield* mark(woken, { snoozedUntil: (yield* Clock.currentTimeMillis) + 3_600_000 })
      // A child of a parent in the same project, and of one in another project.
      const parent = yield* threadWith('Parent', [['hello', undefined]])
      const child = yield* createThread(kernel, { title: 'Child' })
      yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent, kind: 'subagent' })
      const elsewhere = yield* createThread(kernel, { title: 'Parent elsewhere', project: '/work/docs' })
      const acrossProject = yield* createThread(kernel, { title: 'Child elsewhere', project: '/work/app' })
      yield* kernel.invoke(threadsLink, { threadId: acrossProject.id, parentId: elsewhere.id, kind: 'delegation' })
      // A thread with no message at all.
      const blank = (yield* createThread(kernel, { title: 'Blank' })).id
      // A fork whose newest message is the source's: it stores none of its own.
      const source = yield* threadWith('Source', [
        ['one', undefined],
        ['two', agent],
        ['three', undefined],
        ['four', agent],
        ['five', undefined],
        ['six', agent],
      ])
      const forked = yield* kernel.invoke(threadsFork, { threadId: source, atSeq: 6 }).pipe(withInvocation(alice))
      yield* see(forked.id, 5)
      // More than 20 messages after the place, the one from someone else older than the 20 newest.
      const long = yield* threadWith('Long', [['hello', undefined]])
      yield* see(long, 1)
      yield* send(kernel, long, 'an answer', agent)
      for (let index = 1; index <= 20; index += 1) yield* send(kernel, long, `mine ${String(index)}`)
      // An id no thread has.
      const unknown = 'no-such-thread'

      // One expected answer per thread, in the order asked: each case names itself when it differs.
      const wanted: ReadonlyArray<readonly [string, string, ThreadFacts]> = [
        ['never opened', neverOpened, expected(neverOpened, { empty: false })],
        ['unread', unread, expected(unread, { empty: false, unread: true })],
        ['read', read, expected(read, { empty: false })],
        ['own newest message', ownNewest, expected(ownNewest, { empty: false })],
        ['done', done, expected(done, { empty: false, done: true })],
        ['done, reopened', doneReopened, expected(doneReopened, { empty: false })],
        ['pinned', pinned, expected(pinned, { empty: false, pinned: true })],
        ['snoozed into the future', snoozed, expected(snoozed, { empty: false, snoozedUntil: later })],
        ['snoozed until a time past', woken, expected(woken, { empty: false })],
        ['child of a parent', child.id, expected(child.id, { parent })],
        ['parent with one subagent', parent, expected(parent, { empty: false, subagents: 1 })],
        ['parent in another project', acrossProject.id, expected(acrossProject.id, { parent: elsewhere.id, parentElsewhere: true })],
        ['no message', blank, expected(blank)],
        // Its newest message is the source's, so neither message read of its own sees one.
        ['fork whose newest is shared', forked.id, expected(forked.id, { empty: false, unread: true })],
        // The 20 newest after alice's place are all his own; the agent's is the 21st.
        ['more than 20 after the place', long, expected(long, { empty: false })],
        ['an unknown id', unknown, expected(unknown)],
      ]
      yield* TestClock.adjust('2 hours')
      const facts = yield* factsOf(wanted.map(([, id]) => id))
      assert.lengthOf(facts, wanted.length)
      for (const [index, [label, id, answer]] of wanted.entries()) {
        const found = facts[index]
        assert.ok(found !== undefined, `${label} (${id}) is missing`)
        assert.deepStrictEqual(listed(found), listed(answer), `${label} (${id})`)
      }
    }).pipe(Effect.provide(database)),
  )

  it.effect("a dragged thread keeps its place as data: orderAt is the caller's, kept by later marks, cleared by null", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Dragged' })
      yield* send(kernel, thread.id, 'hello')
      const orderOf = (as: typeof alice) =>
        Effect.map(kernel.invoke(threadsFacts, { threads: [thread.id] }).pipe(withInvocation(as)), found => found.facts[0]?.orderAt)
      const mark = (input: Omit<typeof threadsMark.input.Type, 'thread'>) =>
        kernel.invoke(threadsMark, { thread: thread.id, ...input }).pipe(withInvocation(alice))

      assert.strictEqual(yield* orderOf(alice), undefined)
      yield* mark({ orderAt: 1_500.5 })
      assert.strictEqual(yield* orderOf(alice), 1_500.5)
      // Another reader's list is untouched.
      assert.strictEqual(yield* orderOf(agent), undefined)
      // A later mark that says nothing of the order keeps it.
      yield* mark({ pinned: true })
      assert.strictEqual(yield* orderOf(alice), 1_500.5)
      yield* mark({ orderAt: null })
      assert.strictEqual(yield* orderOf(alice), undefined)
    }).pipe(Effect.provide(database)),
  )

  it.live('a page of 100 rows is a fixed few statements, not one set per thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const ids: Array<string> = []
      for (let index = 1; index <= 100; index += 1) {
        const thread = yield* createThread(kernel, { title: `Row ${String(index)}` })
        yield* send(kernel, thread.id, `hello ${String(index)}`)
        ids.push(thread.id)
      }
      const { spans, tracer } = recordingTracer()
      const facts = yield* kernel.invoke(threadsFacts, { threads: ids }).pipe(withInvocation(alice), Effect.provideService(Tracer.Tracer, tracer))
      assert.lengthOf(facts.facts, 100)
      const reads = statements(spans)
      assert.isBelow(reads.length, 30, `100 rows cost ${String(reads.length)} statements`)
    }).pipe(Effect.provide(database)),
  )
})
