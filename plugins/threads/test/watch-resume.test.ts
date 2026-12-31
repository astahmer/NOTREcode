import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Stream } from 'effect'
import { type ThreadsEvent, threadsArchive, threadsList, threadsDelete, threadsSetProject, threadsWatch } from '../src/contracts.ts'
import { makeThreadsPlugin } from '../src/index.ts'
import { alice, createThread, database } from './harness.ts'

const watch = (kernel: KernelShape, input: typeof threadsWatch.input.Type) =>
  Stream.toPull(kernel.stream(threadsWatch, input).pipe(Stream.provideService(CurrentInvocation, alice)))

/** Pulls until `count` events arrived; the watch sends nothing more on its own. */
const take = (pull: Effect.Effect<ReadonlyArray<ThreadsEvent>, unknown>, count: number) =>
  Effect.gen(function* () {
    const events: Array<ThreadsEvent> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads the stream in order
    while (events.length < count) events.push(...(yield* pull))

    return events
  })

const cursorOf = (event: ThreadsEvent | undefined) => (event === undefined || event._tag === 'Gone' ? undefined : event.cursor)

const lastCursor = (events: ReadonlyArray<ThreadsEvent>) => {
  const cursor = cursorOf(events.findLast(event => cursorOf(event) !== undefined))
  assert.isDefined(cursor)
  return cursor
}

const titles = (count: number, prefix = 't') => Array.from({ length: count }, (_, n) => `${prefix}${n + 1}`)

const createAll = (kernel: KernelShape, names: ReadonlyArray<string>, project?: string) =>
  Effect.forEach(names, title => createThread(kernel, project === undefined ? { title } : { title, project }))

describe('threads.watch resume', () => {
  it.live('a watch resumed from its last cursor gets the changes it missed, in order, and no snapshot', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: 16 })])
      const first = yield* Effect.scoped(Effect.flatMap(watch(kernel, {}), pull => take(pull, 1)))
      assert.deepStrictEqual(
        first.map(event => event._tag),
        ['Snapshot'],
      )
      const missed = yield* createAll(kernel, titles(3))
      const archived = yield* kernel.invoke(threadsArchive, { thread: missed[0]?.id ?? '' }).pipe(withInvocation(alice))

      const resumed = yield* watch(kernel, { since: lastCursor(first) })
      const events = yield* take(resumed, 4)
      assert.deepStrictEqual(
        events.map(event => (event._tag === 'Upserted' ? event.thread.title : event._tag === 'Removed' ? `-${event.thread}` : event._tag)),
        ['t1', 't2', 't3', `-${archived.id}`],
      )
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )

  it.live('a cursor older than the kept history answers Gone, then one snapshot of every live thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: 4 })])
      const first = yield* Effect.scoped(Effect.flatMap(watch(kernel, {}), pull => take(pull, 1)))
      yield* createAll(kernel, titles(6))

      const events = yield* Effect.flatMap(watch(kernel, { since: lastCursor(first) }), pull => take(pull, 2))
      assert.deepStrictEqual(
        events.map(event => event._tag),
        ['Gone', 'Snapshot'],
      )
      const snapshot = events[1]
      assert.strictEqual(snapshot?._tag, 'Snapshot')
      if (snapshot?._tag !== 'Snapshot') return
      assert.deepStrictEqual(snapshot.threads.map(thread => thread.title).toSorted(), titles(6).toSorted())
      assert.isDefined(snapshot.cursor)
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )

  it.live('a cursor from another server life answers Gone, never a resume into this history', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: 16 })])
      yield* createThread(kernel)
      const events = yield* Effect.flatMap(watch(kernel, { since: 'deadbeef:0' }), pull => take(pull, 2))
      assert.deepStrictEqual(
        events.map(event => event._tag),
        ['Gone', 'Snapshot'],
      )
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )

  it.live('a watcher that falls past the kept history while it reads nothing gets Gone and a snapshot, never a gap', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: 4 })])
      const pull = yield* watch(kernel, {})
      yield* take(pull, 1)
      const names = titles(40)
      yield* createAll(kernel, names)
      const list = new Map<string, string>()
      let relists = 0
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- applies the events in order until the list is complete
      while (list.size < names.length) {
        for (const event of yield* pull) {
          if (event._tag === 'Gone') relists++
          if (event._tag === 'Snapshot') {
            list.clear()
            for (const thread of event.threads) list.set(thread.id, thread.title)
          }
          if (event._tag === 'Upserted') list.set(event.thread.id, event.thread.title)
        }
      }
      assert.deepStrictEqual([...list.values()].toSorted(), names.toSorted())
      assert.isAtLeast(relists, 1)
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )

  it.live('changes in another project send a bookmark, so a quiet watch resumes instead of relisting', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: 4 })])
      const pull = yield* watch(kernel, { project: 'quiet' })
      yield* take(pull, 1)
      yield* createAll(kernel, titles(3, 'busy'), 'busy')
      const marked = yield* take(pull, 1)
      assert.deepStrictEqual(
        marked.map(event => event._tag),
        ['Bookmark'],
      )
      // Past the snapshot's cursor by more than the four kept changes: only the bookmark still resumes.
      yield* createAll(kernel, titles(2, 'more'), 'busy')
      yield* createThread(kernel, { title: 'here', project: 'quiet' })
      const events = yield* Effect.flatMap(watch(kernel, { project: 'quiet', since: lastCursor(marked) }), resumed => take(resumed, 1))
      assert.deepStrictEqual(
        events.map(event => (event._tag === 'Upserted' ? event.thread.title : event._tag)),
        ['here'],
      )
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )

  it.live('a threads.list page names the cursor it was read at: the watch from it sends only later changes', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: 16 })])
      yield* createAll(kernel, titles(2))
      const page = yield* kernel.invoke(threadsList, {}).pipe(withInvocation(alice))
      assert.isDefined(page.since)
      yield* createThread(kernel, { title: 'after' })
      const pull = yield* watch(kernel, { since: page.since ?? '' })
      const seen: Array<string> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads the stream in order
      while (!seen.includes('after')) seen.push(...(yield* pull).map(event => (event._tag === 'Upserted' ? event.thread.title : event._tag)))
      // The page cursor is read before its rows: a change the bus had not delivered yet may come again, never a snapshot.
      assert.strictEqual(seen.at(-1), 'after')
      assert.isTrue(seen.every(title => ['t1', 't2', 'after'].includes(title)))
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )

  // Planted fault: compare the folder '' with the thread's own, and the watch of threads without a folder hears nothing.
  it.live('a watch of the threads without a folder gets a new one, and loses it once it has a folder', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: 16 })])
      const pull = yield* watch(kernel, { project: '' })
      yield* take(pull, 1)
      const made = yield* createThread(kernel, { title: 'loose' })
      yield* kernel.invoke(threadsSetProject, { thread: made.id, project: '/work/app' }).pipe(withInvocation(alice))
      const events = yield* take(pull, 2)
      assert.deepStrictEqual(
        events.map(event => (event._tag === 'Upserted' ? event.thread.title : event._tag === 'Removed' ? `-${event.thread}` : event._tag)),
        ['loose', `-${made.id}`],
      )
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )

  // Planted fault: publish a purge as any other change. The archived thread is then still a row of this watch.
  it.live('a purged thread leaves a watch that includes the archived ones', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: 16 })])
      const made = yield* createThread(kernel, { title: 'old' })
      yield* kernel.invoke(threadsArchive, { thread: made.id }).pipe(withInvocation(alice))
      const page = yield* kernel.invoke(threadsList, { includeArchived: true }).pipe(withInvocation(alice))
      const pull = yield* watch(kernel, { includeArchived: true, since: page.since ?? '' })
      yield* kernel.invoke(threadsDelete, { threads: [made.id], confirm: true }).pipe(withInvocation(alice))
      const seen: Array<ThreadsEvent> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads the stream in order
      while (!seen.some(event => event._tag === 'Removed')) seen.push(...(yield* pull))
      const last = seen.at(-1)
      assert.strictEqual(last?._tag === 'Removed' ? last.thread : last?._tag, made.id)
    }).pipe(Effect.scoped, withInvocation(alice), Effect.provide(database)),
  )
})
