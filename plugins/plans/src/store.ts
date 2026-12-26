import { ThreadModelRoute } from '@notrecode/agent-loop/contracts'
import { ParticipantSchema } from '@notrecode/kernel/delegation'
import type { Migration } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { PlanRow, PlansStorageFailure } from './contracts.ts'

/**
 * One row per plan and nothing else: the run is the state machine, so its journal holds the steps, the rounds, the
 * receipts and the approvals. This table only answers "which run is this thread's plan", which is what `plans.get`,
 * `plans.list` and the thread header need before they have an id.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-plans',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE plans (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            title TEXT NOT NULL,
            run_id TEXT NOT NULL,
            owner TEXT NOT NULL,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )`,
          sql`CREATE INDEX plans_by_thread ON plans (thread_id, created_at DESC)`,
        ]),
      ),
    ),
  },
  {
    id: '002-starter',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE plans ADD COLUMN starter TEXT`)),
  },
]

/**
 * Whom a plan runs for: the caller of `plans.start` with what it was granted, kept apart from the plan everybody reads.
 * `rooted` is `callerRootedAtOwner` at the start: a plan started from a restricted session stays restricted. `route` is what
 * their start settled for the thread, for a round whose thread keeps none: it could not be saved, or was cleared since.
 */
export const PlanStarter = Schema.Struct({
  participant: ParticipantSchema,
  grant: Schema.NullOr(Schema.Array(Schema.String)),
  rooted: Schema.Boolean,
  route: Schema.NullOr(ThreadModelRoute),
})
export type PlanStarter = typeof PlanStarter.Type

const StarterRow = Schema.Struct({ run_id: Schema.String, starter: Schema.NullOr(Schema.fromJsonString(PlanStarter)) })
const decodeStarterRows = Schema.decodeUnknownEffect(Schema.Array(StarterRow))
const encodeStarter = Schema.encodeEffect(Schema.fromJsonString(PlanStarter))

const Row = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.String,
  title: Schema.String,
  run_id: Schema.String,
  owner: Schema.String,
  created_by: Schema.String,
  created_at: Schema.Number,
  updated_at: Schema.Number,
})

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeIdRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))
/** Stored rows go through the contract, so a hand-edited row cannot enter a caller. */
const decodePlan = Schema.decodeUnknownEffect(PlanRow)

const storageFailure = (cause: { readonly message: string }) =>
  new PlansStorageFailure({
    message: `the plans could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry; the stored plans are unchanged.',
  })

const toPlan = (row: typeof Row.Type) =>
  decodePlan({
    id: row.id,
    threadId: row.thread_id,
    title: row.title,
    runId: row.run_id,
    owner: row.owner,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })

export const makeStore = (sql: SqlClient.SqlClient) => {
  const read = (rows: Effect.Effect<ReadonlyArray<unknown>, unknown>) =>
    rows.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(decoded => Effect.forEach(decoded, toPlan)),
      Effect.mapError(error => storageFailure({ message: error instanceof Error ? error.message : String(error) })),
    )

  const byId = (id: string) => read(sql`SELECT * FROM plans WHERE id = ${id}`).pipe(Effect.map(rows => Option.fromUndefinedOr(rows[0])))

  const latest = (threadId: string) =>
    read(sql`SELECT * FROM plans WHERE thread_id = ${threadId} ORDER BY created_at DESC LIMIT 1`).pipe(Effect.map(rows => Option.fromUndefinedOr(rows[0])))

  const list = (input: { readonly threadId?: string | undefined; readonly limit: number }) =>
    input.threadId === undefined
      ? read(sql`SELECT * FROM plans ORDER BY created_at DESC LIMIT ${input.limit}`)
      : read(sql`SELECT * FROM plans WHERE thread_id = ${input.threadId} ORDER BY created_at DESC LIMIT ${input.limit}`)

  /** The ids whose prefix a caller typed; `resolveIdPrefix` decides whether that names one plan. */
  const matching = (prefix: string) =>
    sql`SELECT id FROM plans WHERE id LIKE ${`${prefix}%`} ORDER BY created_at DESC LIMIT 50`.pipe(
      Effect.flatMap(decodeIdRows),
      Effect.map(rows => rows.map(row => row.id)),
      Effect.mapError(error => storageFailure({ message: error instanceof Error ? error.message : String(error) })),
    )

  /** Whom `runId` runs plan `id` for; none when `plans.start` did not start that run. */
  const starterOf = (input: { readonly id: string; readonly runId: string }) =>
    sql`SELECT run_id, starter FROM plans WHERE id = ${input.id}`.pipe(
      Effect.flatMap(decodeStarterRows),
      Effect.map(rows => Option.fromNullishOr(rows.find(row => row.run_id === input.runId)?.starter)),
      Effect.mapError(error => storageFailure({ message: error instanceof Error ? error.message : String(error) })),
    )

  const insert = (plan: PlanRow, starter: PlanStarter) =>
    Effect.flatMap(
      encodeStarter(starter),
      encoded => sql`INSERT INTO plans (id, thread_id, title, run_id, owner, created_by, created_at, updated_at, starter)
      VALUES (${plan.id}, ${plan.threadId}, ${plan.title}, ${plan.runId}, ${plan.owner}, ${plan.createdBy}, ${plan.createdAt}, ${plan.updatedAt}, ${encoded})`,
    ).pipe(
      Effect.asVoid,
      Effect.mapError(error => storageFailure({ message: error.message })),
    )

  const touch = (id: string, at: number) =>
    sql`UPDATE plans SET updated_at = ${at} WHERE id = ${id}`.pipe(
      Effect.asVoid,
      Effect.mapError(error => storageFailure({ message: error.message })),
    )

  const remove = (id: string) =>
    sql`DELETE FROM plans WHERE id = ${id}`.pipe(
      Effect.asVoid,
      Effect.mapError(error => storageFailure({ message: error.message })),
    )

  return { byId, latest, list, matching, starterOf, insert, touch, remove }
}
