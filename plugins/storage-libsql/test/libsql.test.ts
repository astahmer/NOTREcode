import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { local, type Runtime } from '@notrecode/runtime'
import { type Migration, migrate, openStorage, type StorageDriver } from '@notrecode/storage'
import { layerEnvSecrets, Secrets } from '@notrecode/runtime-contracts/secrets'
import { StorageSettings } from '@notrecode/storage/settings'
import { sqlStorageCases } from '@notrecode/storage/testing'
import { LibsqlReadonlyUnsupported, libsqlConnection, libsqlDriver } from '@notrecode/storage-libsql'
import { sqliteDriver } from '@notrecode/storage/platform-sqlite'
import { Cause, ConfigProvider, Context, Effect, Exit, FileSystem, Layer, Path, Redacted, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

const scratchDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-libsql-' })
})

/** Runs `use` on a database the driver opens, closing the connection when it returns. */
const withDatabase = <A, E>(options: {
  readonly driver: StorageDriver
  readonly filename: string
  readonly use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, never>
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const layer = yield* openStorage({ drivers: [sqliteDriver, libsqlDriver], settings: { driver: options.driver.id }, filename: options.filename })
      const sql = yield* Effect.map(Layer.build(layer), context => Context.get(context, SqlClient.SqlClient))
      return yield* options.use(sql)
    }),
  )

const said = (exit: Exit.Exit<unknown, unknown>) => (Exit.isSuccess(exit) ? 'ok' : String(Cause.squash(exit.cause)))

describe('libSQL behind the storage port', () => {
  it.effect('applies PRAGMA cache_size = -16000 on local file databases', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const filename = path.join(yield* scratchDirectory, 'pragma.db')
      const [cacheSize] = yield* withDatabase({
        driver: libsqlDriver,
        filename,
        use: sql => sql<{ readonly cache_size: number }>`PRAGMA cache_size`,
      })
      assert.strictEqual(cacheSize?.cache_size, -16000)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('observes what the SQLite driver observes on every case of the driver suite', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const directory = yield* scratchDirectory
      for (const [index, storageCase] of sqlStorageCases.entries()) {
        const outcomes = yield* Effect.forEach([sqliteDriver, libsqlDriver], driver =>
          withDatabase({ driver, filename: path.join(directory, `${driver.id}-${index}.db`), use: sql => Effect.exit(Effect.scoped(storageCase.run(sql))) }),
        )
        const [sqlite, libsql] = outcomes
        assert.isDefined(sqlite)
        assert.isDefined(libsql)
        assert.isTrue(Exit.isSuccess(sqlite), `sqlite failed ${storageCase.name}: ${said(sqlite)}`)
        assert.isTrue(Exit.isSuccess(libsql), `libsql failed ${storageCase.name}: ${said(libsql)}`)
        assert.deepStrictEqual(Exit.isSuccess(libsql) ? libsql.value : null, Exit.isSuccess(sqlite) ? sqlite.value : null, storageCase.name)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('opens a database the SQLite driver migrated without running a migration twice, and the reverse', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const filename = path.join(yield* scratchDirectory, 'shared.db')
      const runs: Array<string> = []
      const migrations = (sql: SqlClient.SqlClient): ReadonlyArray<Migration> => [
        {
          id: '001-notes',
          run: Effect.andThen(
            Effect.sync(() => runs.push('001')),
            sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`,
          ),
        },
      ]
      const session = (driver: StorageDriver, body: string) =>
        withDatabase({
          driver,
          filename,
          use: sql =>
            Effect.gen(function* () {
              yield* migrate({ plugin: 'notes', migrations: migrations(sql) }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
              yield* sql`INSERT INTO notes (body) VALUES (${body})`
              return yield* sql<{ readonly body: string }>`SELECT body FROM notes ORDER BY id`
            }),
        })
      yield* session(sqliteDriver, 'from sqlite')
      const underLibsql = yield* session(libsqlDriver, 'from libsql')
      const backUnderSqlite = yield* session(sqliteDriver, 'sqlite again')
      assert.deepStrictEqual(runs, ['001'], 'the ledger the first driver wrote is the one the second reads')
      assert.deepStrictEqual(
        underLibsql.map(row => row.body),
        ['from sqlite', 'from libsql'],
      )
      assert.deepStrictEqual(
        backUnderSqlite.map(row => row.body),
        ['from sqlite', 'from libsql', 'sqlite again'],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a read-only open instead of granting writes', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const filename = path.join(yield* scratchDirectory, 'readonly.db')
      const layer = yield* openStorage({ drivers: [libsqlDriver], settings: { driver: 'libsql' }, filename, readonly: true })
      const error = yield* Effect.flip(Effect.scoped(Layer.build(layer)))
      assert.instanceOf(error, LibsqlReadonlyUnsupported)
      assert.include(error.hint, 'storage.driver sqlite')
      const fs = yield* FileSystem.FileSystem
      assert.isFalse(yield* fs.exists(filename), 'nothing was created')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

const decodeStorage = Schema.decodeUnknownEffect(StorageSettings)

/** The runtime's resolver over a fixed environment, the way boot resolves a storage token before the kernel exists. */
const resolveFrom = (env: Record<string, string>) => (ref: string) =>
  Effect.flatMap(Effect.service(Secrets), secrets => secrets.resolve(ref)).pipe(
    Effect.provide(layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))),
  )

describe('storage.libsql options', () => {
  it.effect('opens the installation file when no url is set, exactly as before', () =>
    Effect.gen(function* () {
      for (const input of [{ driver: 'libsql' }, { driver: 'libsql', libsql: {} }]) {
        const settings = yield* decodeStorage(input)
        const connection = yield* libsqlConnection({ filename: '/home/data/notrecode.sqlite', libsql: settings.libsql })
        assert.deepStrictEqual(connection, { url: 'file:/home/data/notrecode.sqlite', remote: false })
      }
    }),
  )

  it.effect('opens a remote URL signed in with the token its secret reference resolves to', () =>
    Effect.gen(function* () {
      const settings = yield* decodeStorage({ driver: 'libsql', libsql: { url: 'libsql://notes-acme.turso.io', authToken: 'secret:TURSO_TOKEN' } })
      const connection = yield* libsqlConnection({
        filename: '/home/data/notrecode.sqlite',
        libsql: settings.libsql,
        resolveSecret: resolveFrom({ NOTRECODE_SECRET_TURSO_TOKEN: 'turso-token-value' }),
      })
      assert.strictEqual(connection.url, 'libsql://notes-acme.turso.io')
      assert.isTrue(connection.remote)
      assert.isDefined(connection.authToken)
      assert.strictEqual(connection.authToken === undefined ? null : Redacted.value(connection.authToken), 'turso-token-value')
      assert.notInclude(JSON.stringify(connection), 'turso-token-value', 'the token stays redacted until the client is created')
    }),
  )

  it.effect('opens a remote URL with no token, for a server that asks for none', () =>
    Effect.gen(function* () {
      const settings = yield* decodeStorage({ driver: 'libsql', libsql: { url: 'http://127.0.0.1:8080' } })
      const connection = yield* libsqlConnection({ filename: '/home/data/notrecode.sqlite', libsql: settings.libsql })
      assert.deepStrictEqual(connection, { url: 'http://127.0.0.1:8080', remote: true })
    }),
  )

  it.effect('refuses a literal token, and a url that is not a remote libSQL address', () =>
    Effect.gen(function* () {
      const literal = yield* Effect.flip(
        decodeStorage({ driver: 'libsql', libsql: { url: 'libsql://notes-acme.turso.io', authToken: 'eyJhbGciOiJFZERTQSJ9.token' } }),
      )
      assert.include(literal.message, 'never the token itself')
      const local = yield* Effect.flip(decodeStorage({ driver: 'libsql', libsql: { url: 'file:/tmp/other.db' } }))
      assert.include(local.message, 'remote libSQL URL')
    }),
  )

  it.effect('fails the open with the unset alias instead of connecting without the token', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const filename = path.join(yield* scratchDirectory, 'remote.db')
      const layer = yield* openStorage({
        drivers: [libsqlDriver],
        settings: { driver: 'libsql', libsql: { url: 'libsql://notes-acme.turso.io', authToken: 'secret:TURSO_TOKEN' } },
        filename,
        resolveSecret: resolveFrom({}),
      })
      const error = yield* Effect.flip(Effect.scoped(Layer.build(layer)))
      assert.include(String(error), 'secret:TURSO_TOKEN')
      const fs = yield* FileSystem.FileSystem
      assert.isFalse(yield* fs.exists(filename), 'the local file was not opened instead')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

const ThreadPage = Schema.Struct({ threads: Schema.Array(Schema.Struct({ title: Schema.String })) })

/** The built-in local runtime on a scratch home, with libSQL loaded beside SQLite and `storage.driver` from the home. */
const bootLocal = <A, E>(options: {
  readonly home: string
  readonly project: string
  readonly opened: Array<string>
  readonly use: Effect.Effect<A, E, Kernel | Runtime>
}) =>
  options.use.pipe(
    Effect.provide(
      local({
        project: options.project,
        pluginLoad: 'off',
        storageDrivers: [
          {
            id: libsqlDriver.id,
            open: open =>
              Layer.unwrap(
                Effect.sync(() => {
                  options.opened.push(open.filename)
                  return libsqlDriver.open(open)
                }),
              ),
          },
        ],
      }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } }))))),
    ),
  )

const titles = Effect.gen(function* () {
  const kernel = yield* Kernel
  const page = yield* Effect.flatMap(kernel.invokeEncoded('threads.list', {}), Schema.decodeUnknownEffect(ThreadPage))

  return page.threads.map(thread => thread.title).toSorted()
})

describe('the runtime on libSQL', () => {
  it.live(
    'boots every default built-in on libSQL, and the same home boots back on SQLite with its threads',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* scratchDirectory
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        yield* fs.makeDirectory(project, { recursive: true })
        yield* fs.makeDirectory(home, { recursive: true })
        const installation = path.join(home, 'config.json')
        const opened: Array<string> = []

        yield* fs.writeFileString(installation, JSON.stringify({ storage: { driver: 'libsql' } }))
        const onLibsql = yield* bootLocal({
          home,
          opened,
          project,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invokeEncoded('threads.create', { title: 'written on libsql' })
            return yield* titles
          }),
        })
        assert.deepStrictEqual(onLibsql, ['written on libsql'])
        assert.deepStrictEqual(opened, [path.join(home, 'data', 'notrecode.sqlite')], 'storage.driver libsql opened the home database through libSQL')

        yield* fs.writeFileString(installation, JSON.stringify({}))
        const onSqlite = yield* bootLocal({
          home,
          opened,
          project,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invokeEncoded('threads.create', { title: 'written on sqlite' })
            return yield* titles
          }),
        })
        assert.deepStrictEqual(onSqlite, ['written on libsql', 'written on sqlite'])
        assert.strictEqual(opened.length, 1, 'with storage.driver unset the home opens through SQLite again')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // reason: two full local boots of every default built-in, each migrating a fresh or shared database
    30_000,
  )

  it.live('resolves storage.libsql.authToken through the runtime secrets at boot, and refuses to boot without it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* scratchDirectory
      const home = path.join(root, 'home')
      const project = path.join(root, 'project')
      yield* fs.makeDirectory(project, { recursive: true })
      yield* fs.makeDirectory(home, { recursive: true })
      yield* fs.writeFileString(
        path.join(home, 'config.json'),
        JSON.stringify({ storage: { driver: 'libsql', libsql: { url: 'libsql://notes-acme.turso.io', authToken: 'secret:TURSO_TOKEN' } } }),
      )
      const error = yield* Effect.flip(bootLocal({ home, opened: [], project, use: titles }))
      assert.include(String(error), 'secret:TURSO_TOKEN')
      assert.include(String(error), 'NOTRECODE_SECRET_TURSO_TOKEN')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
