import { assert, describe, it } from '@effect/vitest'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { migrate } from '@notrecode/storage'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { migrations } from '../src/store.ts'

const database = temporaryDatabase('inbox-tabs-upgrade.db')

/**
 * A home that ran this branch's anchor and writer columns opens upstream's decisions-only tabs on its next start: its
 * stored mentions, replies and failures stop needing the reader, a ready notice with actions becomes a decision, and
 * the columns the two sides added both keep their values.
 */
describe('the inbox after an upgrade to the decisions-only tabs', () => {
  // Live clock: a batched migration pauses between batches.
  it.live('recomputes needs_you on stored rows and keeps their anchor and writer', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const tabs = '007-inbox-tabs-decisions'
      const before = migrations.filter(migration => migration.id !== tabs)
      assert.includeMembers(
        before.map(migration => migration.id),
        ['007-inbox-anchor', '008-inbox-from'],
      )
      yield* migrate({ plugin: 'inbox', migrations: before })

      const anchor = '{"message":"msg_1"}'
      const from = '{"kind":"human","id":"bob"}'
      const ready = (actions: string) => `{"severity":"ready","actions":${actions}}`
      const rows = [
        { id: 'approval', kind: 'needsApproval', needsYou: 1, producer: null, notice: null },
        { id: 'mention', kind: 'mentioned', needsYou: 1, producer: null, notice: null },
        { id: 'reply', kind: 'replied', needsYou: 1, producer: null, notice: null },
        { id: 'failure', kind: 'failed', needsYou: 1, producer: null, notice: null },
        { id: 'decide', kind: 'finished', needsYou: 0, producer: 'fixture', notice: ready('[{"id":"accept"}]') },
        { id: 'plain', kind: 'finished', needsYou: 0, producer: 'fixture', notice: ready('[]') },
      ]
      for (const row of rows)
        yield* sql`INSERT INTO inbox_items (id, participant, participant_id, kind, needs_you, title, body, status, dedupe_key, created_at, updated_at,
            notice, producer_scope, producer, notice_kind, source_key, anchor, from_participant)
          VALUES (${row.id}, '{"kind":"human","id":"alice"}', 'alice', ${row.kind}, ${row.needsYou}, 'title', 'body', 'unread', ${row.id}, 1, 1,
            ${row.notice}, ${row.producer}, ${row.producer}, ${row.producer}, ${row.id}, ${anchor}, ${from})`

      assert.deepStrictEqual(yield* migrate({ plugin: 'inbox', migrations }), [tabs])

      const after = yield* sql<{
        readonly id: string
        readonly kind: string
        readonly needs_you: number
        readonly anchor: string
        readonly from_participant: string
      }>`SELECT id, kind, needs_you, anchor, from_participant FROM inbox_items ORDER BY rowid`
      assert.deepStrictEqual(
        after.map(row => [row.id, row.kind, row.needs_you]),
        [
          ['approval', 'needsApproval', 1],
          ['mention', 'mentioned', 0],
          ['reply', 'replied', 0],
          ['failure', 'failed', 0],
          ['decide', 'needsApproval', 1],
          ['plain', 'finished', 0],
        ],
      )
      assert.isTrue(after.every(row => row.anchor === anchor && row.from_participant === from))
    }).pipe(Effect.provide(database)),
  )
})
