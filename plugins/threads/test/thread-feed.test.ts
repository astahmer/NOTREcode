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
