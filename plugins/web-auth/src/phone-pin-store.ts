import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { WebFailure } from './contracts.ts'

/**
 * The optional PIN one person sets for their phones, one row per participant: a PBKDF2 hash (never the digits), the
 * minutes a phone may sit unused, and the wrong attempts so far. `web_sessions.active_at` is the phone's last sign of a
 * person (null: its sign-in), so whether a phone is locked is derived from the clock and no timer has to fire.
 */
export const phonePinMigration: Migration = {
  id: '010-web-phone-pin',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(
      Effect.all([
        sql`ALTER TABLE web_sessions ADD COLUMN active_at INTEGER`,
        sql`ALTER TABLE web_sessions ADD COLUMN touch INTEGER NOT NULL DEFAULT 0`,
        sql`CREATE TABLE web_phone_pins (
          participant TEXT PRIMARY KEY,
          hash TEXT NOT NULL,
          after_minutes INTEGER NOT NULL,
          failures INTEGER NOT NULL DEFAULT 0,
          retry_at INTEGER,
          updated_at INTEGER NOT NULL
        )`,
      ]),
    ),
  ),
}

const PinRow = Schema.Struct({
  hash: Schema.String,
  after_minutes: Schema.Int,
  retry_at: Schema.NullOr(Schema.Int),
})
const getPins = Schema.decodeUnknownEffect(Schema.Array(PinRow))

export interface PhonePin {
  readonly hash: string
  readonly afterMinutes: number
  /** No attempt is read before this moment; null while the free tries last. */
  readonly retryAt: number | null
}

const minuteMillis = 60_000

/** What the lock reads of a session: `store.ts` derives it from the row. */
export interface PhoneSession {
  readonly phone: boolean
  readonly activeAt: number
}

/** When this phone locks (or locked); a session that is no phone never does. */
export const locksAt = (session: PhoneSession, pin: PhonePin | null): number | null =>
  pin === null || !session.phone ? null : session.activeAt + pin.afterMinutes * minuteMillis

const storageFailure = (cause: { readonly message?: string; readonly _tag?: string }) =>
  new WebFailure({
    message: `the phone PIN could not be read or written: ${cause.message ?? cause._tag ?? 'unknown error'}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

const pinOf = (row: typeof PinRow.Type): PhonePin => ({ hash: row.hash, afterMinutes: row.after_minutes, retryAt: row.retry_at })

export const makePhonePinStore = (sql: SqlClient.SqlClient) => {
  const columns = sql.literal('hash, after_minutes, retry_at')

  const find = (participant: string): Effect.Effect<PhonePin | null, WebFailure> =>
    sql`SELECT ${columns} FROM web_phone_pins WHERE participant = ${participant}`.pipe(
      Effect.flatMap(getPins),
      Effect.map(rows => (rows[0] === undefined ? null : pinOf(rows[0]))),
      Effect.mapError(storageFailure),
    )

  /** Writing the PIN or its delay is already authorized, so it also ends any wait wrong attempts started. */
  const save = (input: { readonly participant: string; readonly hash: string; readonly afterMinutes: number; readonly at: number }) =>
    sql`INSERT INTO web_phone_pins (participant, hash, after_minutes, updated_at)
      VALUES (${input.participant}, ${input.hash}, ${input.afterMinutes}, ${input.at})
      ON CONFLICT (participant) DO UPDATE SET hash = excluded.hash, after_minutes = excluded.after_minutes,
        failures = 0, retry_at = NULL, updated_at = excluded.updated_at`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  const remove = (participant: string) =>
    sql`DELETE FROM web_phone_pins WHERE participant = ${participant} RETURNING participant`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(storageFailure),
    )

  /**
   * Counts an attempt as wrong before its PIN is read, in one conditional `UPDATE`: requests sent together each spend a
   * try, and none is read during a wait. Four wrong tries are free; the fifth waits 1 minute, then 5, 15, and 60 each.
   * `null` is the refusal to read this one.
   */
  const spendTry = (input: { readonly participant: string; readonly at: number }): Effect.Effect<PhonePin | null, WebFailure> =>
    sql`UPDATE web_phone_pins SET failures = failures + 1,
        retry_at = CASE WHEN failures < 4 THEN NULL ELSE ${input.at} + ${minuteMillis} * (CASE failures WHEN 4 THEN 1 WHEN 5 THEN 5 WHEN 6 THEN 15 ELSE 60 END) END
      WHERE participant = ${input.participant} AND (retry_at IS NULL OR retry_at <= ${input.at})
      RETURNING ${columns}`.pipe(
      Effect.flatMap(getPins),
      Effect.map(rows => (rows[0] === undefined ? null : pinOf(rows[0]))),
      Effect.mapError(storageFailure),
    )

  const forgetTries = (participant: string) =>
    sql`UPDATE web_phone_pins SET failures = 0, retry_at = NULL WHERE participant = ${participant}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** A person used the phone at `at`; `0` locks it now. */
  const setActive = (input: { readonly id: string; readonly at: number }) =>
    sql`UPDATE web_sessions SET active_at = ${input.at} WHERE id = ${input.id}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /**
   * A sign of use moves the lock back, never forward, and only on a phone that has not locked yet: the condition is in the
   * write, so a late one cannot open a phone that locked meanwhile.
   */
  const stayActive = (input: { readonly id: string; readonly at: number; readonly after: number }) =>
    sql`UPDATE web_sessions SET active_at = MAX(COALESCE(active_at, created_at), ${input.at})
      WHERE id = ${input.id} AND COALESCE(active_at, created_at) >= ${input.after}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** The page saw a touch screen behind a computer's user agent (an iPad, a phone's desktop mode). Never undone. */
  const markTouch = (id: string) => sql`UPDATE web_sessions SET touch = 1 WHERE id = ${id}`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  return { find, save, remove, spendTry, forgetTries, setActive, stayActive, markTouch }
}
