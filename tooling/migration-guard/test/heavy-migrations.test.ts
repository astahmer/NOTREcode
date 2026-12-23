import { assert, describe, it } from '@effect/vitest'
import { heavyMigrations } from '../scan.ts'

const reasonsIn = (text: string) => heavyMigrations({ file: 'fixture.ts', text }).map(found => `${found.id}: ${found.reason}`)

describe('a migration never rewrites an existing table in one statement', () => {
  it('flags a plain migration that rewrites or takes away from a table it did not create', () => {
    assert.deepStrictEqual(
      reasonsIn(`
        const migrations = [
          { id: '013-index', run: sql\`CREATE INDEX messages_model ON messages (thread_id, seq) WHERE parts LIKE '%\${kind}%'\` },
          { id: '014-backfill', run: statements('UPDATE runs SET state = 1 WHERE state IS NULL') },
          { id: '015-drop', run: sql\`ALTER TABLE threads DROP COLUMN folder\` },
          { id: '016-copy', run: sql\`CREATE TABLE copy (id TEXT); INSERT INTO copy (id) SELECT id FROM threads\` },
        ]`),
      [
        '013-index: builds an index over messages',
        '014-backfill: updates runs',
        '015-drop: drops or renames a part of threads',
        '016-copy: copies rows out of threads',
      ],
    )
  })

  it('accepts new tables and their indexes, added columns, batched rewrites and an allowed small table', () => {
    assert.deepStrictEqual(
      reasonsIn(`
        const migrations = [
          { id: '001-notes', run: sql\`CREATE TABLE IF NOT EXISTS notes (id TEXT); CREATE INDEX notes_by_id ON notes (id)\` },
          { id: '002-image', run: sql\`ALTER TABLE projects ADD COLUMN image TEXT\` },
          rewriteInBatches({ id: '003-backfill', table: 'messages', rewrite: rows => sql\`UPDATE messages SET kind = 1 WHERE rowid > \${rows.after}\` }),
          {
            // migration-guard-allow: one row per configured device
            id: '004-devices', run: sql\`CREATE INDEX devices_by_name ON devices (name)\`,
          },
        ]`),
      [],
    )
  })
})
