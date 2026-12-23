import { assert, describe, it } from '@effect/vitest'
import type { Thread } from '../src/contracts.ts'
import { ThreadFeed, type ThreadFeedState } from '../src/ui/thread-feed.ts'

const thread = (id: string): Thread => ({
  id,
  title: id,
  project: null,
  createdBy: { id: 'alice', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const removed = (feed: ThreadFeedState, cursor?: string) => ThreadFeed.accept(feed, { thread: 'a', cursor, removed: true }) ?? feed

const pageIds = (feed: ThreadFeedState, page: { readonly since?: string; readonly asked?: number }) =>
  ThreadFeed.page(feed, { threads: [thread('a'), thread('b')], ...page }, []).threads.map(each => each.id)

describe('the thread feed, for a change told after the page that holds it', () => {
  const read = ThreadFeed.relisted(ThreadFeed.empty, 'g:6')

  // Planted fault: answer for every change `accept` refuses, and a repeated or older one takes a row away again.
  it('takes it once, and none that is newer, repeated or of another generation', () => {
    const archive = { thread: 'a', cursor: 'g:5', removed: true }
    assert.isUndefined(ThreadFeed.accept(read, archive), 'the page already holds it')
    const told = ThreadFeed.overtaken(read, archive)
    assert.isDefined(told)
    assert.isTrue(ThreadFeed.hasLeft(told ?? read, 'a'))
    assert.isUndefined(ThreadFeed.overtaken(told ?? read, archive), 'repeated')
    assert.isUndefined(ThreadFeed.overtaken(told ?? read, { ...archive, cursor: 'g:4' }), 'older than the one applied')
    assert.isUndefined(ThreadFeed.overtaken(read, { ...archive, cursor: 'g:7' }), 'newer than the page')
    assert.isUndefined(ThreadFeed.overtaken(read, { ...archive, cursor: 'h:5' }), 'another generation')
    assert.isUndefined(ThreadFeed.overtaken(read, { thread: 'a', removed: true }), 'no cursor: `accept` takes it')
  })

  // Planted fault: ignore a restore the page already holds, and a read asked for before it hides the thread.
  it('lets a thread restored before the page come back', () => {
    const told = ThreadFeed.overtaken(read, { thread: 'a', cursor: 'g:4', removed: true }) ?? read
    const back = ThreadFeed.overtaken(told, { thread: 'a', cursor: 'g:5', removed: false }) ?? told
    assert.isFalse(ThreadFeed.hasLeft(back, 'a'))
  })
})

describe('the thread feed, for a page asked for before a removal', () => {
  // Planted fault: hold an archive against every page asked for before it, and a list that shows archived threads loses
  // the row until its next read.
  it('orders an archive by the cursor of the page, when it has one', () => {
    const archived = removed(ThreadFeed.empty, 'g:5')
    assert.deepStrictEqual(pageIds(archived, { since: 'g:6' }), ['a', 'b'], 'read after the archive')
    assert.deepStrictEqual(pageIds(archived, { since: 'g:4' }), ['b'], 'read before the archive')
    assert.deepStrictEqual(pageIds(archived, {}), ['b'], 'nothing says when it was read')
    assert.deepStrictEqual(pageIds(archived, { asked: 1 }), ['a', 'b'], 'asked for after the archive')
  })

  // Planted fault: let the cursor decide here too. Taking access away changes no thread, so no revision dates it.
  it('leaves a thread taken away out, whatever the cursor, also when it is archived later', () => {
    const taken = removed(ThreadFeed.empty)
    assert.deepStrictEqual(pageIds(taken, { since: 'g:6' }), ['b'])
    assert.deepStrictEqual(pageIds(taken, { since: 'g:6', asked: 1 }), ['a', 'b'], 'asked for after the removal')
    assert.deepStrictEqual(pageIds(removed(taken, 'g:5'), { since: 'g:6', asked: 1 }), ['b'], 'archived after it was taken away')
  })

  // Planted fault: keep the removal after the server sent the thread again, and a late page hides a restored thread.
  it('lets a thread the server sent again come back', () => {
    const archived = removed(ThreadFeed.empty, 'g:5')
    const back = ThreadFeed.accept(archived, { thread: 'a', cursor: 'g:7', removed: false }) ?? archived
    assert.deepStrictEqual(pageIds(back, {}), ['a', 'b'])
  })
})

describe('the thread feed, for an archive or a purge confirmed on this page', () => {
  const archivedRow = { ...thread('a'), archivedAt: 9 }
  const shows = (feed: ThreadFeedState, row: Thread, page: { readonly since?: string; readonly asked?: number }) =>
    ThreadFeed.page(feed, { threads: [row], ...page }, []).threads.length === 1

  // Planted faults: let the cursor decide before the archive's own event dates it, and a page read before the archive
  // draws the row again; hold back a row read as archived, and a list that shows archived threads loses it.
  it('holds an archive against a page asked for before it, unless the page read it as archived', () => {
    const here = ThreadFeed.archivedHere(ThreadFeed.empty, ['a'])
    assert.isFalse(shows(here, thread('a'), { since: 'g:4' }), 'read before the archive')
    assert.isTrue(shows(here, archivedRow, { since: 'g:6' }), 'read after it')
    assert.isTrue(shows(here, thread('a'), { since: 'g:7', asked: 1 }), 'asked for after it: restored since')
    assert.isFalse(shows(here, thread('a'), {}), 'nothing says when it was read')
  })

  // Planted fault: keep the page's own record once the server dated the archive, and its revision no longer orders pages.
  it('gives way to the server’s own archive, and never replaces a removal already told', () => {
    const told = removed(ThreadFeed.archivedHere(ThreadFeed.empty, ['a']), 'g:5')
    assert.isTrue(shows(told, thread('a'), { since: 'g:6' }))
    assert.isFalse(shows(told, thread('a'), { since: 'g:4' }))
    assert.strictEqual(ThreadFeed.archivedHere(told, ['a']), told)
  })

  // Planted fault: record a purge as an archive, and a page read before it draws the purged row, which was archived.
  it('holds a purge against every page asked for before it', () => {
    const purged = ThreadFeed.purgedHere(removed(ThreadFeed.empty, 'g:5'), 'a')
    assert.isFalse(shows(purged, archivedRow, { since: 'g:6', asked: 1 }))
  })
})
