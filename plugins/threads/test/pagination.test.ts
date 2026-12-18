import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { threadsArchive, threadsList, threadsRename } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { createThread, database } from './harness.ts'

const pageIds = (page: { readonly threads: ReadonlyArray<{ readonly id: string }> }): ReadonlyArray<string> => page.threads.map(thread => thread.id)

/** Walks every page through `next`, so a cursor that skips or repeats a thread fails the caller's assertion. */
const walk = (kernel: KernelShape, input: { readonly limit: number; readonly includeArchived?: boolean; readonly projects?: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const pages: Array<ReadonlyArray<string>> = []
    let cursor: string | null = null
    do {
      const page: { readonly threads: ReadonlyArray<{ readonly id: string }>; readonly next: string | null } = yield* kernel.invoke(
        threadsList,
        cursor === null ? input : { ...input, cursor },
      )
      pages.push(pageIds(page))
      cursor = page.next
    } while (cursor !== null)

    return pages
  })

describe('threads.list pagination', () => {
  it.effect('keyset pages follow updated time desc with an id tie-break, without gaps or duplicates', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      // Same clock time for every create: only the id tie-break can order them.
      yield* Effect.forEach(['a', 'b', 'c', 'd', 'e'], title => createThread(kernel, { title }))
      const all = (yield* kernel.invoke(threadsList, { limit: 200 })).threads
      assert.lengthOf(all, 5, 'limit 200 is accepted and covers every thread')
      assert.deepStrictEqual(
        all.map(thread => thread.id),
        all
          .map(thread => thread.id)
          .sort()
          .reverse(),
        'equal updatedAt falls back to id descending',
      )

      const pages = yield* walk(kernel, { limit: 2 })
      assert.deepStrictEqual(
        pages.map(page => page.length),
        [2, 2, 1],
      )
      assert.deepStrictEqual(
        pages.flat(),
        all.map(thread => thread.id),
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('the default page is 50; an exactly full last page has a null next cursor', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      yield* Effect.forEach(
        Array.from({ length: 51 }, (_, index) => `thread ${index}`),
        title => createThread(kernel, { title }),
      )
      const first = yield* kernel.invoke(threadsList, {})
      assert.lengthOf(first.threads, 50, 'the default limit is 50')
      assert.isNotNull(first.next)
      const last = yield* kernel.invoke(threadsList, { cursor: first.next })
      assert.lengthOf(last.threads, 1)
      assert.isNull(last.next)

      const exact = yield* kernel.invoke(threadsList, { limit: 3 })
      assert.lengthOf(exact.threads, 3)
      assert.isNotNull(exact.next, 'a full page is not the last page when 51 exist')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a rename moves its thread to the front of the next page walk', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const [first, second, third] = yield* Effect.forEach(['one', 'two', 'three'], title => createThread(kernel, { title }))
      yield* TestClock.adjust('10 millis')
      yield* kernel.invoke(threadsRename, { thread: first?.id ?? '', title: 'one, renamed' })
      const pages = yield* walk(kernel, { limit: 2 })
      const rest = [second?.id ?? '', third?.id ?? ''].sort().reverse()
      assert.deepStrictEqual(pages, [[first?.id ?? '', rest[0] ?? ''], [rest[1] ?? '']])
    }).pipe(Effect.provide(database)),
  )

  it.effect('archive filtering applies to every page, and includeArchived brings the row back', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const [hidden, kept, later] = yield* Effect.forEach(['hidden', 'kept', 'later'], title => createThread(kernel, { title }))
      yield* kernel.invoke(threadsArchive, { thread: hidden?.id ?? '' })
      const visible = (yield* walk(kernel, { limit: 1 })).flat()
      assert.deepStrictEqual([...visible].sort(), [kept?.id ?? '', later?.id ?? ''].sort())
      const everything = (yield* walk(kernel, { limit: 2, includeArchived: true })).flat()
      assert.deepStrictEqual([...everything].sort(), [hidden?.id ?? '', kept?.id ?? '', later?.id ?? ''].sort())
    }).pipe(Effect.provide(database)),
  )

  it.effect('invalid limits and cursors are typed errors that say how to recover', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      yield* createThread(kernel)
      for (const limit of [0, 201, 2.5]) {
        const invalid = yield* Effect.flip(kernel.invokeEncoded('threads.list', { limit }))
        assert.strictEqual(invalid._tag, 'InvalidInput', `limit ${limit}`)
      }
      const badCursor = yield* Effect.flip(kernel.invoke(threadsList, { cursor: 'not-a-cursor' }))
      if (badCursor._tag !== 'ThreadsInvalidCursor') assert.fail(`expected ThreadsInvalidCursor, got ${badCursor._tag}`)
      assert.include(badCursor.hint, 'next')
      for (const cursor of ['12:', ':abc', 'abc:def']) {
        assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsList, { cursor })))._tag, 'ThreadsInvalidCursor', `cursor ${cursor}`)
      }
      const page = yield* kernel.invoke(threadsList, {})
      assert.deepStrictEqual(
        Object.keys(page).sort(),
        ['empty', 'next', 'threads'],
        'the old fields plus the next cursor and the page’s drafts, nothing renamed',
      )
      assert.deepStrictEqual(Object.keys(page.threads[0] ?? {}).sort(), [
        'archivedAt',
        'createdAt',
        'createdBy',
        'forkedFrom',
        'id',
        'importedFrom',
        'project',
        'title',
        'updatedAt',
      ])
    }).pipe(Effect.provide(database)),
  )

  it.effect('projects reads only the threads of those projects, page after page (a view’s projects, VP12)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      yield* createThread(kernel, { title: 'app', project: '/home/me/app' })
      yield* createThread(kernel, { title: 'lib', project: '/home/me/lib' })
      yield* createThread(kernel, { title: 'other', project: '/home/me/other' })
      yield* createThread(kernel, { title: 'none' })
      const titles = (page: { readonly threads: ReadonlyArray<{ readonly title: string }> }) => page.threads.map(thread => thread.title).sort()

      assert.deepStrictEqual(titles(yield* kernel.invoke(threadsList, { projects: ['/home/me/app', '/home/me/lib'] })), ['app', 'lib'])
      assert.deepStrictEqual(titles(yield* kernel.invoke(threadsList, { projects: [] })), [], 'no project named reads none')
      const pages = yield* walk(kernel, { limit: 1, projects: ['/home/me/app', '/home/me/lib'] })
      assert.lengthOf(pages.flat(), 2, 'the cursor walks the same subset')
    }).pipe(Effect.provide(database)),
  )
})
