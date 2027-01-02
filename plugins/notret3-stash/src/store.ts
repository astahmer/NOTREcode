import type { Migration } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ComposerStashStorageFailure, StashAttachment, type StashEntry } from './contracts.ts'

/**
 * The prompt stash's table: one row per stashed draft, keyed to the person who typed it (their participant id and
 * installation), newest by its increasing id. Nothing here is shared between people. A push drops the oldest rows past
 * the configured count, so the table stays bounded; a take removes the newest row it returns.
 */

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-notret3-stash',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE notret3_stash_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            participant TEXT NOT NULL,
            installation TEXT NOT NULL,
            text TEXT NOT NULL,
            attachments TEXT NOT NULL,
            created_at INTEGER NOT NULL
          )`,
          sql`CREATE INDEX notret3_stash_entries_by_owner ON notret3_stash_entries (participant, installation, id DESC)`,
        ]),
      ),
    ),
  },
]

/** Whose stash: the caller as the invocation names them, a person of another installation apart from a local one. */
export interface StashOwner {
  readonly participant: string
  readonly installation: string
}

const Row = Schema.Struct({
  id: Schema.Number,
  text: Schema.String,
  attachments: Schema.String,
  created_at: Schema.Number,
})
type Row = typeof Row.Type

const CountRow = Schema.Struct({ count: Schema.Number })
const RemovedRow = Schema.Struct({ id: Schema.Number })

const decodeRows = Schema.decodeUnknownOption(Schema.Array(Row))
const decodeCounts = Schema.decodeUnknownOption(Schema.Array(CountRow))
const decodeRemoved = Schema.decodeUnknownOption(Schema.Array(RemovedRow))
const decodeAttachments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(StashAttachment)))

const storageFailure = () =>
  new ComposerStashStorageFailure({
    message: 'the draft stash could not be read or written',
    hint: 'Check that the SQLite database file is writable and not locked by another process, then try again; the stashed drafts are unchanged.',
  })

const corrupt = () =>
  new ComposerStashStorageFailure({
    message: 'a stashed draft is stored in a form this version does not read',
    hint: 'Remove that entry by taking it out of the stash, then stash the draft again.',
  })

const entryOf = (row: Row): Effect.Effect<StashEntry, ComposerStashStorageFailure> => {
  const attachments = decodeAttachments(row.attachments)
  if (Option.isNone(attachments)) return Effect.fail(corrupt())
  return Effect.succeed({ id: row.id, text: row.text, attachments: attachments.value, createdAt: row.created_at })
}

export const makeStashStore = (sql: SqlClient.SqlClient) => {
  const count = Effect.fn('notret3-stash count')(function* (owner: StashOwner) {
    const rows = yield* sql`SELECT count(*) AS count FROM notret3_stash_entries
      WHERE participant = ${owner.participant} AND installation = ${owner.installation}`
    const decoded = decodeCounts(rows)
    if (Option.isNone(decoded)) return yield* Effect.fail(corrupt())

    return decoded.value[0]?.count ?? 0
  })

  return {
    /** Stores one draft as the newest of its owner and drops the oldest past `maxEntries`. */
    push: Effect.fn('notret3-stash push')(function* (input: {
      readonly owner: StashOwner
      readonly text: string
      readonly attachments: ReadonlyArray<StashAttachment>
      readonly at: number
      readonly maxEntries: number
    }): Effect.fn.Return<{ readonly entry: StashEntry; readonly count: number }, ComposerStashStorageFailure> {
      const written = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const inserted = yield* sql`INSERT INTO notret3_stash_entries (participant, installation, text, attachments, created_at)
            VALUES (${input.owner.participant}, ${input.owner.installation}, ${input.text}, ${JSON.stringify(input.attachments)}, ${input.at})
            RETURNING id, text, attachments, created_at`
            const rows = decodeRows(inserted)
            if (Option.isNone(rows)) return yield* Effect.fail(corrupt())
            const row = rows.value[0]
            if (row === undefined) return yield* Effect.fail(corrupt())
            yield* sql`DELETE FROM notret3_stash_entries
            WHERE participant = ${input.owner.participant} AND installation = ${input.owner.installation}
              AND id NOT IN (
                SELECT id FROM notret3_stash_entries
                WHERE participant = ${input.owner.participant} AND installation = ${input.owner.installation}
                ORDER BY id DESC LIMIT ${input.maxEntries}
              )`
            const total = yield* count(input.owner)

            return { row, count: total }
          }),
        )
        .pipe(Effect.mapError(error => (error instanceof ComposerStashStorageFailure ? error : storageFailure())))
      const entry = yield* entryOf(written.row)

      return { entry, count: written.count }
    }),

    /** Removes and returns the newest draft of its owner, or null when none is stashed. */
    take: Effect.fn('notret3-stash take')(function* (input: {
      readonly owner: StashOwner
    }): Effect.fn.Return<{ readonly entry: StashEntry | null; readonly count: number }, ComposerStashStorageFailure> {
      const taken = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const newest = yield* sql`SELECT id, text, attachments, created_at FROM notret3_stash_entries
            WHERE participant = ${input.owner.participant} AND installation = ${input.owner.installation}
            ORDER BY id DESC LIMIT 1`
            const rows = decodeRows(newest)
            if (Option.isNone(rows)) return yield* Effect.fail(corrupt())
            const row = rows.value[0]
            if (row === undefined) {
              const total = yield* count(input.owner)
              return { row: null, count: total }
            }
            const entry = yield* entryOf(row)
            const deleted = yield* sql`DELETE FROM notret3_stash_entries WHERE id = ${row.id} RETURNING id`
            const removed = decodeRemoved(deleted)
            if (Option.isNone(removed)) return yield* Effect.fail(corrupt())
            if (removed.value.length === 0) {
              const total = yield* count(input.owner)
              return { row: null, count: total }
            }
            const total = yield* count(input.owner)

            return { row: entry, count: total }
          }),
        )
        .pipe(Effect.mapError(error => (error instanceof ComposerStashStorageFailure ? error : storageFailure())))

      return { entry: taken.row, count: taken.count }
    }),
  }
}
