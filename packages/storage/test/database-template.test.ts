import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Migration, migrate, openStorage } from '@notrecode/storage'
import { sqliteDriver } from '@notrecode/storage/platform-sqlite'
import { Effect, Exit, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { bootFromTemplate, openFromTemplate } from '../src/database-template.ts'
import type { FreshDatabaseRequest } from '../src/fresh-database.ts'

/** A plugin that counts how often each of its migrations really ran, and writes one row of its own per boot. */
const notes = () => {
  const ran: Array<string> = []
  const step = (id: string, run: Migration['run']): Migration => ({
    id,
    run: Effect.andThen(
      Effect.sync(() => ran.push(id)),
      run,
    ),
  })
  const migrations = [
    step(
      '001-notes',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`
      }),
    ),
    step(
      '002-welcome',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO notes (body) VALUES (${'welcome'})`
      }),
    ),
  ]

  return { ran, migrations }
}

const home = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-template-test-' }), 'notrecode.sqlite')
})

/** One boot: open, migrate, write the row a boot writes, and answer every row the home holds. */
const boot = (input: {
  readonly plugin: string
  readonly migrations: ReadonlyArray<Migration>
  readonly filename: string
  readonly body: string
  /** Plugins that boot beside it and that the copy leaves out. */
  readonly beside?: ReadonlyArray<{ readonly plugin: string; readonly migrations: ReadonlyArray<Migration> }>
}) =>
  Effect.gen(function* () {
    const request: FreshDatabaseRequest = {
      filename: input.filename,
      plugins: [input.plugin, ...(input.beside ?? []).map(each => each.plugin)],
      distributed: [],
      open: filename => sqliteDriver.open({ filename }),
    }

    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: input.plugin, migrations: input.migrations })
      yield* Effect.forEach(input.beside ?? [], migrate, { discard: true })
      yield* sql`INSERT INTO notes (body) VALUES (${input.body})`

      return (yield* sql<{ readonly body: string }>`SELECT body FROM notes ORDER BY id`).map(row => row.body)
    }).pipe(
      Effect.provide(
        openFromTemplate(
          request,
          (input.beside ?? []).map(each => each.plugin),
        ),
      ),
    )
  })

const live = <A, E>(name: string, test: Effect.Effect<A, E, Effect.Services<typeof home>>) =>
  it.effect(name, () => Effect.scoped(test).pipe(Effect.provide(NodeServices.layer)))

describe('a home that starts from a migrated copy', () => {
  live(
    'the third home runs no migration, and no home sees a row another boot wrote',
    Effect.gen(function* () {
      const { ran, migrations } = notes()
      const plugin = 'template-copies'
      assert.deepStrictEqual(yield* boot({ plugin, migrations, filename: yield* home, body: 'first' }), ['welcome', 'first'])
      assert.deepStrictEqual(ran, ['001-notes', '002-welcome'], 'the first home migrates as an installation does')
      assert.deepStrictEqual(yield* boot({ plugin, migrations, filename: yield* home, body: 'second' }), ['welcome', 'second'])
      assert.lengthOf(ran, 4, 'the copy is made once, from the same migrations')
      assert.deepStrictEqual(yield* boot({ plugin, migrations, filename: yield* home, body: 'third' }), ['welcome', 'third'])
      assert.lengthOf(ran, 4)
    }),
  )

  live(
    'a home that already has a database keeps it',
    Effect.gen(function* () {
      const { migrations } = notes()
      const plugin = 'template-reopen'
      const filename = yield* home
      yield* boot({ plugin, migrations, filename, body: 'first' })
      yield* boot({ plugin, migrations, filename: yield* home, body: 'other' })
      assert.deepStrictEqual(yield* boot({ plugin, migrations, filename, body: 'again' }), ['welcome', 'first', 'again'])
    }),
  )

  live(
    'a migration added after the copy was made still runs on a home that starts from it',
    Effect.gen(function* () {
      const { ran, migrations } = notes()
      const plugin = 'template-newer'
      yield* boot({ plugin, migrations, filename: yield* home, body: 'first' })
      yield* boot({ plugin, migrations, filename: yield* home, body: 'second' })
      const added: Migration = {
        id: '003-late',
        run: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql`INSERT INTO notes (body) VALUES (${'late'})`
        }),
      }
      const rows = yield* boot({ plugin, migrations: [...migrations, added], filename: yield* home, body: 'third' })
      assert.deepStrictEqual(rows, ['welcome', 'late', 'third'])
      assert.lengthOf(ran, 4)
    }),
  )

  live(
    'homes with different plugins of the test share the copy, and each applies its own migrations on top',
    Effect.gen(function* () {
      const { ran, migrations } = notes()
      const plugin = 'template-beside'
      const probe = (body: string) => {
        const applied: Array<string> = []
        const step: Migration = {
          id: '001-probe',
          run: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            applied.push(body)
            yield* sql`CREATE TABLE probe (id INTEGER PRIMARY KEY)`
            yield* sql`INSERT INTO notes (body) VALUES (${body})`
          }),
        }

        return { applied, beside: [{ plugin: 'probe', migrations: [step] }] }
      }
      const [one, other] = [probe('one'), probe('other')]
      assert.deepStrictEqual(yield* boot({ plugin, migrations, filename: yield* home, body: 'first', beside: one.beside }), ['welcome', 'one', 'first'])
      assert.deepStrictEqual(yield* boot({ plugin, migrations, filename: yield* home, body: 'second', beside: other.beside }), ['welcome', 'other', 'second'])
      assert.lengthOf(ran, 4, 'the copy is made once, for both')
      assert.deepStrictEqual(yield* boot({ plugin, migrations, filename: yield* home, body: 'third', beside: one.beside }), ['welcome', 'one', 'third'])
      assert.deepStrictEqual(
        yield* boot({ plugin, migrations, filename: yield* home, body: 'fourth' }),
        ['welcome', 'fourth'],
        'nothing of a probe is in the copy',
      )
      assert.lengthOf(ran, 4)
      assert.deepStrictEqual([one.applied, other.applied], [['one', 'one'], ['other']])
    }),
  )

  live(
    'a home refuses a copy made by other migrations: a changed step, a reordered list, a dropped step',
    Effect.gen(function* () {
      const { migrations } = notes()
      const plugin = 'template-changed'
      yield* boot({ plugin, migrations, filename: yield* home, body: 'first' })
      yield* boot({ plugin, migrations, filename: yield* home, body: 'second' })
      const changed = [migrations.map(step => ({ ...step, run: Effect.andThen(step.run, Effect.void) })), migrations.toReversed(), migrations.slice(0, 1)]
      for (const each of changed) {
        const exit = yield* Effect.exit(boot({ plugin, migrations: each, filename: yield* home, body: 'third' }))
        assert.isTrue(Exit.isFailure(exit))
        assert.include(String(exit), 'made by other migrations of template-changed')
      }
    }),
  )

  live(
    'a plugin that migrates in separate lists is not refused for the list the recorded boots never used',
    Effect.gen(function* () {
      const { migrations } = notes()
      const plugin = 'template-separate-lists'
      const later: ReadonlyArray<Migration> = [
        { id: '003-later', run: Effect.flatMap(SqlClient.SqlClient, sql => sql`CREATE TABLE later (id INTEGER PRIMARY KEY)`) },
      ]
      yield* boot({ plugin, migrations, filename: yield* home, body: 'first' })
      yield* boot({ plugin, migrations, filename: yield* home, body: 'second' })
      const request: FreshDatabaseRequest = { filename: yield* home, plugins: [plugin], distributed: [], open: filename => sqliteDriver.open({ filename }) }
      const found = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* migrate({ plugin, migrations: later })

        return yield* sql`SELECT name FROM sqlite_master WHERE name IN ('notes', 'later') ORDER BY name`
      }).pipe(Effect.provide(openFromTemplate(request)))
      assert.deepStrictEqual(found, [{ name: 'later' }, { name: 'notes' }])
    }),
  )

  live(
    'a migration that reads what a boot wrote leaves every home to migrate itself',
    Effect.gen(function* () {
      const plugin = 'template-boot-row'
      const settle: Migration = {
        id: '001-copy',
        run: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`
          yield* sql`INSERT INTO notes (body) SELECT body FROM written`
        }),
      }
      const once = Effect.gen(function* () {
        const filename = yield* home
        const open = (file: string) => sqliteDriver.open({ filename: file })

        return yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* migrate({ plugin: 'template-writer', migrations: writer })
          yield* sql`INSERT INTO written (body) VALUES (${'by the boot'})`
          yield* migrate({ plugin, migrations: [settle] })

          return (yield* sql<{ readonly body: string }>`SELECT body FROM notes`).map(row => row.body)
        }).pipe(Effect.provide(openFromTemplate({ filename, plugins: ['template-writer', plugin], distributed: [], open })))
      })
      const writer: ReadonlyArray<Migration> = [
        {
          id: '001-written',
          run: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`CREATE TABLE written (body TEXT NOT NULL)`
          }),
        },
      ]
      assert.deepStrictEqual([yield* once, yield* once, yield* once], [['by the boot'], ['by the boot'], ['by the boot']])
    }),
  )

  live(
    'migrations that cannot be replayed leave every home to migrate itself',
    Effect.gen(function* () {
      const plugin = 'template-once'
      const run = (allowed: { left: number }, filename: string) =>
        boot({
          plugin,
          filename,
          body: 'row',
          migrations: [
            {
              id: '001-notes',
              // Fails when it is replayed: the replay is the second run, and only it runs outside a home's own boot.
              run: Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient
                allowed.left -= 1
                yield* allowed.left < 0 ? sql`SELECT * FROM absent` : sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`
              }),
            },
          ],
        })
      const first = { left: 1 }
      assert.deepStrictEqual(yield* run(first, yield* home), ['row'])
      const second = { left: 1 }
      assert.deepStrictEqual(yield* run(second, yield* home), ['row'])
      assert.strictEqual(first.left, -1, 'the replay ran the first boot’s migration and failed')
      assert.strictEqual(second.left, 0, 'the second home applied its own')
    }),
  )
})

/** One kernel boot on a database the test opened itself: fill it, migrate, write the row a boot writes, answer every row. */
const fill = Effect.fn('fill')(function* (input: {
  readonly plugin: string
  readonly migrations: ReadonlyArray<Migration>
  readonly body: string
  readonly filename?: string
  /** What is migrated on the same client once the boot is over: another kernel, or a plugin at its first use. */
  readonly after?: { readonly plugin: string; readonly migrations: ReadonlyArray<Migration> }
}) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* bootFromTemplate({ sql, plugins: [input.plugin], boot: migrate({ plugin: input.plugin, migrations: input.migrations }) })
    if (input.after !== undefined) yield* migrate(input.after)
    yield* sql`INSERT INTO notes (body) VALUES (${input.body})`

    return (yield* sql<{ readonly body: string }>`SELECT body FROM notes ORDER BY id`).map(row => row.body)
  }).pipe(Effect.provide(sqliteDriver.open({ filename: input.filename ?? (yield* home) })))
})

describe('an open database that is filled from a migrated copy', () => {
  live(
    'the third one runs no migration, and none sees a row another boot wrote',
    Effect.gen(function* () {
      const { ran, migrations } = notes()
      const plugin = 'fill-copies'
      assert.deepStrictEqual(yield* fill({ plugin, migrations, body: 'first' }), ['welcome', 'first'])
      assert.lengthOf(ran, 2, 'the first one migrates as an installation does')
      assert.deepStrictEqual(yield* fill({ plugin, migrations, body: 'second' }), ['welcome', 'second'])
      assert.lengthOf(ran, 4, 'the copy is made once, from the same migrations')
      assert.deepStrictEqual(yield* fill({ plugin, migrations, body: 'third' }), ['welcome', 'third'])
      assert.lengthOf(ran, 4)
    }),
  )

  live(
    'one that already holds tables keeps them, and one in memory migrates itself',
    Effect.gen(function* () {
      const { ran, migrations } = notes()
      const plugin = 'fill-reopen'
      const filename = yield* home
      yield* fill({ plugin, migrations, filename, body: 'first' })
      yield* fill({ plugin, migrations, body: 'other' })
      assert.deepStrictEqual(yield* fill({ plugin, migrations, filename, body: 'again' }), ['welcome', 'first', 'again'])
      assert.lengthOf(ran, 4)
      assert.deepStrictEqual(yield* fill({ plugin, migrations, filename: ':memory:', body: 'memory' }), ['welcome', 'memory'])
      assert.lengthOf(ran, 6)
    }),
  )

  live(
    'what is migrated after the boot is not in the copy: a second kernel, a plugin at its first use',
    Effect.gen(function* () {
      const { migrations } = notes()
      const late: ReadonlyArray<Migration> = [
        { id: '001-late', run: Effect.flatMap(SqlClient.SqlClient, sql => sql`INSERT INTO notes (body) VALUES (${'late'})`) },
      ]
      for (const [plugin, ledger] of [
        ['fill-second', 'fill-other'],
        ['fill-first-use', 'fill-first-use'],
      ] as const) {
        const after = { plugin: ledger, migrations: late }
        assert.deepStrictEqual(yield* fill({ plugin, migrations, body: 'first', after }), ['welcome', 'late', 'first'])
        assert.deepStrictEqual(yield* fill({ plugin, migrations, body: 'second' }), ['welcome', 'second'])
        assert.deepStrictEqual(yield* fill({ plugin, migrations, body: 'third' }), ['welcome', 'third'])
        assert.deepStrictEqual(yield* fill({ plugin, migrations, body: 'fourth', after }), ['welcome', 'late', 'fourth'])
      }
    }),
  )

  live(
    'a boot that fails is not the one the copy is made from',
    Effect.gen(function* () {
      const { ran, migrations } = notes()
      const plugin = 'fill-failed'
      const failed = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* bootFromTemplate({
          sql,
          plugins: [plugin],
          boot: Effect.andThen(migrate({ plugin, migrations: migrations.slice(0, 1) }), Effect.fail('broken')),
        })
      }).pipe(Effect.provide(sqliteDriver.open({ filename: yield* home })))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(failed)))
      for (const body of ['first', 'second', 'third']) assert.deepStrictEqual(yield* fill({ plugin, migrations, body }), ['welcome', body])
      assert.lengthOf(ran, 5, 'one step of the failed boot, two of the first good one, two of the copy')
    }),
  )

  live(
    'it refuses a copy made by other migrations',
    Effect.gen(function* () {
      const { migrations } = notes()
      const plugin = 'fill-changed'
      yield* fill({ plugin, migrations, body: 'first' })
      yield* fill({ plugin, migrations, body: 'second' })
      const exit = yield* Effect.exit(
        fill({ plugin, migrations: migrations.map(step => ({ ...step, run: Effect.andThen(step.run, Effect.void) })), body: 'third' }),
      )
      assert.include(String(exit), 'made by other migrations of fill-changed')
    }),
  )
})

describe('which databases start from a copy', () => {
  live(
    'a database no runtime owns is opened directly',
    Effect.gen(function* () {
      const filename = yield* home
      const layer = yield* openStorage({ drivers: [sqliteDriver], filename })
      const tables = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient

        return yield* sql`SELECT name FROM sqlite_master`
      }).pipe(Effect.provide(layer))
      assert.deepStrictEqual(tables, [])
    }),
  )
})
