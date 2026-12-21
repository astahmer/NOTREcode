import { assert, describe, it } from '@effect/vitest'
import { type ThreadPage, ThreadPages, type ThreadRow } from '../src/page-merge.ts'

let seq = 0
const row = (options: { readonly id: string; readonly updatedAt: number; readonly archivedAt?: number | null }): ThreadRow => ({
  id: options.id,
  updatedAt: options.updatedAt,
  archivedAt: options.archivedAt ?? null,
})

const local = (threads: ReadonlyArray<ThreadRow>): ThreadPage<ThreadRow> => ({ threads, next: null, empty: [] })

/** The local store as `@notrecode/threads` pages it: same keyset, ties broken by id descending. */
const localStore = (threads: ReadonlyArray<ThreadRow>) => {
  const sorted = [...threads].sort((left, right) => right.updatedAt - left.updatedAt || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0))
  const page = (cursor: string | undefined, limit: number): ThreadPage<ThreadRow> => {
    const parsed = ThreadPages.parseCursor(cursor)
    const remaining = sorted.filter(
      thread => parsed === undefined || thread.updatedAt < parsed.updatedAt || (thread.updatedAt === parsed.updatedAt && thread.id < parsed.id),
    )
    const rows = remaining.slice(0, limit)
    const last = rows.at(-1)
    return { threads: rows, next: remaining.length > limit && last !== undefined ? `${last.updatedAt}:${last.id}` : null, empty: [] }
  }
  return page
}

describe('mergeThreadPages', () => {
  it('names a next page when a remote source cut its own page, though the merge fits in one', () => {
    const remote = [row({ id: 'server:box/b', updatedAt: 20 }), row({ id: 'server:box/a', updatedAt: 10 })]
    const full = ThreadPages.merge({ local: local([]), remote, limit: 2, cursor: undefined, includeArchived: false, remoteMore: true })
    assert.strictEqual(full.next, '10:server:box/a')
    const done = ThreadPages.merge({ local: local([]), remote, limit: 2, cursor: undefined, includeArchived: false })
    assert.isNull(done.next)
  })

  it('interleaves three local and two remote threads into the pages a single keyset cursor produces', () => {
    seq += 1
    const remoteId = `notre://did:key:z6Mkremote${seq}/thread/shared`
    const l1 = row({ id: 'l1', updatedAt: 10 })
    const l2 = row({ id: 'l2', updatedAt: 20 })
    const l3 = row({ id: 'l3', updatedAt: 30 })
    const r1 = row({ id: remoteId, updatedAt: 15 })
    const r2 = row({ id: `notre://did:key:z6Mkremote${seq}/thread/other`, updatedAt: 25 })
    const page = localStore([l1, l2, l3])
    const remote = [r1, r2]

    const first = ThreadPages.merge({ local: page(undefined, 2), remote, limit: 2, cursor: undefined, includeArchived: false })
    assert.deepStrictEqual(
      first.threads.map(thread => thread.id),
      [l3.id, r2.id],
    )
    assert.isNotNull(first.next)

    const second = ThreadPages.merge({
      local: page(first.next ?? undefined, 2),
      remote,
      limit: 2,
      cursor: first.next ?? undefined,
      includeArchived: false,
    })
    assert.deepStrictEqual(
      second.threads.map(thread => thread.id),
      [l2.id, r1.id],
    )
    assert.isNotNull(second.next)

    const third = ThreadPages.merge({
      local: page(second.next ?? undefined, 2),
      remote,
      limit: 2,
      cursor: second.next ?? undefined,
      includeArchived: false,
    })
    assert.deepStrictEqual(
      third.threads.map(thread => thread.id),
      [l1.id],
    )
    assert.isNull(third.next, 'the last page says there is none')
  })

  it('parses a cursor whose id is an owner-keyed notre:// resource, splitting at the first colon only', () => {
    const resource = 'notre://did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH/thread/design-1'
    assert.deepStrictEqual(ThreadPages.parseCursor(`42:${resource}`), { updatedAt: 42, id: resource })
    assert.isUndefined(ThreadPages.parseCursor(undefined))
    assert.isUndefined(ThreadPages.parseCursor('not-a-cursor'))
    assert.isUndefined(ThreadPages.parseCursor(':missing-time'))

    const before = row({ id: resource, updatedAt: 41 })
    const after = row({ id: 'local-1', updatedAt: 40 })
    const page = ThreadPages.merge({
      local: local([after]),
      remote: [before],
      limit: 50,
      cursor: `42:${resource}`,
      includeArchived: false,
    })
    assert.deepStrictEqual(
      page.threads.map(thread => thread.id),
      [resource, after.id].sort((left, right) => (left < right ? 1 : -1)),
      'a row older than the cursor stays, a row at the cursor is already seen',
    )
    assert.isFalse(
      page.threads.some(thread => thread.updatedAt === 42 && thread.id > resource),
      'nothing newer than the cursor',
    )
  })

  it('hides an archived remote thread unless the caller asks for archived ones', () => {
    const live = row({ id: 'notre://did:key:z6Mk/thread/live', updatedAt: 5 })
    const archived = row({ id: 'notre://did:key:z6Mk/thread/archived', updatedAt: 6, archivedAt: 7 })
    const hidden = ThreadPages.merge({ local: local([]), remote: [archived, live], limit: 50, cursor: undefined, includeArchived: false })
    assert.deepStrictEqual(
      hidden.threads.map(thread => thread.id),
      [live.id],
    )
    const shown = ThreadPages.merge({ local: local([]), remote: [archived, live], limit: 50, cursor: undefined, includeArchived: true })
    assert.deepStrictEqual(
      shown.threads.map(thread => thread.id),
      [archived.id, live.id],
    )
  })

  it('keeps the local page alone when no remote thread is held', () => {
    const l1 = row({ id: 'l1', updatedAt: 10 })
    const page = ThreadPages.merge({ local: { threads: [l1], next: '10:l1', empty: [] }, remote: [], limit: 2, cursor: undefined, includeArchived: false })
    assert.deepStrictEqual(
      page.threads.map(thread => thread.id),
      [l1.id],
    )
    assert.strictEqual(page.next, '10:l1')
  })
})
