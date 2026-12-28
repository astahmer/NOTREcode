import { type RouteTarget } from '@notrecode/models/picker-contracts'
import { migrate, type Migration } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { PlanError } from './shared.ts'

/**
 * The plugin's own record that a person chose a plan model, for one thread or for new threads. A mark kept in settings
 * from before this plugin is not enough to spend a person's plan: a turn needs this record too.
 */
const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-chatgpt-plan-choices',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE IF NOT EXISTS chatgpt_plan_choices (target TEXT PRIMARY KEY, model TEXT NOT NULL, chosen_by TEXT NOT NULL)`),
    ),
  },
]

/** A plan model and the person who chose it. */
const Choice = Schema.Struct({ model: Schema.String, by: Schema.String })
type Choice = typeof Choice.Type
const Rows = Schema.Array(Choice)

const keyOf = (target: RouteTarget) => (target._tag === 'Installation' ? 'installation' : `thread:${target.thread}`)

const unread = () =>
  new PlanError({
    reason: 'not-stored',
    message: 'Whether a person chose this ChatGPT plan model could not be read, so nothing was sent.',
    hint: 'Send the message again. If it keeps failing, check the database with `notre doctor`.',
  })

const unsaved = () =>
  new PlanError({
    reason: 'not-stored',
    message: 'The choice of this ChatGPT plan model could not be kept.',
    hint: 'Choose the model again in the model picker.',
  })

export const makeChoices = Effect.fn('chatgpt-plan choices')(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'chatgpt-plan', migrations })

  return {
    /** The choice a person made for the target; none when nobody did. A failed read fails, never "none". */
    read: (target: RouteTarget) =>
      sql`SELECT model, chosen_by AS by FROM chatgpt_plan_choices WHERE target = ${keyOf(target)}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Rows)),
        Effect.map(rows => Option.fromNullishOr(rows[0])),
        Effect.mapError(unread),
      ),
    keep: (target: RouteTarget, { model, by }: Choice) =>
      sql`INSERT INTO chatgpt_plan_choices (target, model, chosen_by) VALUES (${keyOf(target)}, ${model}, ${by}) ON CONFLICT (target) DO UPDATE SET model = excluded.model, chosen_by = excluded.chosen_by`.pipe(
        Effect.asVoid,
        Effect.mapError(unsaved),
      ),
    drop: (target: RouteTarget) => sql`DELETE FROM chatgpt_plan_choices WHERE target = ${keyOf(target)}`.pipe(Effect.asVoid, Effect.mapError(unsaved)),
  }
})
export type Choices = Effect.Success<ReturnType<typeof makeChoices>>
