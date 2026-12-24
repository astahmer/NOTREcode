import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'

import { Effect } from 'effect'
import { Base64 } from 'effect/encoding'
import { Result } from 'effect'
import { SqlClient } from 'effect/sql'
import * as Y from 'yjs'
import { draftsList } from '../src/contracts.ts'
import { defaultMaxCachedDocuments, defaultMaxDrafts, draftsPlugin, makeDraftsPlugin, makeFollower, makeStore } from '../src/index.ts'
import { alice, bob, clientFrom, createDraft, database, databaseAt, getDraft, push, snapshotDraft, textIn, withDatabaseFile } from './harness.ts'

/** How many rows one draft's log holds, read from the store rather than from an operation. */
const logRows = (draft: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM draft_updates WHERE draft_id = ${draft}`

    return rows[0]?.count ?? 0
  })

const log = (draft: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return yield* sql<{ readonly seq: number; readonly update_bytes: string }>`
      SELECT seq, update_bytes FROM draft_updates WHERE draft_id = ${draft} ORDER BY seq ASC`
  })

const snapshotState = (draft: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql<{ readonly state: string }>`SELECT state FROM draft_snapshots WHERE draft_id = ${draft}`

    return rows[0]?.state
  })

const decode = (base64: string): Uint8Array => {
  const decoded = Base64.decode(base64)
  if (Result.isFailure(decoded)) throw new Error('expected base64 bytes')
  return decoded.success
}

/** The bounds `makeDraftsPlugin` uses when the caller only cares about the log bound. */
const boundsWith = (maxLogUpdates: number) => ({
  maxLogUpdates,
  maxDrafts: defaultMaxDrafts,
  maxCachedDocuments: defaultMaxCachedDocuments,
})

describe('the bounded update log', () => {
  it.effect('folds the log into a snapshot so it never grows past its bound, without losing an edit', () =>
    Effect.gen(function* () {
      const bound = 8
      const kernel = yield* makeKernelWithBus([makeDraftsPlugin({ maxLogUpdates: bound })])
      const created = yield* createDraft(kernel, { text: '' })
      const editor = clientFrom(created.state)

      // Fifty keystrokes, each its own CRDT update, as a fast typist sends them.
      for (let edit = 1; edit <= 50; edit += 1) {
        editor.append('x')
        yield* push(kernel, created.draft.id, editor)
      }

      const rows = yield* logRows(created.draft.id)
      assert.ok(rows <= bound, `the log keeps at most ${bound} rows after compaction, saw ${rows}`)
      assert.ok(rows > 0, 'the newest edits are still in the log, so a watcher can resume')

      const stored = yield* getDraft(kernel, created.draft.id)
      assert.strictEqual(stored.text, 'x'.repeat(50), 'every edit survived the fold')
      assert.strictEqual(stored.text, editor.text())
      assert.strictEqual(stored.seq, 50, 'the log position is monotone across compactions')
      assert.strictEqual(stored.draft.compactedThrough, 50 - rows, 'everything below the retained rows was folded')

      // The snapshot plus the retained rows are the whole document: a reader that only has the store rebuilds it.
      const state = yield* snapshotState(created.draft.id)
      assert.ok(state !== undefined, 'a compacted draft always has a snapshot')
      const rebuilt = new Y.Doc()
      Y.applyUpdate(rebuilt, decode(state))
      for (const row of yield* log(created.draft.id)) Y.applyUpdate(rebuilt, decode(row.update_bytes))
      assert.strictEqual(rebuilt.getText('text').toString(), stored.text, 'snapshot + log is the same text')
      rebuilt.destroy()
      editor.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('a fresh process reads a compacted draft from the store alone', () =>
    withDatabaseFile(filename =>
      Effect.gen(function* () {
        const written = yield* Effect.provide(
          Effect.gen(function* () {
            const kernel = yield* makeKernelWithBus([makeDraftsPlugin({ maxLogUpdates: 3 })])
            const created = yield* createDraft(kernel, { text: 'kept across a restart' })
            const editor = clientFrom(created.state)
            for (let edit = 1; edit <= 10; edit += 1) {
              editor.append('!')
              yield* push(kernel, created.draft.id, editor)
            }

            editor.close()
            return created.draft.id
          }),
          databaseAt(filename),
        )
        // A second process: a second connection, a new plugin instance with an empty document cache.
        const read = yield* Effect.provide(
          Effect.gen(function* () {
            const kernel = yield* makeKernelWithBus([draftsPlugin])
            const listed = yield* kernel.invoke(draftsList, {})
            assert.strictEqual(listed.drafts.length, 1)
            return yield* getDraft(kernel, listed.drafts[0]?.id ?? written)
          }),
          databaseAt(filename),
        )
        assert.strictEqual(read.text, 'kept across a restart!!!!!!!!!!')
        assert.strictEqual(read.seq, 10)
      }),
    ),
  )

  it.effect('drafts.snapshot folds the log now and returns a state the caller can keep', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'fold me' })
      const editor = clientFrom(created.state)
      editor.append(' now')
      yield* push(kernel, created.draft.id, editor)
      assert.strictEqual(yield* logRows(created.draft.id), 1)

      const compacted = yield* snapshotDraft(kernel, created.draft.id)
      assert.strictEqual(compacted.text, 'fold me now')
      assert.strictEqual(compacted.removedUpdates, 1)
      assert.strictEqual(compacted.compactedThrough, 1)
      assert.strictEqual(yield* logRows(created.draft.id), 0, 'the folded rows are gone')
      assert.strictEqual(compacted.draft.compactedThrough, 1)

      const reopened = clientFrom(compacted.state)
      assert.strictEqual(reopened.text(), 'fold me now', 'the returned state is a fresh base')
      reopened.close()
      editor.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('a watcher whose cursor fell into the folded range gets a fresh snapshot instead of a gap', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const kernel = yield* makeKernelWithBus([makeDraftsPlugin({ maxLogUpdates: 8 })])
      const created = yield* createDraft(kernel, { text: 'v0' })
      const editor = clientFrom(created.state)

      // Opened before the edits, so it holds the oldest possible cursor. The stream wraps this same follower; driving it
      // directly keeps the folded-range branch deterministic instead of racing the bus.
      const follower = yield* makeFollower({ id: created.draft.id, store: makeStore({ sql, bounds: boundsWith(8) }) })
      assert.strictEqual(follower.opened._tag, 'Snapshot')

      for (let edit = 1; edit <= 12; edit += 1) {
        editor.append('!')
        yield* push(kernel, created.draft.id, editor)
      }
      const head = yield* makeStore({ sql, bounds: boundsWith(8) }).head(created.draft.id)
      assert.ok(head !== undefined && head.compactedThrough > 0, 'the automatic compaction folded rows the cursor still needs')

      const caught = yield* follower.catchUp()
      const snapshot = caught.find(event => event._tag === 'Snapshot')
      assert.ok(snapshot !== undefined, 'a lagging watcher gets a fresh snapshot, never silence')
      assert.strictEqual(snapshot._tag === 'Snapshot' ? textIn(snapshot.state) : '', `v0${'!'.repeat(12)}`)
      assert.strictEqual(snapshot._tag === 'Snapshot' ? snapshot.seq : -1, 12)
      assert.deepStrictEqual(yield* follower.catchUp(), [], 'once caught up, the follower has nothing to add')
      editor.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('two editors sharing one draft and one bounded log converge on the merged text', () =>
    Effect.gen(function* () {
      const bound = 4
      const kernel = yield* makeKernelWithBus([makeDraftsPlugin({ maxLogUpdates: bound })])
      const created = yield* createDraft(kernel, { text: '' })
      const first = clientFrom(created.state)
      const second = clientFrom(yield* Effect.map(getDraft(kernel, created.draft.id), draft => draft.state))
      for (let edit = 1; edit <= 9; edit += 1) {
        const writer = edit % 2 === 0 ? second : first
        writer.append(`${edit % 10}`)
        yield* push(kernel, created.draft.id, writer, edit % 2 === 0 ? bob : alice)
      }
      assert.ok((yield* logRows(created.draft.id)) <= bound, 'the log stayed bounded with two writers')

      const stored = yield* getDraft(kernel, created.draft.id)
      assert.strictEqual(stored.text.length, 9, 'no edit was lost to a fold')
      first.apply(stored.state)
      second.apply(stored.state)
      assert.strictEqual(first.text(), stored.text)
      assert.strictEqual(second.text(), stored.text, 'both editors read the same merged text')
      assert.strictEqual([...stored.text].sort().join(''), '123456789', 'every edit is in the merged text, whatever order the CRDT gives concurrent inserts')
      first.close()
      second.close()
    }).pipe(Effect.provide(database)),
  )
})
