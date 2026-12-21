// @vitest-environment happy-dom
import { IslandEvents } from '@notrecode/web-plugin'
import { Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Schema, Stream } from 'effect'
import { ThreadsEvent, threadsArchive, threadsList, threadsRename, threadsWatch } from '../src/contracts.ts'
import { makeThreadsPlugin } from '../src/index.ts'
import { LoadThreadsPage, ReadClock, ThreadListMessage, ThreadListNoDeps, WaitSlowMore } from '../src/ui/thread-list.ts'
import { alice, createThread, database } from './harness.ts'

/**
 * The thread list against a real threads plugin, through the races a live sidebar meets: a next page that answers after
 * an archive, a disconnect longer than the history the server keeps, a reconnect, and deltas the feed delivers twice.
 * Whatever the order, the list ends as SQLite's: every live thread once, in `threads.list` order, the archived one never,
 * and the reconnect costs one relist.
 */

const pageName = 'thread-list-island/LoadThreadsPage'
const clockName = 'thread-list-island/ReadClock'
const slowName = 'thread-list-island/WaitSlowMore'
const kept = 4

const PageArgs = Schema.Struct({ cursor: Schema.optionalKey(Schema.String), append: Schema.Boolean, refresh: Schema.optionalKey(Schema.Boolean) })
type PageArgs = typeof PageArgs.Type
const pageArgs = Schema.decodeUnknownSync(PageArgs)
const slowArgs = Schema.decodeUnknownSync(Schema.Struct({ cursor: Schema.String }))

/** A seeded run: how many threads, which next-page row is archived, how many changes happen while disconnected. */
const scenario = (seed: number) => {
  let state = seed * 7919 + 17
  const next = (bound: number) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state % bound
  }
  return { threads: 35 + next(30), archived: next(5), missed: kept + 1 + next(6) }
}

const answer = (kernel: KernelShape, args: PageArgs) =>
  Effect.map(kernel.invoke(threadsList, { limit: 30, roots: true, ...(args.cursor === undefined ? {} : { cursor: args.cursor }) }), page =>
    ThreadListMessage.ReceivedPage({
      threads: page.threads,
      next: page.next,
      append: args.append,
      empty: page.empty,
      refresh: args.refresh === true,
      ...(page.since === undefined ? {} : { since: page.since }),
    }),
  )

/** Everything the watch sends until `done` holds for what it sent so far. */
const readUntil = (pull: Effect.Effect<ReadonlyArray<ThreadsEvent>, unknown>, done: (events: ReadonlyArray<ThreadsEvent>) => boolean) =>
  Effect.gen(function* () {
    const events: Array<ThreadsEvent> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads the stream in order
    while (!done(events)) events.push(...(yield* pull))

    return events
  })

const watch = (kernel: KernelShape, since: string | undefined) =>
  Stream.toPull(kernel.stream(threadsWatch, since === undefined ? { limit: 0 } : { limit: 0, since }).pipe(Stream.provideService(CurrentInvocation, alice)))

const cursorOf = (events: ReadonlyArray<ThreadsEvent>) =>
  events.reduce<string | undefined>((last, event) => (event._tag !== 'Gone' && event.cursor !== undefined ? event.cursor : last), undefined)

describe('the thread list as one collection', () => {
  for (const seed of [1, 2, 3, 4]) {
    const run = scenario(seed)
    it.live(`seed ${seed}: ${run.threads} threads, archive next-page row ${run.archived}, ${run.missed} changes while away`, () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: kept })])
        yield* Effect.forEach(
          Array.from({ length: run.threads }, (_, n) => `t${n + 1}`),
          title => createThread(kernel, { title }),
          { discard: true },
        )

        const s = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
        const deliver = (events: ReadonlyArray<ThreadsEvent>) => {
          for (const event of events) {
            settle()
            s.subscription('threads', ThreadListMessage.Watched({ event }))
          }
        }
        const pendingPages = () => s.pending.filter(entry => entry.command.name === pageName).map(entry => pageArgs(entry.command.args))
        // Side work a page starts: a clock read for the row ages and a "still loading" timer; neither changes membership.
        const settle = () => {
          for (let entry = sideWork(); entry !== undefined; entry = sideWork())
            if (entry.command.name === clockName) s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
            else s.resolve(WaitSlowMore, ThreadListMessage.SlowMore(slowArgs(entry.command.args)))
        }
        const sideWork = () => s.pending.find(entry => entry.command.name === clockName || entry.command.name === slowName)
        const settlePage = (message: ThreadListMessage) => {
          s.resolve(LoadThreadsPage, message)
          settle()
        }
        const resolvePage = (args: PageArgs) => Effect.map(answer(kernel, args), settlePage)

        // The feed opens with the page: its first snapshot is the list the page read, so the list drops it.
        const live = yield* Effect.scoped(
          Effect.gen(function* () {
            const pull = yield* watch(kernel, undefined)
            const opened = yield* readUntil(pull, events => events.length > 0)
            let cursor = cursorOf(opened)
            const [first] = pendingPages()
            assert.isDefined(first)
            yield* resolvePage(first ?? { append: false })

            // A row of the first page is renamed: its upsert is a delta the feed will deliver again later.
            const shown = s.model.threads[0]
            assert.isDefined(shown)
            yield* kernel.invoke(threadsRename, { thread: shown?.id ?? '', title: 'renamed' })
            const renamed = yield* readUntil(pull, events => events.some(event => event._tag === 'Upserted'))
            deliver(renamed)
            cursor = cursorOf(renamed) ?? cursor

            // The next page is asked for and read now, but answers only after a row of it is archived.
            s.send(ThreadListMessage.ReachedEnd())
            settle()
            const more = pendingPages().find(args => args.append)
            assert.isDefined(more)
            const stale = yield* answer(kernel, more ?? { append: true })
            const victim = stale.threads[run.archived]
            assert.isDefined(victim)
            const victimId = victim?.id ?? ''
            yield* kernel.invoke(threadsRename, { thread: victimId, title: 'about to go' })
            yield* kernel.invoke(threadsArchive, { thread: victimId })
            const archived = yield* readUntil(pull, events => events.some(event => event._tag === 'Removed'))
            deliver(archived)
            cursor = cursorOf(archived) ?? cursor
            settlePage(stale)
            assert.notInclude(
              s.model.threads.map(thread => thread.id),
              victimId,
              'a page read before the archive does not draw the archived row',
            )

            return { cursor, victimId, replay: [...renamed, ...archived] }
          }),
        )

        // Away for longer than the server keeps: more changes than its history holds.
        yield* Effect.forEach(
          Array.from({ length: run.missed }, (_, n) => `away${n + 1}`),
          title => createThread(kernel, { title }),
          { discard: true },
        )

        const before = s.pending.length
        const back = yield* watch(kernel, live.cursor)
        const resumed = yield* readUntil(back, events => events.some(event => event._tag === 'Snapshot'))
        deliver(resumed)
        // The feed delivers what it already sent once more: the pre-archive upsert of the archived row among it.
        deliver(live.replay)
        deliver(resumed.filter(event => event._tag !== 'Snapshot' && event._tag !== 'Gone'))

        const relists = s.pending.slice(before).filter(entry => entry.command.name === pageName && !pageArgs(entry.command.args).append)
        assert.strictEqual(relists.length, 1, 'the reconnect relists exactly once')
        const [relist] = pendingPages()
        assert.isDefined(relist)
        yield* resolvePage(relist ?? { append: false })
        // And again once the relist drew its rows, out of order: the archive first, the upserts before it after.
        deliver(live.replay.toReversed())
        // Scrolled to the end: one page after the other, as the list asks for them.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- pages answer in order
        while (s.model.next !== null || pendingPages().length > 0) {
          if (pendingPages().length === 0) s.send(ThreadListMessage.ReachedEnd())
          settle()
          const [page] = pendingPages()
          if (page === undefined) break
          yield* resolvePage(page)
        }

        const truth = yield* kernel.invoke(threadsList, { limit: 200, roots: true })
        const ids = s.model.threads.map(thread => thread.id)
        assert.notInclude(ids, live.victimId, 'the archived row never comes back')
        assert.deepStrictEqual(
          ids,
          truth.threads.map(thread => thread.id),
        )
      }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
    )
  }

  it.live('archiving 1 of 200 threads moves under 2 kB on the feed and reads no threads.list page', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      yield* Effect.forEach(
        Array.from({ length: 200 }, (_, n) => `t${n + 1}`),
        title => createThread(kernel, { title }),
        { discard: true },
      )
      const s = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
      const pull = yield* watch(kernel, undefined)
      yield* readUntil(pull, events => events.length > 0)
      s.resolve(LoadThreadsPage, yield* answer(kernel, { append: false }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))

      const victim = s.model.threads[3]?.id ?? ''
      yield* kernel.invoke(threadsArchive, { thread: victim })
      const sent = yield* readUntil(pull, events => events.some(event => event._tag === 'Removed'))
      const bytes = sent.reduce((total, event) => total + JSON.stringify(Schema.encodeSync(ThreadsEvent)(event)).length, 0)
      for (const event of sent) s.subscription('threads', ThreadListMessage.Watched({ event }))

      assert.isAtMost(bytes, 2048)
      assert.notInclude(
        s.model.threads.map(thread => thread.id),
        victim,
      )
      assert.deepStrictEqual(
        s.pending.filter(entry => entry.command.name === pageName),
        [],
      )
      console.log(`traffic: ${sent.length} events, ${bytes} bytes`)
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )

  it.live('a refresh after new threads pushed rows onto a loaded page keeps every thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
      yield* Effect.forEach(
        Array.from({ length: 40 }, (_, n) => `t${n + 1}`),
        title => createThread(kernel, { title }),
        { discard: true },
      )
      const s = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
      const pages = () => s.pending.filter(entry => entry.command.name === pageName).map(entry => pageArgs(entry.command.args))
      const settleClock = () => {
        while (s.pending.some(entry => entry.command.name === clockName || entry.command.name === slowName))
          if (s.pending.some(entry => entry.command.name === clockName)) s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
          else s.resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: s.model.next ?? '' }))
      }
      const readAll = Effect.gen(function* () {
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- pages answer in order
        while (s.model.next !== null || pages().length > 0) {
          if (pages().length === 0) s.send(ThreadListMessage.ReachedEnd())
          settleClock()
          const [page] = pages()
          if (page === undefined) break
          s.resolve(LoadThreadsPage, yield* answer(kernel, page))
          settleClock()
        }
      })
      yield* readAll
      assert.strictEqual(s.model.threads.length, 40)

      // Made while the feed was away: they push the oldest rows of the first page onto the second, already loaded.
      yield* Effect.forEach(['n1', 'n2', 'n3', 'n4', 'n5'], title => createThread(kernel, { title }), { discard: true })
      s.send(ThreadListMessage.Refresh())
      yield* readAll

      const truth = yield* kernel.invoke(threadsList, { limit: 200, roots: true })
      assert.deepStrictEqual(
        s.model.threads.map(thread => thread.id),
        truth.threads.map(thread => thread.id),
      )
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )
})
