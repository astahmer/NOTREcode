import { type Migration, migrate } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import {
  DiscoveryFailure,
  type SignedDiscoveryRevocation,
  SignedDiscoveryRevocation as RevocationSchema,
  type SignedEntry,
  SignedEntry as EntrySchema,
} from './contracts.ts'

const tables = [
  'CREATE TABLE IF NOT EXISTS discovery_entries (id TEXT PRIMARY KEY, kind TEXT NOT NULL, publisher TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, entry TEXT NOT NULL, signature TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS discovery_entries_live ON discovery_entries (kind, expires_at)',
  'CREATE TABLE IF NOT EXISTS discovery_revocations (entry TEXT PRIMARY KEY, publisher TEXT NOT NULL, revoked_at INTEGER NOT NULL, revocation TEXT NOT NULL, signature TEXT NOT NULL)',
]

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-discovery',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(tables, statement => sql.unsafe(statement), { discard: true, concurrency: 1 }),
    ),
  },
]

const EntryRow = Schema.Struct({ entry: Schema.String, signature: Schema.String })
const RevocationRow = Schema.Struct({ revocation: Schema.String, signature: Schema.String })
const CountRow = Schema.Struct({ count: Schema.Number })
const RevokedRow = Schema.Struct({ revoked_at: Schema.Number })

const failure = (what: string) => (error: SqlError) =>
  new DiscoveryFailure({
    message: `${what} failed: ${error.message}`,
    hint: 'Check that the NOTREcode data directory is writable and the SQLite file is intact, then retry.',
  })

const decodeEntry = Schema.decodeUnknownEffect(Schema.fromJsonString(EntrySchema))
const decodeRevocation = Schema.decodeUnknownEffect(Schema.fromJsonString(RevocationSchema))

const decodeFailure = (what: string) => (error: Schema.SchemaError) =>
  new DiscoveryFailure({
    message: `${what} is unreadable: ${error.message}`,
    hint: 'The discovery rows were written by a newer version; update notrecode, or remove the discovery tables to start empty.',
  })

/** The discovery index on one installation: its own signed entries and revocations. Other installations’ rows never land here. */
export const makeDiscoveryStore = (options: { readonly sql: SqlClient.SqlClient }) => {
  const sql = options.sql
  return {
    save: (signed: SignedEntry) =>
      sql`INSERT OR REPLACE INTO discovery_entries (id, kind, publisher, created_at, expires_at, entry, signature)
          VALUES (${signed.entry.id}, ${signed.entry.kind}, ${signed.entry.publisher}, ${signed.entry.createdAt}, ${signed.entry.expiresAt},
            ${Schema.encodeSync(Schema.fromJsonString(EntrySchema))(signed)}, ${signed.signature})`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('saving the entry')),
      ),
    counts: (now: number) =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT COUNT(*) AS count FROM discovery_entries WHERE expires_at > ${now}`.pipe(Effect.mapError(failure('counting entries')))

        return (yield* Schema.decodeUnknownEffect(CountRow)(rows[0]).pipe(Effect.mapError(decodeFailure('the entry count')))).count
      }),
    /** Every stored row, newest first; the caller verifies each one before using it. */
    entries: () =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT entry, signature FROM discovery_entries ORDER BY created_at DESC, id DESC`.pipe(
          Effect.mapError(failure('reading entries')),
        )
        return yield* Effect.forEach(rows, row =>
          Effect.gen(function* () {
            const decoded = yield* Schema.decodeUnknownEffect(EntryRow)(row).pipe(Effect.mapError(decodeFailure('an entry row')))
            const signed = yield* decodeEntry(decoded.entry).pipe(Effect.mapError(decodeFailure('a stored entry')))

            return signed
          }),
        )
      }),
    byId: (id: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT entry, signature FROM discovery_entries WHERE id = ${id}`.pipe(Effect.mapError(failure('reading the entry')))
        if (rows.length === 0) return Option.none<SignedEntry>()
        const decoded = yield* Schema.decodeUnknownEffect(EntryRow)(rows[0]).pipe(Effect.mapError(decodeFailure('an entry row')))

        return Option.some(yield* decodeEntry(decoded.entry).pipe(Effect.mapError(decodeFailure('a stored entry'))))
      }),
    saveRevocation: (signed: SignedDiscoveryRevocation) =>
      sql`INSERT OR REPLACE INTO discovery_revocations (entry, publisher, revoked_at, revocation, signature)
          VALUES (${signed.revocation.entry}, ${signed.revocation.publisher}, ${signed.revocation.revokedAt},
            ${Schema.encodeSync(Schema.fromJsonString(RevocationSchema))(signed)}, ${signed.signature})`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('saving the revocation')),
      ),
    revocations: () =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT revocation, signature FROM discovery_revocations ORDER BY revoked_at DESC`.pipe(
          Effect.mapError(failure('reading revocations')),
        )
        return yield* Effect.forEach(rows, row =>
          Effect.gen(function* () {
            const decoded = yield* Schema.decodeUnknownEffect(RevocationRow)(row).pipe(Effect.mapError(decodeFailure('a revocation row')))
            return yield* decodeRevocation(decoded.revocation).pipe(Effect.mapError(decodeFailure('a stored revocation')))
          }),
        )
      }),
    revokedAt: (id: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT revoked_at FROM discovery_revocations WHERE entry = ${id}`.pipe(Effect.mapError(failure('reading a revocation')))

        if (rows.length === 0) return Option.none<number>()
        return Option.some((yield* Schema.decodeUnknownEffect(RevokedRow)(rows[0]).pipe(Effect.mapError(decodeFailure('a revocation row')))).revoked_at)
      }),
    /** Drops rows whose TTL passed, so a long-running installation does not keep dead entries. Returns how many went. */
    pruneExpired: (now: number) =>
      Effect.gen(function* () {
        const rows = yield* sql`DELETE FROM discovery_entries WHERE expires_at <= ${now} RETURNING id`.pipe(Effect.mapError(failure('pruning entries')))

        return rows.length
      }),
  }
}

/** Applies discovery's own migrations; used by tests and the plugin alike. */
export const migrateDiscovery = migrate({ plugin: 'discovery', migrations })
