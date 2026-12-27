import { migrate, type Migration } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-browser-use-stops',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE browser_use_stops (thread TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL)`),
    ),
  },
]

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread: Schema.String, reason: Schema.String })))

/** The stops of a person, which outlast a restart: one row per thread, until that person lets its agent go on. */
export const makeStops = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'browser-use', migrations })

  return {
    // whole-table-read: read once at start; one row per thread a person stopped, deleted when they let its agent go on.
    all: Effect.flatMap(sql`SELECT thread, reason FROM browser_use_stops`, decodeRows),
    keep: (thread: string, reason: string) =>
      Effect.flatMap(Clock.currentTimeMillis, at =>
        Effect.asVoid(
          sql`INSERT INTO browser_use_stops (thread, reason, at) VALUES (${thread}, ${reason}, ${at})
              ON CONFLICT (thread) DO UPDATE SET reason = excluded.reason, at = excluded.at`,
        ),
      ),
    lift: (thread: string) => Effect.asVoid(sql`DELETE FROM browser_use_stops WHERE thread = ${thread}`),
  }
})
export type Stops = Effect.Success<typeof makeStops>
