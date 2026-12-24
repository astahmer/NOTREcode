/**
 * The snapshot store: what the last walk found, the links behind its unique/shared numbers (kept server-side so a
 * receipt can re-check a selection without walking again), and every reclaim with what it promised and what it freed.
 * One snapshot per installation: a reading, not a history; the history that matters (the ledger) is small.
 */

import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { DiskStore, DiskThread, DiskLedgerRow } from './contracts.ts'
import type { DiskLink, DiskRootUsage } from './walk.ts'

export interface DiskSnapshot {
  readonly at: number
  readonly elapsedMs: number
  readonly files: number
  readonly dirs: number
  readonly truncated: boolean
  readonly accuracy: 'exact' | 'estimated'
  readonly uncertainty: string | null
  readonly roots: ReadonlyArray<DiskRootUsage>
  readonly threads: ReadonlyArray<DiskThread>
  readonly stores: ReadonlyArray<DiskStore>
  readonly unattributed: ReadonlyArray<{ path: string; label: string; sizeBytes: number; hint: string }>
  readonly errors: ReadonlyArray<{ path: string; reason: string }>
}

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-disk-snapshot',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE disk_snapshot (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          at INTEGER NOT NULL,
          elapsed_ms INTEGER NOT NULL,
          files INTEGER NOT NULL,
          dirs INTEGER NOT NULL,
          truncated INTEGER NOT NULL,
          accuracy TEXT NOT NULL,
          uncertainty TEXT,
          roots TEXT NOT NULL,
          threads TEXT NOT NULL,
          stores TEXT NOT NULL,
          unattributed TEXT NOT NULL,
          errors TEXT NOT NULL
        )`,
      ),
    ),
  },
  {
    id: '002-disk-links',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE disk_links (key TEXT PRIMARY KEY, bytes INTEGER NOT NULL, links INTEGER NOT NULL, holders TEXT NOT NULL)`),
    ),
  },
  {
    id: '003-disk-ledger',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE disk_ledger (at INTEGER NOT NULL, kind TEXT NOT NULL, items INTEGER NOT NULL, promised_bytes INTEGER NOT NULL, freed_bytes INTEGER NOT NULL)`,
      ),
    ),
  },
]

const RoleBytesSchema = Schema.Struct({ checkout: Schema.Number, dependencies: Schema.Number, scratch: Schema.Number, artifacts: Schema.Number })

const RootUsageSchema = Schema.Struct({
  root: Schema.Struct({
    id: Schema.String,
    path: Schema.String,
    label: Schema.String,
    kind: Schema.Literals(['thread', 'store', 'artifacts', 'other']),
    source: Schema.Literals(['workspace', 'config', 'cache', 'artifact']),
    thread: Schema.optionalKey(Schema.String),
  }),
  sizeBytes: Schema.Number,
  uniqueBytes: Schema.Number,
  sharedBytes: Schema.Number,
  externalBytes: Schema.Number,
  roles: RoleBytesSchema,
  lastWriteMs: Schema.NullOr(Schema.Number),
  files: Schema.Number,
  complete: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  dependenciesDeferred: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  singleLinkBytes: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
})

const ThreadRowSchema = Schema.Struct({
  thread: Schema.String,
  title: Schema.String,
  rootId: Schema.String,
  path: Schema.String,
  state: Schema.Literals(['running', 'idle', 'quiet', 'unknown']),
  checked: Schema.String,
  blocked: Schema.NullOr(Schema.String),
  sizeBytes: Schema.Number,
  allocatedBytes: Schema.Number,
  uniqueBytes: Schema.Number,
  sharedBytes: Schema.Number,
  roles: RoleBytesSchema,
  lastWriteAt: Schema.NullOr(Schema.Number),
  complete: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
})

const StoreRowSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  path: Schema.String,
  kind: Schema.Literals(['package-store', 'compile-cache', 'harness-cache']),
  sizeBytes: Schema.Number,
  reclaimableBytes: Schema.NullOr(Schema.Number),
  owner: Schema.String,
  hint: Schema.String,
})

const UnattributedRowSchema = Schema.Struct({ path: Schema.String, label: Schema.String, sizeBytes: Schema.Number, hint: Schema.String })
const ErrorRowSchema = Schema.Struct({ path: Schema.String, reason: Schema.String })

const SnapshotRowSchema = Schema.Struct({
  at: Schema.Number,
  elapsedMs: Schema.Number,
  files: Schema.Number,
  dirs: Schema.Number,
  truncated: Schema.Number,
  accuracy: Schema.Literals(['exact', 'estimated']),
  uncertainty: Schema.NullOr(Schema.String),
  roots: Schema.String,
  threads: Schema.String,
  stores: Schema.String,
  unattributed: Schema.String,
  errors: Schema.String,
})

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const decodeRoots = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(RootUsageSchema)))
const decodeThreads = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ThreadRowSchema)))
const decodeStores = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(StoreRowSchema)))
const decodeUnattributed = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(UnattributedRowSchema)))
const decodeErrors = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ErrorRowSchema)))
const decodeHolders = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))

const LedgerRowSchema = Schema.Struct({ at: Schema.Number, kind: Schema.String, items: Schema.Number, promisedBytes: Schema.Number, freedBytes: Schema.Number })

const LinkRowSchema = Schema.Struct({ key: Schema.String, bytes: Schema.Number, links: Schema.Number, holders: Schema.String })
const decodeLinkRow = Schema.decodeUnknownEffect(LinkRowSchema)

export const makeDiskStore = (sql: SqlClient.SqlClient) => {
  const load = () =>
    Effect.gen(function* () {
      const rows = yield* sql<
        typeof SnapshotRowSchema.Type
      >`SELECT at, elapsed_ms AS elapsedMs, files, dirs, truncated, accuracy, uncertainty, roots, threads, stores, unattributed, errors FROM disk_snapshot WHERE id = 1`
      const raw = rows[0]
      if (raw === undefined) return undefined
      const row = yield* Schema.decodeUnknownEffect(SnapshotRowSchema)(raw)
      const roots = yield* decodeRoots(row.roots)
      const threads = yield* decodeThreads(row.threads)
      const stores = yield* decodeStores(row.stores)
      const unattributed = yield* decodeUnattributed(row.unattributed)
      const errors = yield* decodeErrors(row.errors)

      return {
        at: row.at,
        elapsedMs: row.elapsedMs,
        files: row.files,
        dirs: row.dirs,
        truncated: row.truncated === 1,
        accuracy: row.accuracy,
        uncertainty: row.uncertainty,
        roots,
        threads,
        stores,
        unattributed,
        errors,
      } satisfies DiskSnapshot
    }).pipe(Effect.catch(() => Effect.succeed(undefined)))

  const save = (snapshot: DiskSnapshot, links: ReadonlyArray<DiskLink>) =>
    Effect.gen(function* () {
      const roots = yield* encodeJson(snapshot.roots)
      const threads = yield* encodeJson(snapshot.threads)
      const stores = yield* encodeJson(snapshot.stores)
      const unattributed = yield* encodeJson(snapshot.unattributed)
      const errors = yield* encodeJson(snapshot.errors)
      yield* sql`INSERT INTO disk_snapshot (id, at, elapsed_ms, files, dirs, truncated, accuracy, uncertainty, roots, threads, stores, unattributed, errors)
        VALUES (1, ${snapshot.at}, ${snapshot.elapsedMs}, ${snapshot.files}, ${snapshot.dirs}, ${snapshot.truncated ? 1 : 0}, ${snapshot.accuracy}, ${snapshot.uncertainty}, ${roots}, ${threads}, ${stores}, ${unattributed}, ${errors})
        ON CONFLICT (id) DO UPDATE SET at = excluded.at, elapsed_ms = excluded.elapsed_ms, files = excluded.files, dirs = excluded.dirs,
          truncated = excluded.truncated, accuracy = excluded.accuracy, uncertainty = excluded.uncertainty, roots = excluded.roots,
          threads = excluded.threads, stores = excluded.stores, unattributed = excluded.unattributed, errors = excluded.errors`
      yield* sql`DELETE FROM disk_links`
      for (const link of links)
        yield* sql`INSERT INTO disk_links (key, bytes, links, holders) VALUES (${link.key}, ${link.bytes}, ${link.links}, ${JSON.stringify(link.holders)})`
    }).pipe(Effect.catch(cause => Effect.logWarning('the disk snapshot could not be saved; the next read uses the previous one', cause)))

  const links = () =>
    Effect.gen(function* () {
      const rows = yield* sql<typeof LinkRowSchema.Type>`SELECT key, bytes, links, holders FROM disk_links`
      return yield* Effect.forEach(rows, row =>
        Effect.gen(function* () {
          const decoded = yield* decodeLinkRow(row)
          const holders = yield* decodeHolders(decoded.holders)

          return { key: decoded.key, bytes: decoded.bytes, links: decoded.links, holders } satisfies DiskLink
        }),
      )
    }).pipe(Effect.catch(() => Effect.succeed([])))

  const appendLedger = (row: DiskLedgerRow) =>
    sql`INSERT INTO disk_ledger (at, kind, items, promised_bytes, freed_bytes) VALUES (${row.at}, ${row.kind}, ${row.items}, ${row.promisedBytes}, ${row.freedBytes})`.pipe(
      Effect.asVoid,
      Effect.catch(cause => Effect.logWarning('a reclaim could not be recorded in the ledger', cause)),
    )

  const ledger = (limit = 10) =>
    sql`SELECT at, kind, items, promised_bytes AS promisedBytes, freed_bytes AS freedBytes FROM disk_ledger ORDER BY at DESC LIMIT ${limit}`.pipe(
      Effect.flatMap(rows => Effect.forEach(rows, row => Schema.decodeUnknownEffect(LedgerRowSchema)(row))),
      Effect.catch(() => Effect.succeed([])),
    )

  return { load, save, links, appendLedger, ledger }
}
