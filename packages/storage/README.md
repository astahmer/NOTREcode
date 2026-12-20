# @notrecode/storage

The storage contract, without a database: the migration and transaction helpers every plugin calls, the config section
that selects a driver, and the driver port a provider fills. `@notrecode/storage-sqlite` is the SQLite provider; an
in-memory or another engine registers the same port.

| Entry        | What                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `.`          | `Migration`, `migrate`, `transaction`, `StorageDriver`, `StorageOpenOptions`, `openStorage`, `StorageDriverUnknown`. |
| `./settings` | `StorageSettings` (the `storage` config section: `driver`, `sqlite.synchronous`) and `SqliteSynchronous`.            |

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

## Testing a driver

`@notrecode/storage/testing` holds the scenarios every driver must observe the same: migrations apply once and are recorded, values
round-trip, a failed transaction rolls back, `INSERT … RETURNING` reports the row, foreign keys are enforced. A third-party
driver runs them on a fresh database of its own; `plugins/storage-sqlite/test/substitution.test.ts` runs them on the SQLite
driver and on the in-memory fixture (`test/memory.ts`), and boots the kernel on each, selected by `storage.driver`.
[`@notrecode/storage-libsql`](../../plugins/storage-libsql/README.md) is a second driver written against this port alone
(libSQL, not shipped): it runs the same suite and boots the whole local runtime, selected by `storage.driver: libsql`.

## Open

1. Down migrations are not supported; a plugin ships forward fixes.
