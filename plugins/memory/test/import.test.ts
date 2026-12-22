import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform, temporaryDatabaseFile } from '@notrecode/kernel-test/database'
import { agent } from '@notrecode/kernel-test/invocation'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { memoryHistory, memoryImport, memoryList, memorySearch } from '../src/contracts.ts'
import { memoryPlugin } from '../src/index.ts'
import { alice, database } from './harness.ts'

/** One row of DSH's `notes` table as the fixture writes it; the columns this import reads. */
interface FixtureRow {
  readonly id: number
  readonly project: string
  readonly scope: string
  readonly category: string
  readonly text: string
  readonly hash: string
  readonly createdAt: number
  readonly valid?: number
  readonly archivedAt?: number | null
  readonly forgottenAt?: number | null
  readonly supersededBy?: number | null
}

/** DSH's exact `notes` schema, as the live database declares it (schema read only; no row leaves it). */
const dshNotesSchema = (sql: SqlClient.SqlClient) =>
  sql`CREATE TABLE notes (
    id integer primary key,
    project text not null,
    scope text not null,
    category text not null,
    confidence text not null,
    text text not null,
    hash text not null,
    source_thread text,
    source_seq integer,
    origin text not null default 'agent',
    first_created_at integer not null default 0,
    created_at integer not null,
    valid integer not null default 1,
    supersedes integer,
    superseded_by integer,
    forgotten_at integer,
    reason text,
    uses integer not null default 0,
    last_used_at integer,
    archived_at integer
  )`

/** A DSH memory database in this test's temp dir, never the real `~/.dsh`. */
const makeFixture = (name: string, rows: ReadonlyArray<FixtureRow>) =>
  Effect.gen(function* () {
    const filename = yield* temporaryDatabaseFile(name)
    yield* Effect.orDie(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* dshNotesSchema(sql)
        for (const row of rows) {
          yield* sql`INSERT INTO notes (id, project, scope, category, confidence, text, hash, created_at, valid, archived_at, forgotten_at, superseded_by)
            VALUES (${row.id}, ${row.project}, ${row.scope}, ${row.category}, 'high', ${row.text}, ${row.hash}, ${row.createdAt}, ${row.valid ?? 1}, ${row.archivedAt ?? null}, ${row.forgottenAt ?? null}, ${row.supersededBy ?? null})`
        }
      }).pipe(Effect.provide(SqlitePlatform.open({ filename, readonly: false }))),
    )

    return filename
  })

const editFixture = (filename: string, id: number, text: string, hash: string) =>
  Effect.orDie(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE notes SET text = ${text}, hash = ${hash} WHERE id = ${id}`
    }).pipe(Effect.provide(SqlitePlatform.open({ filename, readonly: false }))),
  )

const projects = { '/src/app': 'notrecode' }
const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

const rows: ReadonlyArray<FixtureRow> = [
  {
    id: 1,
    project: '/src/app',
    scope: 'global',
    category: 'feedback',
    text: `Use the staging key ${secret} for deploys.`,
    hash: 'h1',
    createdAt: 1000,
  },
  { id: 2, project: '/src/app', scope: 'repo', category: 'project', text: 'Deploys go through the blue gateway.', hash: 'h2', createdAt: 2000 },
  {
    id: 3,
    project: '/src/app',
    scope: 'path:packages/api',
    category: 'reference',
    text: 'API docs live at api.example.com.',
    hash: 'h3',
    createdAt: 3000,
  },
  {
    id: 4,
    project: '/src/app',
    scope: 'agent:reviewer',
    category: 'feedback',
    text: 'Reviewer lesson: rank findings by impact.',
    hash: 'h4',
    createdAt: 4000,
  },
  { id: 5, project: '/src/other', scope: 'global', category: 'project', text: 'Other project note stays out.', hash: 'h5', createdAt: 5000 },
  {
    id: 6,
    project: '/src/app',
    scope: 'global',
    category: 'user',
    text: 'Archived note should not import.',
    hash: 'h6',
    createdAt: 6000,
    archivedAt: 6100,
  },
  {
    id: 7,
    project: '/src/app',
    scope: 'global',
    category: 'user',
    text: 'Forgotten note should not import.',
    hash: 'h7',
    createdAt: 7000,
    forgottenAt: 7100,
  },
  { id: 8, project: '/src/app', scope: 'global', category: 'user', text: 'Invalid note should not import.', hash: 'h8', createdAt: 8000, valid: 0 },
  {
    id: 9,
    project: '/src/app',
    scope: 'repo',
    category: 'project',
    text: 'Deploys go through Fly.',
    hash: 'h9',
    createdAt: 500,
    supersededBy: 2,
  },
]

const aliceInvocation = alice('notrecode')

describe('memory.import from DSH', () => {
  it.live('redacts a secret before storage, maps kinds, scopes and projects, and links superseded rows', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([memoryPlugin()])
        const filename = yield* makeFixture('dsh-memory.db', rows)
        const report = yield* kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(report, { imported: 5, skipped: 4, changedUpstream: [], redacted: 1 })

        const listed = yield* kernel.invoke(memoryList, { limit: 200 })
        assert.lengthOf(listed, 5)
        const byText = (part: string) => listed.find(note => note.text.includes(part))
        const secretNote = byText('staging key')
        assert.isDefined(secretNote)
        assert.notInclude(JSON.stringify(listed), secret, 'the raw token is never stored')
        assert.include(secretNote?.text ?? '', '[REDACTED:github-token]')
        assert.strictEqual(secretNote?.kind, 'feedback')
        assert.strictEqual(secretNote?.scope, 'personal')
        assert.strictEqual(secretNote?.project, 'notrecode')
        assert.strictEqual(secretNote?.redactions, 1)
        assert.strictEqual(secretNote?.createdAt, 1000)

        const repoNote = byText('blue gateway')
        assert.strictEqual(repoNote?.scope, 'project')
        assert.strictEqual(repoNote?.kind, 'project')
        assert.deepStrictEqual(repoNote?.tags, [], 'the DSH path scope is dropped: DSH notes have no tags')

        const pathNote = byText('API docs')
        assert.strictEqual(pathNote?.scope, 'project')
        assert.strictEqual(pathNote?.kind, 'reference')
        assert.deepStrictEqual(pathNote?.tags, [])

        const roleNote = byText('Reviewer lesson')
        assert.strictEqual(roleNote?.scope, 'role:reviewer')
        assert.strictEqual(roleNote?.kind, 'feedback')

        const replaced = byText('through Fly')
        assert.strictEqual(replaced?.supersededBy, repoNote?.id, 'DSH superseded_by imports as a replaces link')
        const current = yield* kernel.invoke(memorySearch, { query: 'deploys' })
        assert.notInclude(
          current.map(hit => hit.note.id),
          replaced?.id,
          'the superseded note leaves the default search',
        )
        const history = yield* kernel.invoke(memoryHistory, { id: repoNote?.id ?? '' })
        assert.deepStrictEqual(
          history.entries.map(entry => entry.action),
          ['import'],
        )
        assert.notInclude(JSON.stringify(history.entries), 'blue gateway', 'the history row holds no note text')
      }),
    ).pipe(Effect.provide(database)),
  )

  it.live('a rerun imports 0 and skips every row', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([memoryPlugin()])
        const filename = yield* makeFixture('dsh-rerun.db', rows)
        yield* kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(aliceInvocation))
        const again = yield* kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(again, { imported: 0, skipped: 9, changedUpstream: [], redacted: 0 })
        assert.lengthOf(yield* kernel.invoke(memoryList, { limit: 200 }), 5, 'a rerun adds nothing')
      }),
    ).pipe(Effect.provide(database)),
  )

  it.live('a row whose hash changed upstream is reported and never overwritten', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([memoryPlugin()])
        const filename = yield* makeFixture('dsh-changed.db', rows)
        yield* kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(aliceInvocation))
        const before = (yield* kernel.invoke(memoryList, { limit: 200 })).find(note => note.text.includes('blue gateway'))
        assert.isDefined(before)

        yield* editFixture(filename, 2, 'Deploys go through the green gateway.', 'h2b')
        const report = yield* kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(report, {
          imported: 0,
          skipped: 8,
          changedUpstream: [{ sourceId: '2', noteId: before?.id ?? '' }],
          redacted: 0,
        })
        const listed = yield* kernel.invoke(memoryList, { limit: 200 })
        assert.strictEqual(listed.find(note => note.id === before?.id)?.text, 'Deploys go through the blue gateway.', 'the stored note stays as it was')
        assert.notInclude(JSON.stringify(listed), 'green gateway')
        const history = yield* kernel.invoke(memoryHistory, { id: before?.id ?? '' })
        assert.deepStrictEqual(
          history.entries.map(entry => entry.action),
          ['import'],
          'changed upstream writes no history row',
        )
      }),
    ).pipe(Effect.provide(database)),
  )

  it.live('archived, forgotten, invalid and unmapped rows are not imported', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([memoryPlugin()])
        const filename = yield* makeFixture('dsh-filtered.db', [
          { id: 10, project: '/src/app', scope: 'global', category: 'user', text: 'Archived row.', hash: 'a', createdAt: 10, archivedAt: 11 },
          { id: 11, project: '/src/app', scope: 'global', category: 'user', text: 'Forgotten row.', hash: 'b', createdAt: 20, forgottenAt: 21 },
          { id: 12, project: '/src/other', scope: 'global', category: 'user', text: 'Unmapped row.', hash: 'c', createdAt: 30 },
          { id: 13, project: '/src/app', scope: 'global', category: 'user', text: 'Invalid row.', hash: 'd', createdAt: 40, valid: 0 },
          { id: 14, project: '/src/app', scope: 'global', category: 'user', text: 'Active row.', hash: 'e', createdAt: 50 },
        ])
        const report = yield* kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(report, { imported: 1, skipped: 4, changedUpstream: [], redacted: 0 })
        const listed = yield* kernel.invoke(memoryList, { limit: 200 })
        assert.deepStrictEqual(
          listed.map(note => note.text),
          ['Active row.'],
        )
      }),
    ).pipe(Effect.provide(database)),
  )

  it.live('two DSH stores that share a note id each import their own note (MH9)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([memoryPlugin()])
        const laptop = yield* makeFixture('dsh-laptop.db', [
          { id: 1, project: '/src/app', scope: 'global', category: 'user', text: 'Laptop note one.', hash: 'l1', createdAt: 1000 },
        ])
        const server = yield* makeFixture('dsh-server.db', [
          { id: 1, project: '/src/app', scope: 'global', category: 'user', text: 'Server note one.', hash: 's1', createdAt: 2000 },
        ])
        const first = yield* kernel.invoke(memoryImport, { source: 'dsh', path: laptop, projects }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(first, { imported: 1, skipped: 0, changedUpstream: [], redacted: 0 })
        const second = yield* kernel.invoke(memoryImport, { source: 'dsh', path: server, projects }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(
          second,
          { imported: 1, skipped: 0, changedUpstream: [], redacted: 0 },
          'another store’s id 1 is another note, not a change upstream',
        )
        assert.deepStrictEqual((yield* kernel.invoke(memoryList, { limit: 200 })).map(note => note.text).sort(), ['Laptop note one.', 'Server note one.'])
        const rerun = yield* kernel.invoke(memoryImport, { source: 'dsh', path: laptop, projects }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(rerun, { imported: 0, skipped: 1, changedUpstream: [], redacted: 0 }, 'each store keeps its own rerun key')
      }),
    ).pipe(Effect.provide(database)),
  )

  it.live('a dry run returns the same report and writes nothing', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([memoryPlugin()])
        const filename = yield* makeFixture('dsh-dry.db', rows)
        const preview = yield* kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects, dryRun: true }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(preview, { imported: 5, skipped: 4, changedUpstream: [], redacted: 1 })
        assert.deepStrictEqual(yield* kernel.invoke(memoryList, { limit: 200 }), [], 'a dry run stores no note')
        const real = yield* kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(aliceInvocation))
        assert.deepStrictEqual(real, preview)
      }),
    ).pipe(Effect.provide(database)),
  )

  it.live('an agent caller is refused and nothing is imported', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([memoryPlugin()])
        const filename = yield* makeFixture('dsh-agent.db', [
          { id: 1, project: '/src/app', scope: 'global', category: 'user', text: 'A note only a person may import.', hash: 'h1', createdAt: 1000 },
        ])
        const refused = yield* Effect.flip(
          kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(agent('agent:importer'))),
        )
        assert.strictEqual(refused._tag, 'MemoryApplyRefused', 'only a person imports notes')
        assert.deepStrictEqual(yield* kernel.invoke(memoryList, { limit: 200 }), [])
      }),
    ).pipe(Effect.provide(database)),
  )

  it.live('a database without the notes table fails with a recoverable error naming the table', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([memoryPlugin()])
        const filename = yield* temporaryDatabaseFile('not-dsh.db')
        yield* Effect.orDie(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`CREATE TABLE other (id integer primary key)`
          }).pipe(Effect.provide(SqlitePlatform.open({ filename, readonly: false }))),
        )
        const error = yield* Effect.flip(kernel.invoke(memoryImport, { source: 'dsh', path: filename, projects }).pipe(withInvocation(aliceInvocation)))
        assert.strictEqual(error._tag, 'MemoryImportFailure')
        assert.include(error.message, 'notes')
        assert.include(error.hint, 'DSH_HOME')
      }),
    ).pipe(Effect.provide(database)),
  )
})
