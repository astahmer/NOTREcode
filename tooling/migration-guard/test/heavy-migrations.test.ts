import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { heavyMigrations } from '../scan.ts'

const reasonsIn = (text: string) => heavyMigrations({ file: 'fixture.ts', text }).map(found => `${found.id}: ${found.reason}`)

const fileMayHoldMigrations = /id:\s*'\d{3}-/u
const Allowed = Schema.fromJsonString(Schema.Array(Schema.String))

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

  // Reads every plugin's sources: a loaded landing host slows it.
  it.effect(
    'every migration in the tree is light, or grandfathered as already applied',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..', '..', '..')
        const walk = (directory: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem> =>
          Effect.gen(function* () {
            if (!(yield* fs.exists(directory))) return []
            const entries = yield* fs.readDirectory(directory)
            const nested = yield* Effect.forEach(
              entries,
              entry =>
                Effect.gen(function* () {
                  const full = path.join(directory, entry)
                  const stat = yield* fs.stat(full)
                  if (stat.type === 'Directory') return entry === 'node_modules' || entry === 'test' ? [] : yield* walk(full)

                  return entry.endsWith('.ts') ? [full] : []
                }),
              { concurrency: 16 },
            )

            return nested.flat()
          })
        const roots = (yield* Effect.forEach(['apps', 'packages', 'plugins'], group =>
          fs.readDirectory(path.join(root, group)).pipe(Effect.map(names => names.map(name => path.join(root, group, name, 'src')))),
        )).flat()
        const files = (yield* Effect.forEach(roots, walk)).flat()
        const found = (yield* Effect.forEach(
          files,
          file =>
            fs
              .readFileString(file)
              .pipe(Effect.map(text => (fileMayHoldMigrations.test(text) ? heavyMigrations({ file: path.relative(root, file), text }) : []))),
          { concurrency: 16 },
        )).flat()
        const allowed = new Set(
          yield* Schema.decodeUnknownEffect(Allowed)(yield* fs.readFileString(path.join(import.meta.dirname, '..', 'heavy-migrations.allow.json'))),
        )
        const keys = new Set(found.map(each => `${each.file}#${each.id}`))
        assert.deepStrictEqual(
          found.filter(each => !allowed.has(`${each.file}#${each.id}`)).map(each => `${each.file}#${each.id}: ${each.reason}`),
          [],
          'rewrite an existing table with rewriteInBatches (@notrecode/storage), add instead of dropping or renaming, or mark a table that stays small with migration-guard-allow: <why>',
        )
        assert.deepStrictEqual(
          [...allowed].filter(key => !keys.has(key)),
          [],
          'heavy-migrations.allow.json names a migration the tree no longer flags: remove it',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
