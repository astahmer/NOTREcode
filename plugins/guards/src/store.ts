import type { Migration } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Compiled, Guard, GuardSpec, GuardStorageFailure } from './contracts.ts'

/** One row per guard revision: a revision is never rewritten, so a verdict names exactly what it held. */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-guards',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE guards_revisions (
            id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            spec TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (id, revision)
          )`,
        ]),
      ),
    ),
  },
  {
    id: '002-guards-approvals',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE guards_approvals (
          id TEXT NOT NULL,
          hash TEXT NOT NULL,
          revision INTEGER NOT NULL,
          approved_at INTEGER NOT NULL,
          PRIMARY KEY (id, hash)
        )`,
      ),
    ),
  },
  {
    id: '003-guards-compiled',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE guards_compiled (
          id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          compiled TEXT NOT NULL,
          PRIMARY KEY (id, revision)
        )`,
      ),
    ),
  },
  {
    id: '004-guards-shadow',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE guards_shadow (
          id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          evaluator INTEGER NOT NULL,
          evidence_hash TEXT NOT NULL,
          question_hash TEXT NOT NULL,
          status TEXT NOT NULL,
          judge TEXT NOT NULL,
          reason TEXT NOT NULL,
          observed_at INTEGER NOT NULL,
          PRIMARY KEY (id, revision, evaluator, evidence_hash, question_hash)
        )`,
      ),
    ),
  },
]

const MemoRow = Schema.Struct({ judge: Schema.Literals(['pass', 'fail']), reason: Schema.String })
const decodeMemoRows = Schema.decodeUnknownEffect(Schema.Array(MemoRow))
const TallyRow = Schema.Struct({ agree: Schema.NullOr(Schema.Number), disagree: Schema.NullOr(Schema.Number) })
const decodeTallyRows = Schema.decodeUnknownEffect(Schema.Array(TallyRow))

/** The key a judge's answer is remembered under: the revision, the evaluator that produced the evidence, the evidence and the question. */
interface ShadowKey {
  readonly id: string
  readonly revision: number
  readonly evaluator: number
  readonly evidenceHash: string
  readonly questionHash: string
}

const CompiledJson = Schema.fromJsonString(Compiled)
const encodeCompiled = Schema.encodeEffect(CompiledJson)
const decodeCompiledRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ compiled: CompiledJson })))

const Row = Schema.Struct({ id: Schema.String, revision: Schema.Number, spec: Schema.String, created_at: Schema.Number })
type Row = typeof Row.Type

const SpecJson = Schema.fromJsonString(GuardSpec)
const encodeSpec = Schema.encodeEffect(SpecJson)
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeSpec = Schema.decodeEffect(SpecJson)
/** Stored rows go through the contract, so a hand-edited row cannot reach an evaluation. */
const decodeGuard = Schema.decodeUnknownEffect(Guard)

const storageFailure = (cause: { readonly message: string }) =>
  new GuardStorageFailure({
    message: `the guards table could not be read or written: ${cause.message}`,
    hint: 'check that the SQLite database file is writable and not locked by another process, then retry',
  })

const toGuard = Effect.fn('guard decode')(function* (row: Row) {
  const spec = yield* decodeSpec(row.spec)

  return yield* decodeGuard({ ...spec, id: row.id, revision: row.revision, createdAt: row.created_at })
})

const guardsOf = <E, R>(rows: Effect.Effect<ReadonlyArray<object>, E, R>) =>
  rows.pipe(
    Effect.flatMap(decodeRows),
    Effect.flatMap(decoded => Effect.forEach(decoded, toGuard)),
  )

export const makeStore = (sql: SqlClient.SqlClient) => {
  const append = (input: { readonly id: string; readonly revision: number; readonly spec: GuardSpec; readonly at: number }) =>
    Effect.gen(function* () {
      const spec = yield* encodeSpec(input.spec)
      yield* sql`INSERT INTO guards_revisions (id, revision, spec, created_at) VALUES (${input.id}, ${input.revision}, ${spec}, ${input.at})`
      const [stored] = yield* guardsOf(sql`SELECT * FROM guards_revisions WHERE id = ${input.id} AND revision = ${input.revision}`)
      if (stored === undefined) return yield* storageFailure({ message: `revision ${input.revision} of ${input.id} was not stored` })

      return stored
    }).pipe(Effect.mapError(storageFailure))

  /** The latest revision, or the one asked for. */
  const get = (input: { readonly id: string; readonly revision?: number | undefined }) =>
    Effect.gen(function* () {
      const [guard] = yield* guardsOf(
        input.revision === undefined
          ? sql`SELECT * FROM guards_revisions WHERE id = ${input.id} ORDER BY revision DESC LIMIT 1`
          : sql`SELECT * FROM guards_revisions WHERE id = ${input.id} AND revision = ${input.revision}`,
      )

      return Option.fromNullishOr(guard)
    }).pipe(Effect.mapError(storageFailure))

  const list = guardsOf(
    sql`SELECT r.* FROM guards_revisions r
        JOIN (SELECT id, MAX(revision) AS revision FROM guards_revisions GROUP BY id) latest
          ON latest.id = r.id AND latest.revision = r.revision
        ORDER BY r.created_at DESC, r.id`,
  ).pipe(Effect.mapError(storageFailure))

  /** An approval is keyed by what the commands are, not by revision, so a clause-only revision keeps it. */
  const approve = (input: { readonly id: string; readonly hash: string; readonly revision: number; readonly at: number }) =>
    sql`INSERT OR IGNORE INTO guards_approvals (id, hash, revision, approved_at) VALUES (${input.id}, ${input.hash}, ${input.revision}, ${input.at})`.pipe(
      Effect.asVoid,
      Effect.mapError(storageFailure),
    )

  const approved = (input: { readonly id: string; readonly hash: string }) =>
    sql`SELECT 1 AS found FROM guards_approvals WHERE id = ${input.id} AND hash = ${input.hash}`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(storageFailure),
    )

  /** A compile record belongs to the revision it compiled: a revision written after it has none. */
  const recordCompiled = (input: { readonly id: string; readonly revision: number; readonly compiled: Compiled }) =>
    Effect.gen(function* () {
      const compiled = yield* encodeCompiled(input.compiled)
      yield* sql`INSERT INTO guards_compiled (id, revision, compiled) VALUES (${input.id}, ${input.revision}, ${compiled})`
    }).pipe(Effect.mapError(storageFailure))

  const compiledOf = (input: { readonly id: string; readonly revision: number }) =>
    sql`SELECT compiled FROM guards_compiled WHERE id = ${input.id} AND revision = ${input.revision}`.pipe(
      Effect.flatMap(decodeCompiledRows),
      Effect.map(rows => rows[0]?.compiled ?? null),
      Effect.mapError(storageFailure),
    )

  const observe = (input: ShadowKey & { readonly status: string; readonly judge: string; readonly reason: string; readonly at: number }) =>
    sql`INSERT OR REPLACE INTO guards_shadow (id, revision, evaluator, evidence_hash, question_hash, status, judge, reason, observed_at)
        VALUES (${input.id}, ${input.revision}, ${input.evaluator}, ${input.evidenceHash}, ${input.questionHash}, ${input.status}, ${input.judge}, ${input.reason}, ${input.at})`.pipe(
      Effect.asVoid,
      Effect.mapError(storageFailure),
    )

  const memo = (key: ShadowKey) =>
    sql`SELECT judge, reason FROM guards_shadow WHERE id = ${key.id} AND revision = ${key.revision} AND evaluator = ${key.evaluator}
        AND evidence_hash = ${key.evidenceHash} AND question_hash = ${key.questionHash}`.pipe(
      Effect.flatMap(decodeMemoRows),
      Effect.map(([row]) => (row === undefined ? null : { verdict: row.judge, reason: row.reason })),
      Effect.mapError(storageFailure),
    )

  const tally = (input: { readonly id: string; readonly revision: number }) =>
    sql`SELECT
          SUM(CASE WHEN (status = 'met' AND judge = 'pass') OR (status = 'unmet' AND judge = 'fail') THEN 1 ELSE 0 END) AS agree,
          SUM(CASE WHEN (status = 'met' AND judge = 'fail') OR (status = 'unmet' AND judge = 'pass') THEN 1 ELSE 0 END) AS disagree
        FROM guards_shadow WHERE id = ${input.id} AND revision = ${input.revision}`.pipe(
      Effect.flatMap(decodeTallyRows),
      Effect.map(([row]) => ({ agree: row?.agree ?? 0, disagree: row?.disagree ?? 0 })),
      Effect.mapError(storageFailure),
    )

  return { append, get, list, approve, approved, recordCompiled, compiledOf, observe, memo, tally }
}
