# @notrecode/storage-libsql

A second driver for [`@notrecode/storage`](../../packages/storage/README.md): libSQL (`@libsql/client` through
`@effect/sql-libsql`) opens the installation database instead of Node's or Bun's SQLite. It is the pilot adapter of
[plans/work/composition-from-profiles.md](../../plans/work/composition-from-profiles.md#101-the-composition-plan) (the composition plan's chunk 5): a provider written against the storage port alone,
selected by config, with no edit to the runtime or to any plugin.

It is not shipped: `packages/runtime/distribution.json` does not list it, so the release bundle and `notre` never load it.
A distribution or an embedding host adds it beside SQLite and selects it with `storage.driver`:

```ts
import { local } from '@notrecode/runtime'
import { libsqlDriver } from '@notrecode/storage-libsql'

local({ storageDrivers: [libsqlDriver] }) // and `{ "storage": { "driver": "libsql" } }` in the installation config
```

## What it does the same, and what it refuses

1. The same SQLite dialect and file format: a home migrated under `sqlite` opens under `libsql` with its `_migrations`
   ledger, so no migration runs twice, and the reverse. Switching drivers is one setting, not a data migration.
2. The same pragmas as the SQLite driver (WAL, a 5 s busy timeout, foreign keys on, `storage.sqlite.synchronous`), on one
   connection, because libSQL pools connections and a pragma reaches only the connection that ran it.
3. A BLOB reads back as the `Uint8Array` it was written as. libSQL itself returns an `ArrayBuffer`; the driver converts it,
   because the port's suite (`@notrecode/storage/testing`) requires what the SQLite clients return.
4. A read-only open is refused with `LibsqlReadonlyUnsupported`, naming `storage.driver sqlite` as the fix: libSQL opens a
   local file read-write or not at all, so granting writes quietly would break the caller's promise.

## Tests and numbers

`test/libsql.test.ts`: the driver suite observes on libSQL what it observes on SQLite; the shared ledger both ways; the
read-only refusal; the `storage.libsql` combinations (the local file, a remote URL with and without a token, a literal
token refused, an unset alias failing the boot); and the local runtime booting every default built-in on libSQL, then the same home booting back on
SQLite with its threads. `node plugins/storage-libsql/bench/drivers.ts` measures both drivers on one machine; the
recorded run is in the composition plan.

## A remote database

`storage.libsql` holds the driver's own options. Unset, it opens the installation's database file as above. With `url`
(`libsql://`, `https://`, `wss://`; `http://`/`ws://` for a local sqld), it opens that database instead, signed in with
`authToken`, a `secret:ALIAS` the runtime's Secrets resolve at boot (the environment or the home's `secrets` directory):

```json
{ "storage": { "driver": "libsql", "libsql": { "url": "libsql://notes-acme.turso.io", "authToken": "secret:TURSO_TOKEN" } } }
```

A literal token is refused when the config is read, and an alias that is not set fails the boot with the variable to
export instead of connecting without it. A remote server keeps its own journal, so only `foreign_keys` is set there.

## Open

1. `notre` cannot select it: a distribution names its storage drivers in code (`runtimeProfile({ storageDrivers })`), not
   in `distribution.json`.
