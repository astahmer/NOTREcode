import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'

import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { draftsCursor, draftsGet } from '../src/contracts.ts'
import { draftsPlugin } from '../src/index.ts'
import { alice, bob, createDraft, database, sendCursor, takeUntil, watchDraft } from './harness.ts'

/** Log rows one draft holds, read from SQLite: a cursor must never write one. */
const logRows = (draft: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM draft_updates WHERE draft_id = ${draft}`

    return rows[0]?.count ?? 0
  })

/** The rows of every table: a write shows even in a table the database already had, as one that starts from a migrated copy does. */
const rowCounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`

  return yield* Effect.forEach(tables, ({ name }) =>
    Effect.map(sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM ${sql(name)}`, rows => ({ name, count: rows[0]?.count })),
  )
})

describe('live cursors on a shared draft', () => {
  it.effect("two participants see each other's cursor, and a session is never echoed to itself", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'write together' })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const aliceWatching = yield* watchDraft(kernel, { draftId: created.draft.id, session: 'alice-tab' }, alice)
          const bobWatching = yield* watchDraft(kernel, { draftId: created.draft.id, session: 'bob-tab' }, bob)
          assert.strictEqual(aliceWatching.first._tag, 'Snapshot')
          assert.strictEqual(bobWatching.first._tag, 'Snapshot')

          // Alice announces first, then Bob. Each receives the other's, and neither receives its own back.
          yield* sendCursor(kernel, { draftId: created.draft.id, session: 'alice-tab', anchor: 'YQ==', head: 'Yg==' }, alice)
          yield* sendCursor(kernel, { draftId: created.draft.id, session: 'bob-tab', anchor: 'Yw==', head: 'ZA==' }, bob)

          const seenByAlice = yield* takeUntil(aliceWatching.next, event => event._tag === 'Cursor')
          assert.strictEqual(seenByAlice._tag, 'Cursor')
          if (seenByAlice._tag !== 'Cursor') return
          assert.deepStrictEqual(seenByAlice.participant, { id: 'bob', kind: 'human' }, 'the participant comes from the caller, never the input')
          assert.strictEqual(seenByAlice.session, 'bob-tab')
          assert.strictEqual(seenByAlice.anchor, 'Yw==', 'the caret start travels as the client sent it')
          assert.strictEqual(seenByAlice.head, 'ZA==', 'the selection head travels with it')
          assert.strictEqual(seenByAlice.at, 1_000, 'the announcement time is the clock, so a viewer can expire it')

          // Bob's first cursor element is Alice's: his own announcement was filtered out for his session.
          const seenByBob = yield* takeUntil(bobWatching.next, event => event._tag === 'Cursor')
          assert.strictEqual(seenByBob._tag === 'Cursor' ? seenByBob.participant.id : 'wrong event', 'alice')
          assert.strictEqual(seenByBob._tag === 'Cursor' ? seenByBob.session : '', 'alice-tab')
          assert.strictEqual(seenByBob._tag === 'Cursor' ? seenByBob.anchor : '', 'YQ==')
        }),
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('keeps one draft and one session apart from the others', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const first = yield* createDraft(kernel, { text: 'first' })
      const second = yield* createDraft(kernel, { text: 'second' })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const watching = yield* watchDraft(kernel, { draftId: first.draft.id }, alice)
          assert.strictEqual(watching.first._tag, 'Snapshot')

          // A cursor for another draft, then one for the watched draft: only the second one is delivered.
          yield* sendCursor(kernel, { draftId: second.draft.id, session: 'bob-tab', anchor: 'b3RoZXI=', head: null }, bob)
          yield* sendCursor(kernel, { draftId: first.draft.id, session: 'bob-tab', anchor: 'dGhpcyBvbmU=', head: null }, bob)

          const seen = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
          assert.strictEqual(seen._tag === 'Cursor' ? seen.anchor : 'wrong event', 'dGhpcyBvbmU=', "another draft's cursor never reaches this stream")
        }),
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('holds the repeats inside the interval for the same draft and session, and delivers only the latest when it ends', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: '' })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const watching = yield* watchDraft(kernel, { draftId: created.draft.id, session: 'alice-tab' }, alice)
          assert.strictEqual(watching.first._tag, 'Snapshot')

          const announce = (anchor: string) => sendCursor(kernel, { draftId: created.draft.id, session: 'bob-tab', anchor, head: null }, bob)
          yield* announce('b25l')
          yield* announce('dHdv')
          yield* announce('dGhyZWU=')

          const first = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
          assert.strictEqual(first._tag === 'Cursor' ? first.anchor : 'wrong event', 'b25l', 'the first announcement is delivered')
          // The two repeats landed inside the 100 ms window: the latest leaves when it ends, the one before it never.
          yield* TestClock.adjust(100)
          const held = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
          assert.strictEqual(held._tag === 'Cursor' ? held.anchor : 'wrong event', 'dGhyZWU=', 'the caret’s latest place, not every move')
          assert.strictEqual(held._tag === 'Cursor' ? held.at : -1, 1_100, 'stamped when it leaves, so it is newer than the first')
          yield* TestClock.setTime(1_300)
          yield* announce('Zm91cg==')
          const next = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
          assert.strictEqual(next._tag === 'Cursor' ? next.anchor : 'wrong event', 'Zm91cg==', 'one held repeat, never a queue')
          assert.strictEqual(next._tag === 'Cursor' ? next.at : -1, 1_300)
        }),
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a caret that comes back right after a blur reaches the others, however close the server reads the two', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'hello ' })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const watching = yield* watchDraft(kernel, { draftId: created.draft.id, session: 'bea-tab' }, bob)
          assert.strictEqual(watching.first._tag, 'Snapshot')

          // The page paced these 120 ms apart; a loaded server read both in the same tick.
          const announce = (anchor: string | null) => sendCursor(kernel, { draftId: created.draft.id, session: 'owner-tab', anchor, head: anchor }, alice)
          yield* announce('Zm9jdXM=')
          yield* TestClock.setTime(1_200)
          yield* announce(null)
          yield* announce('dHlwZWQ=')
          const shown = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
          assert.strictEqual(shown._tag === 'Cursor' ? shown.anchor : 'wrong event', 'Zm9jdXM=')
          const blurred = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
          assert.strictEqual(blurred._tag === 'Cursor' ? blurred.anchor : 'wrong event', null, 'the blur')

          // Nothing else is sent: the caret stays still in the field, so the server's copy is the only one there is.
          yield* TestClock.adjust(100)
          const back = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
          assert.strictEqual(back._tag === 'Cursor' ? back.anchor : 'wrong event', 'dHlwZWQ=', 'the caret is drawn again, never left blurred')
        }),
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('persists nothing: no log row, no position, no row in any table', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(2_000)
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'unchanged' })
      const before = yield* kernel.invoke(draftsGet, { draftId: created.draft.id })
      const beforeRows = yield* rowCounts

      yield* sendCursor(kernel, { draftId: created.draft.id, session: 'alice-tab', anchor: 'YQ==', head: 'Yg==' }, alice)
      yield* sendCursor(kernel, { draftId: created.draft.id, session: 'bob-tab', anchor: 'Yw==', head: 'ZA==' }, bob)

      assert.strictEqual(yield* logRows(created.draft.id), 0, 'a caret announces itself, it does not append to the CRDT log')
      const after = yield* kernel.invoke(draftsGet, { draftId: created.draft.id })
      assert.strictEqual(after.seq, before.seq, 'the log position did not move')
      assert.strictEqual(after.draft.updatedAt, before.draft.updatedAt, 'the draft was not touched')
      assert.strictEqual(after.text, before.text)
      assert.deepStrictEqual(yield* rowCounts, beforeRows, 'no table was added and none gained a row')
    }).pipe(Effect.provide(database)),
  )

  it.effect("clears a departed participant's cursor for the others", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(3_000)
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: '' })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const watching = yield* watchDraft(kernel, { draftId: created.draft.id, session: 'alice-tab' }, alice)
          assert.strictEqual(watching.first._tag, 'Snapshot')

          yield* Effect.scoped(
            Effect.gen(function* () {
              const bobWatching = yield* watchDraft(kernel, { draftId: created.draft.id, session: 'bob-tab' }, bob)
              assert.strictEqual(bobWatching.first._tag, 'Snapshot')
              yield* sendCursor(kernel, { draftId: created.draft.id, session: 'bob-tab', anchor: 'YQ==', head: 'Yg==' }, bob)
              const seen = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
              assert.strictEqual(seen._tag === 'Cursor' ? seen.participant.id : '', 'bob')
            }),
          )

          // Bob's watch ended: Alice is told to drop his caret, with no stored row involved.
          const cleared = yield* takeUntil(watching.next, event => event._tag === 'Cursor')
          assert.strictEqual(cleared._tag, 'Cursor')
          if (cleared._tag !== 'Cursor') return
          assert.deepStrictEqual(cleared.participant, { id: 'bob', kind: 'human' })
          assert.strictEqual(cleared.session, 'bob-tab')
          assert.strictEqual(cleared.anchor, null, 'a departed caret has no anchor')
          assert.strictEqual(cleared.head, null)
        }),
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('refuses a caret position past its bound, and an announcement on a draft that does not exist', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: '' })

      const tooLong = yield* kernel
        .invokeEncoded(draftsCursor.id, { draftId: created.draft.id, session: 'alice-tab', anchor: 'x'.repeat(513), head: null })
        .pipe(Effect.flip)
      assert.strictEqual(tooLong._tag, 'InvalidInput', 'a 513-character anchor is refused by the contract')

      const missing = yield* sendCursor(
        kernel,
        { draftId: '00000000-0000-4000-8000-000000000000', session: 'alice-tab', anchor: null, head: null },
        alice,
      ).pipe(Effect.flip)
      assert.strictEqual(missing._tag, 'DraftNotFound', 'a cursor names a draft that must exist')
    }).pipe(Effect.provide(database)),
  )
})
