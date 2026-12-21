import type { Migration } from '@notrecode/storage'
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

// audit-justified error-hint: internal to the store; the plugin maps it to ArtifactStorageFailure, whose hint says what to do
export class BlobStoreFailure extends Schema.TaggedError<BlobStoreFailure>()('BlobStoreFailure', {
  operation: Schema.Literals(['write', 'read', 'delete']),
  key: Schema.String,
  message: Schema.String,
}) {}

/**
 * Where artifact bytes live, keyed by their content digest (`sha256:<hex>`). Metadata stays in the plugin's SQLite
 * tables; only bytes go through this service, so a filesystem, a SQLite blob table, S3 or R2 differ by one layer.
 * Writes are idempotent: the same key always carries the same bytes.
 */
export interface ArtifactStoreShape {
  /** `filesystem`, `sqlite`, `s3`, or the preset's name (`r2`): shown by `artifacts.list` diagnostics and the README. */
  readonly kind: string
  readonly write: (key: string, bytes: Uint8Array) => Effect.Effect<void, BlobStoreFailure>
  readonly read: (key: string) => Effect.Effect<Option.Option<Uint8Array>, BlobStoreFailure>
  /** Whether the store still holds a key's bytes, without reading them: a file cleaned up outside notrecode answers false. */
  readonly has: (key: string) => Effect.Effect<boolean, BlobStoreFailure>
  readonly remove: (key: string) => Effect.Effect<void, BlobStoreFailure>
  /** The file on this machine that holds a key's bytes, for Show in Finder; a store that keeps no files answers none. */
  readonly locate: (key: string) => Effect.Effect<Option.Option<string>, BlobStoreFailure>
}

/** What a store with no file per blob (SQLite, a bucket) answers to `locate`. */
export const noLocalFile = (): Effect.Effect<Option.Option<string>> => Effect.succeed(Option.none())

export class ArtifactStore extends Context.Service<ArtifactStore, ArtifactStoreShape>()('notrecode/artifacts/ArtifactStore') {}

const failure = (operation: BlobStoreFailure['operation'], key: string) => (cause: { readonly message: string }) =>
  new BlobStoreFailure({ operation, key, message: cause.message })

const hexOf = (key: string) => key.slice(key.indexOf(':') + 1)

/**
 * Bytes as files under `root`, fanned out by the first two hex digits (`<root>/sha256/ab/abcdef…`). A write goes to a
 * temporary file renamed into place, so a reader never sees half a blob and a crash leaves no partial file at the key.
 */
export const filesystemArtifactStore = (options: { readonly root: string }): Layer.Layer<ArtifactStore, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    ArtifactStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const fileOf = (key: string) => {
        const hex = hexOf(key)
        return path.join(options.root, 'sha256', hex.slice(0, 2), hex)
      }
      return {
        kind: 'filesystem',
        write: (key, bytes) =>
          Effect.gen(function* () {
            const file = fileOf(key)
            if (yield* fs.exists(file)) return
            yield* fs.makeDirectory(path.dirname(file), { recursive: true })
            const temporary = `${file}.${WallClock.randomId()}.tmp`
            yield* fs.writeFile(temporary, bytes)
            yield* fs.rename(temporary, file)
          }).pipe(Effect.mapError(failure('write', key))),
        read: key =>
          Effect.gen(function* () {
            const file = fileOf(key)
            if (!(yield* fs.exists(file))) return Option.none()

            return Option.some(yield* fs.readFile(file))
          }).pipe(Effect.mapError(failure('read', key))),
        has: key => fs.exists(fileOf(key)).pipe(Effect.mapError(failure('read', key))),
        remove: key => fs.remove(fileOf(key), { force: true }).pipe(Effect.mapError(failure('delete', key))),
        locate: key =>
          fs.exists(fileOf(key)).pipe(
            Effect.map(found => (found ? Option.some(fileOf(key)) : Option.none())),
            Effect.mapError(failure('read', key)),
          ),
      }
    }),
  )

export const blobMigrations: ReadonlyArray<Migration> = [
  {
    id: '001-artifact-blobs',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE artifact_blobs (key TEXT PRIMARY KEY, bytes BLOB NOT NULL)`),
    ),
  },
]

const BlobRow = Schema.Struct({ bytes: Schema.Uint8Array })
const decodeBlobRows = Schema.decodeUnknownEffect(Schema.Array(BlobRow))

/**
 * Bytes in the same SQLite database as the metadata: one file to back up, and the backend for a Durable Object or any
 * host without a writable filesystem. Large blobs make the database grow; prefer the filesystem store on a laptop.
 */
export const sqliteArtifactStore: Layer.Layer<ArtifactStore, never, SqlClient.SqlClient> = Layer.effect(
  ArtifactStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return {
      kind: 'sqlite',
      write: (key, bytes) =>
        Effect.asVoid(sql`INSERT INTO artifact_blobs (key, bytes) VALUES (${key}, ${bytes}) ON CONFLICT (key) DO NOTHING`).pipe(
          Effect.mapError(failure('write', key)),
        ),
      read: key =>
        sql`SELECT bytes FROM artifact_blobs WHERE key = ${key}`.pipe(
          Effect.flatMap(decodeBlobRows),
          Effect.map(rows => Option.fromNullishOr(rows[0]?.bytes)),
          Effect.mapError(failure('read', key)),
        ),
      has: key =>
        sql`SELECT 1 AS found FROM artifact_blobs WHERE key = ${key}`.pipe(
          Effect.map(rows => rows.length > 0),
          Effect.mapError(failure('read', key)),
        ),
      remove: key => Effect.asVoid(sql`DELETE FROM artifact_blobs WHERE key = ${key}`).pipe(Effect.mapError(failure('delete', key))),
      locate: noLocalFile,
    }
  }),
)
