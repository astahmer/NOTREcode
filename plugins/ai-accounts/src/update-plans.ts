import type { Migration } from '@notrecode/storage'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { HarnessUpdatePlan, HarnessUpdateUnavailable } from './version-update-contract.ts'

export const updatePlanMigrations: ReadonlyArray<Migration> = [
  {
    id: '002-ai-accounts-harness-plans',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE ai_harness_update_plans (
          plan_id TEXT PRIMARY KEY,
          target_version TEXT,
          plan TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )`,
      ),
    ),
  },
]

const Row = Schema.Struct({
  plan_id: Schema.String,
  target_version: Schema.NullOr(Schema.String),
  plan: Schema.String,
  created_at: Schema.Number,
  expires_at: Schema.Number,
})

const decodePlan = Schema.decodeUnknownEffect(Schema.fromJsonString(HarnessUpdatePlan))

export interface StoredPlan {
  readonly plan: HarnessUpdatePlan
  /** The version the person chose for the whole plan, when they chose one instead of the registry's latest. */
  readonly targetVersion: string | null
}

const storeFailure = (what: string) => () =>
  new HarnessUpdateUnavailable({
    message: `could not ${what} in the agent CLI update plan table`,
    hint: 'Check that the NOTREcode database is writable and migrated (notre doctor), then preview the update again.',
  })

/**
 * Approved harness update plans, in the installation database: previewing runs in one `notre` process and the update in
 * the next, so an approval that lived only in memory would make every CLI run refusable. A row keeps the exact plan the
 * person approved — its target fingerprints, versions and expiry included — and never an executable path to trust.
 */
export const makeUpdatePlans = (sql: SqlClient.SqlClient) => {
  const keep = (entry: StoredPlan) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* sql`DELETE FROM ai_harness_update_plans WHERE expires_at <= ${now}`
      // Bounded: an expired approval is not worth keeping, and the newest eight finish what a person started.
      yield* sql`DELETE FROM ai_harness_update_plans WHERE plan_id NOT IN (
        SELECT plan_id FROM ai_harness_update_plans ORDER BY created_at DESC LIMIT 8
      )`
      yield* sql`INSERT OR REPLACE INTO ai_harness_update_plans (plan_id, target_version, plan, created_at, expires_at)
        VALUES (${entry.plan.planId}, ${entry.targetVersion}, ${JSON.stringify(entry.plan)}, ${entry.plan.createdAt}, ${entry.plan.expiresAt})`
    }).pipe(Effect.asVoid, Effect.mapError(storeFailure('keep the update plan')))

  const get = (planId: string) =>
    Effect.gen(function* () {
      const found = yield* sql`SELECT plan_id, target_version, plan, created_at, expires_at FROM ai_harness_update_plans WHERE plan_id = ${planId}`
      const [first] = found
      if (first === undefined) return Option.none<StoredPlan>()
      const row = yield* Schema.decodeUnknownEffect(Row)(first)
      // A row written by an older version fails here instead of being acted on with fields this version cannot read.
      const plan = yield* decodePlan(row.plan)

      return Option.some<StoredPlan>({ plan, targetVersion: row.target_version })
    }).pipe(Effect.mapError(storeFailure('read the update plan')))

  return { keep, get }
}

export type UpdatePlans = ReturnType<typeof makeUpdatePlans>
