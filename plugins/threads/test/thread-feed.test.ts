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
