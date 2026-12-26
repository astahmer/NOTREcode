import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Duration, Effect, Option, Queue, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { threadsArchive, threadsArchiveHolds, threadsFork, threadsHousekeeping, threadsUnlistedKinds } from '../src/contracts.ts'
import type { ThreadsHousekeepingOptions } from '../src/housekeeping.ts'
import { makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { agent, createThread, database, send, watchMessages } from './harness.ts'

/** Each `threads.archive` lands in `archived`: the test waits on the event, never on time. */
const observeArchives = (archived: Queue.Queue<string>) =>
  definePlugin({
    id: 'fixture-thread-archives',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(threadsArchive).observe({
        name: 'record',
        tap: event => (event._tag === 'Succeeded' ? Effect.asVoid(Queue.offer(archived, event.output.id)) : Effect.void),
      }),
    ]),
  })

/** A plugin holding one thread: what a goal, a failed turn or unlanded revisions contribute to `threads.archiveHolds`. */
const holdThread = (held: Ref.Ref<string>) =>
  definePlugin({
    id: 'fixture-archive-hold',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(threadsArchiveHolds).finalize({
        name: 'fixture-hold',
        map: (output, input) =>
          Effect.map(Ref.get(held), id =>
            id === input.thread ? { holds: [...output.holds, { by: 'fixture', reason: 'unfinished work', hint: 'Finish it first.' }] } : output,
          ),
      }),
    ]),
  })

/** Forks linked as a side chat get no row of their own. */
const unlistedSideChats = definePlugin({
  id: 'fixture-unlisted',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(threadsUnlistedKinds).finalize({ name: 'fixture-unlisted', map: output => Effect.succeed({ kinds: [...output.kinds, 'side-chat'] }) }),
  ]),
})

const housekeepingOptions = (options: { readonly keep?: ThreadsHousekeepingOptions['keep'] } = {}): ThreadsHousekeepingOptions => ({
  settleAfter: '1 day',
  archiveAfter: '7 days',
  sweepEvery: '1 hour',
  keep: options.keep ?? (() => Effect.succeed(false)),
})

describe('auto-archive housekeeping', () => {
  it.effect(
    'archives a thread at the first hourly sweep past seven days idle, and never at seven days',
    () =>
      Effect.gen(function* () {
        const archived = yield* Queue.unbounded<string>()
        const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ housekeeping: housekeepingOptions() }), observeArchives(archived)])
        const idle = yield* createThread(kernel, { title: 'Idle branch' })

        // The first sweep runs a minute after boot: nothing has settled yet.
        yield* TestClock.adjust('1 minute')
        assert.isTrue(Option.isNone(yield* Queue.poll(archived)))
        // Exactly seven days idle: the last sweep ran at 6 days 23 h 1 min, while the thread was inside the threshold.
        yield* TestClock.adjust(Duration.minutes(6 * 24 * 60 + 23 * 60 + 59))
        assert.isTrue(Option.isNone(yield* Queue.poll(archived)), 'never archived inside seven days idle')
        const waiting = yield* kernel.invoke(threadsHousekeeping, {})
        const row = waiting.threads.find(thread => thread.thread.id === idle.id)
        assert.isDefined(row)
        assert.strictEqual(row?.archivesAt, idle.updatedAt + 7 * 24 * 60 * 60 * 1000, 'seven days from the last write, total')
        assert.strictEqual(row?.settledAt, idle.updatedAt + 24 * 60 * 60 * 1000)
        // The next sweep is a minute past seven days: archived.
        yield* TestClock.adjust('1 minute')
        assert.strictEqual(yield* Queue.take(archived), idle.id)

        const state = yield* kernel.invoke(threadsHousekeeping, {})
        assert.isTrue(state.enabled)
        assert.strictEqual(state.settleAfterHours, 24)
        assert.strictEqual(state.archiveAfterDays, 7)
        assert.deepStrictEqual(state.threads, [], 'an archived thread is no longer a settlement candidate')
      }).pipe(Effect.provide(database)),
    // 169 hourly sweeps under TestClock cost ~1 s on a loaded machine: the default 2 s timeout is too tight.
    5000,
  )

  it.effect(
    'a thread is kept while its side chat is used or held, and the side chat is never archived on its own',
    () =>
      Effect.gen(function* () {
        const archived = yield* Queue.unbounded<string>()
        const held = yield* Ref.make('')
        const kernel = yield* makeKernelWithBus([
          makeThreadsPlugin({ housekeeping: housekeepingOptions() }),
          unlistedSideChats,
          holdThread(held),
          observeArchives(archived),
        ])
        const main = yield* createThread(kernel, { title: 'Main' })
        yield* send(kernel, main.id, 'hello')
        const side = yield* kernel.invoke(threadsFork, { threadId: main.id, title: 'Side chat', linkKind: 'side-chat' })
        yield* TestClock.adjust('5 days')
        yield* send(kernel, side.id, 'still asking')
        const usedAt = main.updatedAt + Duration.toMillis('5 days')

        yield* TestClock.adjust('3 days')
        assert.isTrue(Option.isNone(yield* Queue.poll(archived)), 'its side chat was used three days ago')
        const [row] = (yield* kernel.invoke(threadsHousekeeping, {})).threads
        assert.deepStrictEqual([row?.thread.id, row?.archivesAt], [main.id, usedAt + Duration.toMillis('7 days')])

        yield* Ref.set(held, side.id)
        yield* TestClock.adjust('5 days')
        assert.isTrue(Option.isNone(yield* Queue.poll(archived)), 'its side chat holds unfinished work')
        const state = yield* kernel.invoke(threadsHousekeeping, {})
        assert.deepStrictEqual(
          state.threads.map(each => [each.thread.id, each.kept]),
          [[main.id, 'held']],
        )

        yield* Ref.set(held, '')
        yield* TestClock.adjust('1 hour')
        assert.strictEqual(yield* Queue.take(archived), main.id)
      }).pipe(Effect.provide(database)),
    // 313 hourly sweeps under TestClock: same reason as the first test.
    5000,
  )

  it.effect(
    'a message on day five restarts the idle clock; a thread its setting keeps is never archived',
    () =>
      Effect.gen(function* () {
        const archived = yield* Queue.unbounded<string>()
        const keptId = yield* Ref.make('')
        // The sweeper's keep predicate reads the id after the thread exists: one kernel, one database.
        const kernel = yield* makeKernelWithBus([
          makeThreadsPlugin({ housekeeping: housekeepingOptions({ keep: thread => Effect.map(Ref.get(keptId), id => thread === id) }) }),
          observeArchives(archived),
        ])
        const kept = yield* createThread(kernel, { title: 'Kept branch' })
        yield* Ref.set(keptId, kept.id)
        const written = yield* createThread(kernel, { title: 'Written branch' })

        yield* TestClock.adjust('5 days')
        yield* send(kernel, written.id, 'still working')
        // Seven days after the day-five write: inside the threshold, no matter how old the thread itself is.
        yield* TestClock.adjust('7 days')
        assert.isTrue(Option.isNone(yield* Queue.poll(archived)), 'the write restarted the idle clock')
        yield* TestClock.adjust('1 minute')
        assert.strictEqual(yield* Queue.take(archived), written.id)
        // The kept thread outlives every sweep.
        yield* TestClock.adjust('1 day')
        assert.isTrue(Option.isNone(yield* Queue.poll(archived)))
      }).pipe(Effect.provide(database)),
    // 193 hourly sweeps under TestClock: same reason as the first test.
    5000,
  )

  it.effect('threads.housekeeping lists a settled thread with its archive time and why it is kept', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ housekeeping: housekeepingOptions({ keep: () => Effect.succeed(true) }) })])
      const kept = yield* createThread(kernel, { title: 'Kept branch' })
      yield* TestClock.adjust('2 days')

      const state = yield* kernel.invoke(threadsHousekeeping, {})
      const row = state.threads.find(thread => thread.thread.id === kept.id)
      assert.isDefined(row)
      if (row === undefined) return
      assert.strictEqual(row.settledAt, kept.updatedAt + 24 * 60 * 60 * 1000)
      assert.strictEqual(row.archivesAt, kept.updatedAt + 7 * 24 * 60 * 60 * 1000, 'total idle, not settle plus the archive delay')
      assert.strictEqual(row.kept, 'setting')
    }).pipe(Effect.provide(database)),
  )

  it.effect(
    'a thread a plugin holds is never archived, and the state says who holds it and why',
    () =>
      Effect.gen(function* () {
        const archived = yield* Queue.unbounded<string>()
        const heldId = yield* Ref.make('')
        const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ housekeeping: housekeepingOptions() }), holdThread(heldId), observeArchives(archived)])
        const held = yield* createThread(kernel, { title: 'Unfinished branch' })
        yield* Ref.set(heldId, held.id)
        const free = yield* createThread(kernel, { title: 'Finished branch' })

        yield* TestClock.adjust('7 days')
        yield* TestClock.adjust('1 hour')
        assert.strictEqual(yield* Queue.take(archived), free.id)
        yield* TestClock.adjust('1 day')
        assert.isTrue(Option.isNone(yield* Queue.poll(archived)), 'the held thread outlives every sweep')

        const state = yield* kernel.invoke(threadsHousekeeping, {})
        const row = state.threads.find(thread => thread.thread.id === held.id)
        assert.strictEqual(row?.kept, 'held')
        assert.deepStrictEqual(row?.holds, [{ by: 'fixture', reason: 'unfinished work', hint: 'Finish it first.' }])
        assert.deepStrictEqual((yield* kernel.invoke(threadsArchiveHolds, { thread: free.id })).holds, [])
      }).pipe(Effect.provide(database)),
    // 193 hourly sweeps under TestClock: same reason as the first test.
    5000,
  )

  it.effect(
    'a thread somebody has open stays until they leave, and one only an agent follows does not',
    () =>
      Effect.gen(function* () {
        const archived = yield* Queue.unbounded<string>()
        const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ housekeeping: housekeepingOptions() }), observeArchives(archived)])
        const read = yield* createThread(kernel, { title: 'Open in a tab' })
        const followed = yield* createThread(kernel, { title: 'Followed by its agent' })
        yield* watchMessages(kernel, { thread: followed.id }, agent)

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* watchMessages(kernel, { thread: read.id })
            yield* TestClock.adjust('8 days')
            assert.strictEqual(yield* Queue.take(archived), followed.id)
            assert.isTrue(Option.isNone(yield* Queue.poll(archived)), 'the thread on screen outlives every sweep')
            const state = yield* kernel.invoke(threadsHousekeeping, {})
            assert.strictEqual(state.threads.find(thread => thread.thread.id === read.id)?.kept, 'watched')
          }),
        )
        yield* TestClock.adjust('1 hour')
        assert.strictEqual(yield* Queue.take(archived), read.id, 'the next sweep after they left')
      }).pipe(Effect.provide(database)),
    // 193 hourly sweeps under TestClock: same reason as the first test.
    5000,
  )

  it.effect(
    'respectHolds: false archives a held thread like any other',
    () =>
      Effect.gen(function* () {
        const archived = yield* Queue.unbounded<string>()
        const heldId = yield* Ref.make('')
        const kernel = yield* makeKernelWithBus([
          makeThreadsPlugin({ housekeeping: { ...housekeepingOptions(), respectHolds: false } }),
          holdThread(heldId),
          observeArchives(archived),
        ])
        const held = yield* createThread(kernel, { title: 'Unfinished branch' })
        yield* Ref.set(heldId, held.id)
        yield* TestClock.adjust('7 days')
        yield* TestClock.adjust('1 hour')
        assert.strictEqual(yield* Queue.take(archived), held.id)
      }).pipe(Effect.provide(database)),
    5000,
  )

  it.effect('archiveEmptyAfter archives a draft nothing was sent in within a quarter of its delay, and leaves a used thread alone', () =>
    Effect.gen(function* () {
      const archived = yield* Queue.unbounded<string>()
      const kernel = yield* makeKernelWithBus([
        makeThreadsPlugin({ housekeeping: { ...housekeepingOptions(), archiveEmptyAfter: '1 hour' } }),
        observeArchives(archived),
      ])
      const draft = yield* createThread(kernel, { title: 'New thread' })
      const used = yield* createThread(kernel, { title: 'Fix login' })
      yield* send(kernel, used.id, 'hello')

      yield* TestClock.adjust('59 minutes')
      assert.isTrue(Option.isNone(yield* Queue.poll(archived)), 'an hour has not passed yet')
      yield* TestClock.adjust('16 minutes')
      assert.strictEqual(yield* Queue.take(archived), draft.id)
      yield* TestClock.adjust('1 day')
      assert.isTrue(Option.isNone(yield* Queue.poll(archived)), 'the thread with a message waits for archiveAfter')
    }).pipe(Effect.provide(database)),
  )

  it.effect('without housekeeping options there is no sweeper: a thread idle for a year is never archived', () =>
    Effect.gen(function* () {
      const archived = yield* Queue.unbounded<string>()
      const kernel = yield* makeKernelWithBus([threadsPlugin, observeArchives(archived)])
      yield* createThread(kernel, { title: 'Idle branch' })
      yield* TestClock.adjust('400 days')
      assert.isTrue(Option.isNone(yield* Queue.poll(archived)))
      const state = yield* kernel.invoke(threadsHousekeeping, {})
      assert.isFalse(state.enabled)
      assert.strictEqual(state.settleAfterHours, 6, 'the read still reports the defaults the sweeper would use')
      assert.strictEqual(state.archiveAfterDays, 7)
    }).pipe(Effect.provide(database)),
  )
})
