import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Match, SkillBenchFailure } from './contracts.ts'

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-skillbench-matches',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // One row per match: the columns a list filters by, and the match whole as JSON (its pairs are read with it).
          sql`CREATE TABLE skillbench_matches (
            id TEXT PRIMARY KEY,
            at INTEGER NOT NULL,
            a TEXT NOT NULL,
            b TEXT NOT NULL,
            a_skill TEXT,
            b_skill TEXT,
            dry INTEGER NOT NULL,
            verdict TEXT NOT NULL,
            match TEXT NOT NULL
          )`,
          sql`CREATE INDEX skillbench_matches_by_at ON skillbench_matches (at DESC)`,
        ]),
      ),
    ),
  },
]

const MatchJson = Schema.fromJsonString(Match)
const encodeMatch = Schema.encodeEffect(MatchJson)
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ match: MatchJson })))

const storageFailure = (cause: { readonly message: string }) =>
  new SkillBenchFailure({
    message: `the skill matches could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database is writable and not locked by another process, then retry.',
  })

/** The matches table: one row per match, newest read first. A contest's duels share a time: the last one written is its newest. */
export const makeStore = (sql: SqlClient.SqlClient) => {
  const insert = (match: Match) =>
    encodeMatch(match).pipe(
      Effect.flatMap(
        json =>
          sql`INSERT INTO skillbench_matches (id, at, a, b, a_skill, b_skill, dry, verdict, match)
              VALUES (${match.id}, ${match.at}, ${match.a.player}, ${match.b.player}, ${match.a.skill}, ${match.b.skill}, ${match.dry ? 1 : 0}, ${match.verdict}, ${json})`,
      ),
      Effect.asVoid,
    )

  /** All of them or none, in this order: a contest never reads back with a duel missing. */
  const record = (matches: ReadonlyArray<Match>) =>
    sql.withTransaction(Effect.forEach(matches, insert, { discard: true })).pipe(Effect.mapError(storageFailure))

  const list = (input: { readonly skill: string | null; readonly limit: number; readonly includeDry: boolean }) =>
    sql`SELECT match FROM skillbench_matches
        WHERE ${input.skill === null ? sql`1 = 1` : sql`(a_skill = ${input.skill} OR b_skill = ${input.skill})`}
          AND ${input.includeDry ? sql`1 = 1` : sql`dry = 0`}
        ORDER BY at DESC, rowid DESC
        LIMIT ${input.limit}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.map(rows => rows.map(row => row.match)),
      Effect.mapError(storageFailure),
    )

  const one = (id: string | null) =>
    (id === null
      ? sql`SELECT match FROM skillbench_matches ORDER BY at DESC, rowid DESC LIMIT 1`
      : sql`SELECT match FROM skillbench_matches WHERE id = ${id}`
    ).pipe(
      Effect.flatMap(decodeRows),
      Effect.map(rows => rows[0]?.match ?? null),
      Effect.mapError(storageFailure),
    )

  return { record, list, one }
}
