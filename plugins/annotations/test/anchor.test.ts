import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { lineHash, reanchor } from '../src/anchor.ts'
import { makeStore, migrations } from '../src/store.ts'

/**
 * A line comment is anchored by its revision, path, line, side and a hash of the line's text (code viewer slice 4):
 * after a rewrite it follows its line, and is Outdated when the line is gone, as GitHub marks one.
 */
describe('line comment anchors', () => {
  const file = ['import { Effect } from "effect"', '', 'const limit = 20', 'return limit'].join('\n')

  it('a line that still reads the same keeps its comment where it was', () => {
    assert.deepStrictEqual(reanchor({ line: 3, lineHash: lineHash('const limit = 20') }, file), { _tag: 'Anchored', line: 3 })
  })

  it('lines added above move the comment with its line, to the nearest copy', () => {
    const moved = ['// header', '// more', file, 'const limit = 20'].join('\n')
    assert.deepStrictEqual(reanchor({ line: 3, lineHash: lineHash('const limit = 20') }, moved), { _tag: 'Moved', line: 5, from: 3 })
  })

  it('a line that changed or went away outdates the comment at its old place', () => {
    const changed = file.replace('const limit = 20', 'const limit = turns')
    assert.deepStrictEqual(reanchor({ line: 3, lineHash: lineHash('const limit = 20') }, changed), { _tag: 'Outdated', line: 3 })
  })

  it('trailing whitespace never outdates a comment, and a comment kept before anchors stays put', () => {
    assert.strictEqual(lineHash('const limit = 20  '), lineHash('const limit = 20'))
    assert.notStrictEqual(lineHash('const limit = 20'), lineHash('const limit = 21'))
    assert.deepStrictEqual(reanchor({ line: 9, lineHash: '' }, file), { _tag: 'Anchored', line: 9 })
  })

  it.effect('the drafts kept before anchors are hashed in place by the migration, and a new one keeps its revision', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'annotations', migrations: migrations.slice(0, 3) })
      yield* sql`INSERT INTO annotation_drafts (id, thread, participant, text, comment, message_id, path, start_line, end_line, side, created_at)
        VALUES ('old-line', 't1', 'ana', 'const limit = 20', 'why 20?', '', 'src/a.ts', 3, 3, 'new', 1),
               ('old-quote', 't1', 'ana', 'a passage', 'hm', 'm1', '', 0, 0, 'new', 2)`
      yield* migrate({ plugin: 'annotations', migrations })
      const store = makeStore(sql)
      yield* store.insert({
        id: 'new-line',
        thread: 't1',
        participant: 'ana',
        text: 'return limit',
        comment: 'and here?',
        messageId: '',
        path: 'src/a.ts',
        startLine: 4,
        endLine: 4,
        side: 'new',
        revision: 'kzyx',
        createdAt: 3,
      })
      const drafts = yield* store.list({ thread: 't1', participant: 'ana' })
      assert.deepStrictEqual(
        drafts.map(draft => [draft.id, draft.revision, draft.lineHash]),
        [
          ['old-line', '', lineHash('const limit = 20')],
          ['old-quote', '', ''],
          ['new-line', 'kzyx', lineHash('return limit')],
        ],
      )
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )
})
