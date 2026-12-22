import { contribute } from '@notrecode/kernel/contribution'
import { type Participant } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { type Migration, migrate } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import { healthActivity } from './activity.ts'
import { HealthEntry, healthDismiss, healthList, healthReport, type HealthReportInput, HealthStoreError } from './health-contracts.ts'
import { publishHealthFinding } from './notification.ts'
import { healthSettingsSection } from './ui-metadata.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001_health_entries',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE health_entries (
        key TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        problem TEXT NOT NULL,
        hint TEXT NOT NULL,
        state TEXT NOT NULL,
        count INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        last_error TEXT,
        notified_at INTEGER
      )`
      yield* sql`CREATE INDEX health_entries_last_at ON health_entries (last_at)`
    }),
  },
]

export interface HealthOptions {
  /** Failures in one streak before the inbox gets one notification. Default 3; 0 never notifies. */
  readonly notifyAfter?: number
  /** Who the notification goes to. Default the local human (`local`). */
  readonly participant?: Participant
  /** Rows kept; the oldest beyond it are dropped. Default 500. */
  readonly maxEntries?: number
}

const Row = Schema.Struct({
  key: Schema.String,
  source: Schema.String,
  problem: Schema.String,
  hint: Schema.String,
  state: Schema.String,
  count: Schema.Int,
  firstAt: Schema.Int,
  lastAt: Schema.Int,
  lastError: Schema.NullOr(Schema.String),
  notifiedAt: Schema.NullOr(Schema.Int),
})

const decodeEntry = Schema.decodeUnknownEffect(HealthEntry)

const toStoreError = (error: { readonly message: string }) => new HealthStoreError({ reason: `health store query failed: ${error.message}` })

const keyOf = (input: { readonly source: string; readonly problem: string }) => `${input.source}|${input.problem}`

/**
 * `health.report`, `health.list` and `health.dismiss` over SQLite (gap P-3, no silent failures). A report folds into one
 * row per `source` + `problem`; the `notifyAfter`-th failure in a streak publishes one neutral `health.finding`, which a
 * notification center stores when one is loaded and nothing consumes when none is.
 */
export const healthPlugin = (options: HealthOptions = {}) => {
  const notifyAfter = Math.max(0, options.notifyAfter ?? 3)
  const maxEntries = Math.max(1, options.maxEntries ?? 500)
  const participant = options.participant ?? { id: 'local', kind: 'human' }
  return definePlugin({
    id: 'health',
    version: '1.0.0',
    operations: [healthReport, healthList, healthDismiss],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'observability-health', migrations })
      const columns = sql`key, source, problem, hint, state, count, first_at AS "firstAt", last_at AS "lastAt", last_error AS "lastError", notified_at AS "notifiedAt"`
      const findOne = SqlSchema.findAll({ Request: Schema.String, Result: Row, execute: key => sql`SELECT ${columns} FROM health_entries WHERE key = ${key}` })
      const toEntry = (row: typeof Row.Type) => decodeEntry(row).pipe(Effect.mapError(error => toStoreError(error)))

      const notify = (entry: HealthEntry, windowed: boolean) =>
        Effect.gen(function* () {
          // A windowed check reports a measured condition: its title is the problem and its detail is the measurement.
          const title = windowed ? `${entry.source}: ${entry.problem}` : `${entry.source} keeps failing (${entry.count}×)`
          const detail = windowed && entry.lastError !== null ? `${entry.lastError}\n\n` : ''
          // One neutral event: a center stores it if one is loaded, and nothing happens when it is not.
          const receipt = yield* publishHealthFinding({
            participant: participant.id,
            key: entry.key,
            count: entry.count,
            windowed,
            title,
            body: `${windowed ? '' : `${entry.problem}\n\n`}${detail}${entry.hint}\n\nSee every background failure with \`notre health list\`.`,
          })

          return receipt._tag === 'Accepted'
        }).pipe(
          // The notification is best effort: the entry stays in health.list either way.
          Effect.catchCause(cause =>
            Effect.as(Effect.logWarning(`health: the inbox notification for ${entry.key} failed; health.list still shows it`, cause), false),
          ),
        )

      const report = (input: HealthReportInput) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          const key = keyOf(input)
          const recovered = input.status === 'recovered'
          const [existing] = yield* findOne(key)
          if (existing === undefined && recovered) {
            return {
              entry: {
                key,
                source: input.source,
                problem: input.problem,
                hint: input.hint,
                state: 'recovered' as const,
                count: 0,
                firstAt: at,
                lastAt: at,
                lastError: null,
                notifiedAt: null,
              },
              notified: false,
            }
          }
          const streak = existing !== undefined && existing.state === 'failing'
          const next = {
            key,
            source: input.source,
            problem: input.problem,
            hint: input.hint,
            state: recovered ? 'recovered' : 'failing',
            count: recovered ? (existing?.count ?? 0) : streak ? (existing?.count ?? 0) + 1 : 1,
            firstAt: streak || recovered ? (existing?.firstAt ?? at) : at,
            lastAt: at,
            lastError: recovered ? (existing?.lastError ?? null) : (input.error ?? null),
            notifiedAt: streak || recovered ? (existing?.notifiedAt ?? null) : null,
          }
          yield* sql`INSERT INTO health_entries (key, source, problem, hint, state, count, first_at, last_at, last_error, notified_at)
            VALUES (${next.key}, ${next.source}, ${next.problem}, ${next.hint}, ${next.state}, ${next.count}, ${next.firstAt}, ${next.lastAt}, ${next.lastError}, ${next.notifiedAt})
            ON CONFLICT (key) DO UPDATE SET source = excluded.source, problem = excluded.problem, hint = excluded.hint, state = excluded.state,
              count = excluded.count, first_at = excluded.first_at, last_at = excluded.last_at, last_error = excluded.last_error, notified_at = excluded.notified_at`
          yield* sql`DELETE FROM health_entries WHERE key NOT IN (SELECT key FROM health_entries ORDER BY last_at DESC LIMIT ${maxEntries})`
          const entry = yield* toEntry(next)
          const every = input.notifyEveryMillis
          const due =
            every === undefined ? entry.count >= notifyAfter && entry.notifiedAt === null : entry.notifiedAt === null || at - entry.notifiedAt >= every
          if (recovered || notifyAfter === 0 || !due) return { entry, notified: false }
          const notified = yield* notify(entry, every !== undefined)
          if (!notified) return { entry, notified }
          yield* sql`UPDATE health_entries SET notified_at = ${at} WHERE key = ${key}`

          return { entry: { ...entry, notifiedAt: at }, notified }
        }).pipe(Effect.mapError(error => (error._tag === 'HealthStoreError' ? error : toStoreError(error))))

      const list = SqlSchema.findAll({
        Request: Schema.Struct({ source: Schema.NullOr(Schema.String), includeRecovered: Schema.Boolean, limit: Schema.Int }),
        Result: Row,
        execute: query =>
          sql`SELECT ${columns} FROM health_entries
            WHERE (${query.source} IS NULL OR source = ${query.source}) AND (${query.includeRecovered ? 1 : 0} = 1 OR state = 'failing')
            ORDER BY last_at DESC, key LIMIT ${query.limit}`,
      })

      return [
        contribute(healthReport).impl({ name: 'store', run: report }),
        contribute(healthList).impl({
          name: 'store',
          run: input =>
            list({ source: input.source ?? null, includeRecovered: input.includeRecovered ?? false, limit: input.limit ?? 100 }).pipe(
              Effect.mapError(toStoreError),
              Effect.flatMap(rows => Effect.forEach(rows, toEntry)),
              Effect.map(entries => ({ entries })),
            ),
        }),
        contribute(healthDismiss).impl({
          name: 'store',
          run: input =>
            sql`DELETE FROM health_entries WHERE key = ${input.key} RETURNING key`.pipe(
              Effect.map(rows => ({ removed: rows.length > 0 })),
              Effect.mapError(toStoreError),
            ),
        }),
        ...healthActivity,
        contributeUi({ plugin: 'health', entries: [healthSettingsSection] }),
      ]
    }),
  })
}
