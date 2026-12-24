import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'

import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { defaultMaxCachedDocuments, defaultMaxDrafts, makeDraftsPlugin, makeFollower, makeStore } from '../src/index.ts'
import { clientFrom, createDraft, database, push, textIn } from './harness.ts'

/** The bounds `makeDraftsPlugin` uses when the caller only cares about the log bound. */
const boundsWith = (maxLogUpdates: number) => ({
  maxLogUpdates,
  maxDrafts: defaultMaxDrafts,
  maxCachedDocuments: defaultMaxCachedDocuments,
})

describe('the log position a follower resumes from', () => {
  it.effect('a cursor past the head still delivers the next edit once', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const kernel = yield* makeKernelWithBus([makeDraftsPlugin({ maxLogUpdates: 64 })])
      const created = yield* createDraft(kernel, { text: 'v0' })
      const editor = clientFrom(created.state)

      // The snapshot is the whole state, so the position it opens on is the only one worth resuming from.
      const follower = yield* makeFollower({ id: created.draft.id, store: makeStore({ sql, bounds: boundsWith(64) }) })
      assert.strictEqual(follower.opened._tag, 'Snapshot')
      assert.strictEqual(follower.opened._tag === 'Snapshot' ? textIn(follower.opened.state) : '', 'v0')

      editor.append('!')
      yield* push(kernel, created.draft.id, editor)

      // The snapshot was the whole state, so the edit after it is the only thing left to deliver.
      const caught = yield* follower.catchUp()
      assert.deepStrictEqual(
        caught.map(event => event._tag),
        ['Updated'],
      )
      const last = caught.at(-1)
      assert.strictEqual(last?._tag === 'Updated' ? last.characters : -1, 'v0!'.length, 'the edit made after the follower opened still arrives')
      editor.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('a cursor behind the snapshot re-emits no history', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const kernel = yield* makeKernelWithBus([makeDraftsPlugin({ maxLogUpdates: 64 })])
      const created = yield* createDraft(kernel, { text: 'v0' })
      const editor = clientFrom(created.state)

      const follower = yield* makeFollower({ id: created.draft.id, store: makeStore({ sql, bounds: boundsWith(64) }) })
      assert.strictEqual(follower.opened._tag, 'Snapshot')
      assert.strictEqual(follower.opened._tag === 'Snapshot' ? follower.opened.seq : -1, 0, 'the follower opened at the head')

      // Two edits land while the follower holds the state it opened on.
      editor.append(' one')
      yield* push(kernel, created.draft.id, editor)
      editor.append(' two')
      yield* push(kernel, created.draft.id, editor)

      const caught = yield* follower.catchUp()
      assert.deepStrictEqual(
        caught.map(event => event._tag),
        ['Updated', 'Updated'],
        'exactly the rows since the snapshot, nothing the snapshot already held',
      )
      const last = caught.at(-1)
      assert.strictEqual(last?._tag === 'Updated' ? last.characters : -1, 'v0 one two'.length)
      assert.deepStrictEqual(yield* follower.catchUp(), [], 'a second catch-up repeats nothing')
      editor.close()
    }).pipe(Effect.provide(database)),
  )
})
