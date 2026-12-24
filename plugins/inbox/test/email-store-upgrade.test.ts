import { assert, describe, it } from '@effect/vitest'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { migrate } from '@notrecode/storage'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeEmailOutbox, migrations } from '../src/email/store.ts'

const database = temporaryDatabase('email-upgrade.db')

/**
 * An installation that already mailed under M46 opens M51's outbox on its next start. The M51 migration only adds
 * columns, so a mail still waiting from before must read back with no installation and no reason, go out as before, and
 * be markable `failed` like a new one; nothing here may need the old rows rewritten.
 */
describe('the email outbox after an upgrade from M46', () => {
  it.effect('keeps a waiting M46 row readable, settles it with a reason and prunes it like a sent one', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const m46 = migrations.filter(migration => migration.id.endsWith('-m46'))
      assert.deepStrictEqual(
        m46.map(migration => migration.id),
        ['001-email-outbox-m46', '002-email-outbox-thread-m46'],
      )
      yield* migrate({ plugin: 'email', migrations: m46 })
      // The row exactly as M46 wrote it: no installation, no reason column yet.
      yield* sql`INSERT INTO email_outbox (participant, event_key, kind, severity, subject_kind, subject_id, thread, label, title, state, created_at)
        VALUES ('alice', 'evt-1', 'fixture.access', 'blocking', 'web.access-request', 'req-1', NULL, 'K7Q2', 'A browser asks to sign in', 'queued', 5)`

      const applied = yield* migrate({ plugin: 'email', migrations })
      assert.deepStrictEqual(applied, ['003-email-outbox-m51', '004-email-outbox-sending-until'])

      const outbox = makeEmailOutbox({ sql })
      const queued = yield* outbox.inState('queued')
      assert.deepStrictEqual(
        queued.map(entry => [entry.eventKey, entry.installation, entry.reason, entry.settledAt]),
        [['evt-1', null, null, null]],
      )

      yield* outbox.settle({
        participant: 'alice',
        installation: null,
        eventKeys: ['evt-1'],
        from: ['queued'],
        state: 'failed',
        reason: '550 mailbox unavailable',
        at: 10,
      })
      const failed = yield* outbox.failedFor({ participant: 'alice', installation: null }, 20)
      assert.deepStrictEqual(
        failed.map(entry => [entry.eventKey, entry.reason, entry.settledAt]),
        [['evt-1', '550 mailbox unavailable', 10]],
      )

      // Kept as long as a sent row so a late re-publish still finds it, then gone.
      yield* outbox.prune(10 + 30 * 86_400_000 + 1)
      assert.deepStrictEqual(yield* outbox.failedFor({ participant: 'alice', installation: null }, 20), [])
    }).pipe(Effect.provide(database)),
  )
})
