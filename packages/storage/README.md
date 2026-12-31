# @notrecode/storage

The storage contract (the migration and transaction helpers every plugin calls, the config section that selects a driver,
the driver port a provider fills) and its default provider, SQLite. The root entry names no database client; the SQLite
layers sit on entries of their own, and an in-memory or another engine registers the same port.

| Entry                 | What                                                                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.`                   | `Migration`, `migrate`, `transaction`, `StorageDriver`, `StorageOpenOptions`, `openStorage`, `StorageDriverUnknown`.                                                    |
| `./settings`          | `StorageSettings` (the `storage` config section: `driver`, `sqlite.synchronous`, `sqlite.logCopy`, `sqlite.readers`) and `SqliteSynchronous`.                           |
| `./off-thread-reads`  | `OffThreadReads.rows(sql, statement)`: a long SELECT that asks for the reader process, when the server offers one (`storage.sqlite.readers`, 1 by default).             |
| `./platform-sqlite`   | `sqliteDriver`, the default driver (`storage.driver` unset), and the layers behind it, `SqlitePlatform`. Node and Bun.                                                  |
| `./durable-object`    | `durableObject(ctx.storage)`: SQLite in a Cloudflare Durable Object. Transactions go through the DO storage API, so it is built directly, not offered as a file driver. |
| `./idempotency-store` | `sqlIdempotencyStore`: the kernel's idempotency answers in the same database, so a repeat after a restart gets the first call's result.                                 |
| `./observer-start`    | `sqlObserverStart`: the observers of a call made in a transaction start after its commit, and never when it rolls back.                                                 |

## Migrations

```ts
import { migrate } from '@notrecode/storage'

yield *
  migrate({
    plugin: 'threads',
    migrations: [{ id: '001-threads', run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`CREATE TABLE threads (...)`)) }],
  })
```

Each plugin owns its migrations, recorded by `(plugin, id)` in `_migrations`. Pending migrations run in order in one
transaction, so a failure leaves nothing half applied. Concurrent calls apply each migration once. Call `migrate` from
the plugin's `setup`. `transaction(effect)` runs an effect in one transaction.

Both are written against Effect's `SqlClient`, so they hold for any driver that opens one.

## Rows written in the same millisecond

Several rows written in one turn, one batch or one import carry the same millisecond. A list ordered by time says how such
a tie is broken: by the order the rows were written, which SQLite keeps as `rowid`. An id is random and a title is not a
time, so neither may decide.

```ts
sql`SELECT * FROM memory_notes ORDER BY created_at DESC, rowid DESC` // newest first
sql`SELECT * FROM delegations ORDER BY created_at, rowid` // oldest first
```

1. `rowid` needs no column, and every driver here has it. A table made `WITHOUT ROWID` has none.
2. An `UPDATE` and an `ON CONFLICT … DO UPDATE` keep a row's place; `INSERT OR REPLACE` writes a new row, which goes last. So
   rows _updated_ in the same millisecond come in the order they were first written.
3. A list that pages on its id (`created_at, id` in the cursor) keeps the id: the cursor needs a value the caller can send back.
4. A view or a sort in code compares the time only. JavaScript's sort is stable, so ties keep the order the query answered in.
5. Test it with ids whose alphabetical order is neither the written order nor its reverse, on a clock that stands still
   (`it.effect`): `plugins/memory/test/write-order.test.ts`.

## Drivers

A driver opens the database a profile shares with every plugin:

```ts
import type { StorageDriver } from '@notrecode/storage'

export const sqliteDriver: StorageDriver = {
  id: 'sqlite',
  open: options => Layer.Layer<SqlClient.SqlClient, unknown>, // a file, an in-memory database, another engine
}
```

`openStorage({ drivers, filename, settings, resolveSecret })` resolves `storage.driver` (default `sqlite`) once at boot and returns the
layer to provide; an id no loaded driver claims fails with `StorageDriverUnknown`, naming the ids it does have. A
profile adds drivers through `runtimeProfile({ storageDrivers: [...] })`, and `storage` is an installation setting, so a
project file cannot repoint a home's database. A driver's own options live in a section beside `driver`
(`storage.sqlite.synchronous`, `storage.libsql.url`/`authToken`); a credential there is a `secret:ALIAS` the open resolves
through `resolveSecret` (the runtime passes its Secrets), never the value itself.

### SQLite

`SqlitePlatform.node({ filename })` opens through Node's `node:sqlite` (`@effect/sql-sqlite-node`), `.bun({ filename })`
through Bun's `bun:sqlite` (a separate client: the Node one opens with extensions enabled, which Bun on macOS refuses), and
`.open({ filename })` picks between them; `sqliteDriver` is `open`. The boot-failure paths in `apps/cli/src/lkg` open the
file through it without loading `@notrecode/runtime`.

1. The database opens in WAL mode with foreign keys on and creates no table of its own: each plugin's migration does.
2. `storage.sqlite.synchronous` is `normal` by default: a commit does not sync the log. A crash of the process loses nothing
   and cannot corrupt the file; an OS crash or power loss can roll back the commits since the last checkpoint. `full` syncs
   every commit and pays one fsync per write. It is read at boot.
3. A writer that finds the file locked waits up to 15 s on Node (retries with sleeps, so the event loop stays free) and 5 s
   on Bun. The WAL file is truncated back to 64 MiB after a burst.
4. The log is copied into the database file every 30 s, and sooner when 32 MB wait. `storage.sqlite.logCopy` says who does it:
   `server` (default), on the server's own connection, which answers nothing meanwhile, or `thread`, on a thread of its own.
   With `thread` one place copies at a time: the server takes over when the thread ends or falls silent, with one line in the
   log, and a command or the shared NOTREcode server copies nothing while `notre serve` runs on the same home. Two servers each
   have their thread during a handover; SQLite lets one copy run at a time. Compacting the database (`runs.compactDatabase`,
   `runs.reclaimSpace`) still ends with a full copy on the server's own connection. It is read at boot.
5. Neither way can copy past a read that is still open, in this process or another. The log then grows until that read ends,
   **without a limit**. From 16,000 pages (64 MB) one warning says so with `thread`,
   with the log's size; that number is no ceiling. It does not name the read: SQLite tells nobody which one it is.
6. `thread` needs SQLite 3.51.3 or newer, where two connections can no longer damage a file by copying at the same instant.
   Node 24.22.3 (`.node-version`) has 3.54.1. A server started by hand on an older Node, or one on Bun, copies by itself.

## Testing a driver

`@notrecode/storage/testing` holds the scenarios every driver must observe the same: migrations apply once and are recorded, values
round-trip, a failed transaction rolls back, `INSERT … RETURNING` reports the row, foreign keys are enforced. A third-party
driver runs them on a fresh database of its own; `packages/storage/test/substitution.test.ts` runs them on the SQLite
driver and on the in-memory fixture (`test/memory.ts`), and boots the kernel on each, selected by `storage.driver`.
[`@notrecode/storage-libsql`](../../plugins/storage-libsql/README.md) is a second driver written against this port alone
(libSQL, not shipped): it runs the same suite and boots the whole local runtime, selected by `storage.driver: libsql`.

`test/sqlite-driver.test.ts` proves the SQLite driver's own behaviour: WAL, `synchronous`, migrations, rollback, foreign
keys. `deploy/test/storage-do.system.test.ts` runs the contract cases inside a Durable Object.

## Open

1. Down migrations are not supported; a plugin ships forward fixes.
