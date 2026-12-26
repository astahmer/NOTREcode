import { Clock, Effect, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Migration, transaction } from '@notrecode/storage'
import { readColdSegment, writeColdSegment } from '@notrecode/storage/cold-segments'
import { UsageCorrect } from './usage-correct.ts'
import { UsageHours } from './usage-hours.ts'
import { UsageRefill } from './usage-refill.ts'
import { UsageThreadSums } from './usage-thread-sums.ts'
import { UsageTurns } from './usage-turns.ts'

/**
 * Growth control for `usage_entries`: old calls are written to verified zstd segments under the archive directory and
 * recorded in `usage_archive_segments`, so `restoreUsage` can put any month back. `pruneArchivedUsage` then deletes the
 * calls a verified segment holds; every report still counts them, from the sums `usage_hours` keeps of each hour.
 * `usage_hourly` holds the hours archived before the sums kept thread and participant; nothing is added to it any more.
 */
export const usageArchiveMigrations: ReadonlyArray<Migration> = [
  {
    id: '011_usage_daily',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Keys are NOT NULL ('' for a call without one) so an upsert can find the day's row: NULLs never conflict.
      yield* sql`CREATE TABLE usage_daily (
        day TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        account TEXT NOT NULL,
        project TEXT NOT NULL,
        purpose TEXT NOT NULL,
        outcome TEXT NOT NULL,
        source TEXT NOT NULL,
        calls INTEGER NOT NULL,
        model_calls INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        cost_micros INTEGER NOT NULL,
        estimated_calls INTEGER NOT NULL,
        timed_calls INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        duration_max_ms INTEGER NOT NULL,
        ttft_calls INTEGER NOT NULL,
        ttft_ms INTEGER NOT NULL,
        ttft_max_ms INTEGER NOT NULL,
        PRIMARY KEY (day, provider, model, account, project, purpose, outcome, source)
      ) WITHOUT ROWID`
      yield* sql`CREATE TABLE usage_archive_segments (
        file TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        first_id INTEGER NOT NULL,
        last_id INTEGER NOT NULL,
        rows INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        archived_at INTEGER NOT NULL,
        pruned_at INTEGER,
        restored_at INTEGER
      )`
      yield* sql`CREATE INDEX usage_archive_segments_day ON usage_archive_segments (day, last_id)`
    }),
  },
  {
    // An hour of day is a report grouping, so a pruned day keeps its calls' hours: a daily rollup put them all at midnight.
    id: '012_usage_hourly',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE usage_hourly (
        hour TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        account TEXT NOT NULL,
        project TEXT NOT NULL,
        purpose TEXT NOT NULL,
        outcome TEXT NOT NULL,
        source TEXT NOT NULL,
        calls INTEGER NOT NULL,
        model_calls INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        cost_micros INTEGER NOT NULL,
        estimated_calls INTEGER NOT NULL,
        timed_calls INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        duration_max_ms INTEGER NOT NULL,
        ttft_calls INTEGER NOT NULL,
        ttft_ms INTEGER NOT NULL,
        ttft_max_ms INTEGER NOT NULL,
        PRIMARY KEY (hour, provider, model, account, project, purpose, outcome, source)
      ) WITHOUT ROWID`
      // A day rolled up before this migration keeps its totals at midnight: its hours are gone unless its month is restored.
      yield* sql`INSERT INTO usage_hourly SELECT day || 'T00:00', provider, model, account, project, purpose, outcome, source, calls, model_calls,
        input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens, cost_micros, estimated_calls, timed_calls, duration_ms,
        duration_max_ms, ttft_calls, ttft_ms, ttft_max_ms FROM usage_daily`
      yield* sql`DROP TABLE usage_daily`
    }),
  },
  {
    // `usage_hourly` keeps no thread or participant, so an archived call was gone from the Overview and from both reports.
    // Plain rows, not a key over every column: that key held each value twice, and a NULL thread cannot be part of one.
    id: '019_usage_archived_hours',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE usage_archived_hours (
        at INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        participant TEXT NOT NULL,
        thread TEXT,
        account TEXT,
        project TEXT,
        purpose TEXT,
        outcome TEXT NOT NULL,
        source TEXT,
        calls INTEGER NOT NULL,
        model_calls INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        cost_micros INTEGER NOT NULL,
        estimated_calls INTEGER NOT NULL,
        timed_calls INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        ttft_calls INTEGER NOT NULL,
        ttft_ms INTEGER NOT NULL,
        decode_ms INTEGER NOT NULL,
        decode_tokens INTEGER NOT NULL,
        missed_new_text INTEGER NOT NULL,
        missed_compaction INTEGER NOT NULL,
        missed_expired INTEGER NOT NULL,
        missed_rewritten INTEGER NOT NULL,
        missed_first_call INTEGER NOT NULL,
        missed_switched INTEGER NOT NULL,
        missed_unclassified INTEGER NOT NULL
      )`
      yield* sql`CREATE INDEX usage_archived_hours_at ON usage_archived_hours (at)`
      yield* sql`CREATE INDEX usage_archived_hours_thread ON usage_archived_hours (thread)`
    }),
  },
  ...UsageHours.migrations,
  ...UsageThreadSums.migrations,
  ...UsageTurns.migrations,
  ...UsageRefill.migrations,
  ...UsageCorrect.migrations,
]

/** One `usage_entries` row exactly as stored, column names included, so a restore writes back what was archived. */
const ArchivedEntry = Schema.Struct({
  id: Schema.Number,
  provider: Schema.String,
  model: Schema.String,
  participant: Schema.String,
  thread: Schema.NullOr(Schema.String),
  input_tokens: Schema.Number,
  output_tokens: Schema.Number,
  cached_tokens: Schema.Number,
  cache_write_tokens: Schema.Number,
  reasoning_tokens: Schema.Number,
  model_calls: Schema.Number,
  cost_micros: Schema.Number,
  measured: Schema.Number,
  at: Schema.Number,
  account: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  purpose: Schema.NullOr(Schema.String),
  outcome: Schema.String,
  duration_ms: Schema.NullOr(Schema.Number),
  ttft_ms: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
  source_id: Schema.NullOr(Schema.String),
  /** Absent from a segment archived before the column existed. */
  cache_misses: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  output_ms: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})

const archivedColumns = Object.keys(ArchivedEntry.fields).join(', ')
const decodeEntries = Schema.decodeUnknownEffect(Schema.Array(ArchivedEntry))
const ArchivedLine = Schema.fromJsonString(ArchivedEntry)
const encodeLine = Schema.encodeEffect(ArchivedLine)
const decodeLine = Schema.decodeUnknownEffect(ArchivedLine)

const DayRow = Schema.Struct({ day: Schema.String, rows: Schema.Number, after: Schema.Number })
const decodeDays = Schema.decodeUnknownEffect(Schema.Array(DayRow))
const SegmentRow = Schema.Struct({ file: Schema.String, rows: Schema.Number, sha256: Schema.String })
const decodeSegments = Schema.decodeUnknownEffect(Schema.Array(SegmentRow))
const decodeDaySegments = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ ...SegmentRow.fields, day: Schema.String })))
const CountRow = Schema.Struct({ count: Schema.Number })
const decodeCount = Schema.decodeUnknownEffect(Schema.Array(CountRow))

/** A day's calls changed between the segment and its ledger row: nothing of that day was recorded, the next pass retries it. */
// audit-justified error-hint: control flow inside one archive pass; the transaction rolls back and the next pass retries the day
class UsageArchiveMoved extends Schema.TaggedError<UsageArchiveMoved>()('UsageArchiveMoved', { day: Schema.String }) {}

const dayMs = 86_400_000
const restoreBatch = 500
const pruneBatch = 500

/** The start of the UTC day `olderThanDays` before `now`: calls before it are old, so a day is archived whole. */
const cutoffOf = (options: { readonly olderThanDays: number; readonly now: number }) => {
  const then = options.now - options.olderThanDays * dayMs

  return then - (then % dayMs)
}

/** A UTC `YYYY-MM-DD`'s first millisecond. */
const dayStartOf = (day: string) => Date.parse(`${day}T00:00:00.000Z`)

/** What an archive pass would take: each old day with calls not archived yet, and how many. */
interface UsageArchivePlan {
  readonly cutoff: number
  readonly days: ReadonlyArray<{ readonly day: string; readonly rows: number }>
  readonly rows: number
}

const pendingDays = Effect.fn('usage archive pending days')(function* (cutoff: number) {
  const sql = yield* SqlClient.SqlClient
  const day = sql.literal(`strftime('%Y-%m-%d', at / 1000, 'unixepoch')`)
  // `after` is the last id an earlier pass archived for the day: an import can add calls to a day already archived.
  const rows = yield* sql`SELECT day, COUNT(*) AS "rows", after
    FROM (SELECT ${day} AS day, id, COALESCE((SELECT MAX(last_id) FROM usage_archive_segments s WHERE s.day = ${day}), 0) AS after
      FROM usage_entries WHERE at < ${cutoff})
    WHERE id > after
    GROUP BY day ORDER BY day`

  return yield* decodeDays(rows)
})

/** The dry run: what `archiveUsage` would archive with this window, writing nothing. */
export const planUsageArchive = Effect.fn('usage archive plan')(function* (options: { readonly olderThanDays: number; readonly now: number }) {
  const cutoff = cutoffOf(options)
  const days = yield* pendingDays(cutoff)

  return {
    cutoff,
    days: days.map(day => ({ day: day.day, rows: day.rows })),
    rows: days.reduce((sum, day) => sum + day.rows, 0),
  } satisfies UsageArchivePlan
})

/**
 * Archives every old day's calls not archived yet, one day at a time: the segment is written and verified first, then its
 * ledger row is recorded, after checking the day still holds exactly the archived calls. The calls stay in
 * `usage_entries`, and their sums have been in `usage_hours` since each was stored.
 */
export const archiveUsage = Effect.fn('usage archive')(function* (options: {
  readonly olderThanDays: number
  readonly now: number
  readonly directory: string
}) {
  const sql = yield* SqlClient.SqlClient
  const path = yield* Path.Path
  const days = yield* pendingDays(cutoffOf(options))
  const archived: Array<{ readonly day: string; readonly rows: number; readonly file: string }> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one day at a time keeps one day in memory and each transaction short
  for (const day of days) {
    const start = dayStartOf(day.day)
    const window = sql`at >= ${start} AND at < ${start + dayMs} AND id > ${day.after}`
    const entries = yield* decodeEntries(yield* sql`SELECT ${sql.literal(archivedColumns)} FROM usage_entries WHERE ${window} ORDER BY id`)
    const first = entries[0]
    const last = entries.at(-1)
    if (first === undefined || last === undefined) continue
    const segment = yield* writeColdSegment({
      directory: path.join(options.directory, day.day.slice(0, 7)),
      name: day.day,
      lines: yield* Effect.forEach(entries, entry => encodeLine(entry)),
    })
    const file = path.relative(options.directory, segment.file)
    const archivedAt = yield* Clock.currentTimeMillis
    const recorded = yield* transaction(
      Effect.gen(function* () {
        const [taken] = yield* decodeCount(yield* sql`SELECT COALESCE(MAX(last_id), 0) AS "count" FROM usage_archive_segments WHERE day = ${day.day}`)
        // Another pass archived this day since it was listed: its segment already holds these calls.
        if ((taken?.count ?? 0) !== day.after) return false
        const held = sql`at >= ${start} AND at < ${start + dayMs} AND id > ${day.after} AND id <= ${last.id}`
        const [count] = yield* decodeCount(yield* sql`SELECT COUNT(*) AS "count" FROM usage_entries WHERE ${held}`)
        if (count?.count !== entries.length) return yield* new UsageArchiveMoved({ day: day.day })
        yield* sql`INSERT INTO usage_archive_segments (file, day, first_id, last_id, rows, sha256, bytes, archived_at)
          VALUES (${file}, ${day.day}, ${first.id}, ${last.id}, ${segment.rows}, ${segment.sha256}, ${segment.bytes}, ${archivedAt})`

        return true
      }),
    )
    if (recorded) archived.push({ day: day.day, rows: segment.rows, file })
  }

  return archived
})

/**
 * Puts a month's archived calls back into `usage_entries` under their own ids, in short transactions; a call still there
 * is left as is. Their hours keep them counted, and a later pass does not archive them again. A day archived before the hours
 * kept its threads is counted again from its calls.
 */
export const restoreUsage = Effect.fn('usage restore')(function* (options: { readonly month: string; readonly directory: string }) {
  const sql = yield* SqlClient.SqlClient
  const path = yield* Path.Path
  const segments = yield* decodeDaySegments(
    yield* sql`SELECT file, day, rows, sha256 FROM usage_archive_segments WHERE day >= ${`${options.month}-01`} AND day <= ${`${options.month}-31`} ORDER BY day, first_id`,
  )
  const restoredAt = yield* Clock.currentTimeMillis
  let rows = 0
  let restored = 0
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one segment at a time bounds memory
  for (const segment of segments) {
    const lines = yield* readColdSegment({ ...segment, file: path.join(options.directory, segment.file) })
    const entries = yield* Effect.forEach(lines, line => decodeLine(line))
    rows += entries.length
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- short transactions, one after the other, so a restore never holds the write lock long
    for (let index = 0; index < entries.length; index += restoreBatch) {
      const batch = entries.slice(index, index + restoreBatch)
      restored += yield* transaction(
        Effect.map(
          Effect.forEach(batch, entry => sql`INSERT OR IGNORE INTO usage_entries ${sql.insert(entry)} RETURNING 1`),
          inserted => inserted.reduce((sum, row) => sum + row.length, 0),
        ),
      )
    }
    yield* sql`UPDATE usage_archive_segments SET restored_at = ${restoredAt} WHERE file = ${segment.file}`
  }

  const unnamed = yield* sql<{ readonly day: string }>`SELECT DISTINCT substr(hour, 1, 10) AS "day" FROM usage_hourly
    WHERE hour >= ${`${options.month}-01`} AND hour < ${`${options.month}-32`}`
  const days = new Set(segments.map(segment => segment.day))
  yield* Effect.forEach(
    unnamed.filter(({ day }) => days.has(day)),
    ({ day }) => UsageHours.recountDay(day),
    { discard: true },
  )

  return { segments: segments.length, rows, restored }
})

/**
 * The archived, not yet pruned, not restored segments: what the next prune deletes the calls of. A day with an hour whose
 * sums are not made yet keeps its calls until a later pass: they are all that counts it.
 */
export const prunableUsageSegments = Effect.fn('usage prunable segments')(function* () {
  const sql = yield* SqlClient.SqlClient
  return yield* decodeSegments(
    yield* sql`SELECT file, rows, sha256 FROM usage_archive_segments WHERE pruned_at IS NULL AND restored_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM usage_hours_fill
        WHERE hour >= CAST(strftime('%s', day) AS INTEGER) / 3600 AND hour < CAST(strftime('%s', day) AS INTEGER) / 3600 + 24)
      ORDER BY day, first_id`,
  )
})

/**
 * Deletes the calls each archived, not yet pruned, not restored segment holds, after reading the segment back and
 * verifying it: in transactions of {@link pruneBatch} ids, so a prune never holds the write lock long. Then the ledger
 * marks the segment pruned, and reports read its day from `usage_hours`.
 */
export const pruneArchivedUsage = Effect.fn('usage prune')(function* (options: { readonly directory: string }) {
  const sql = yield* SqlClient.SqlClient
  const path = yield* Path.Path
  const segments = yield* prunableUsageSegments()
  let deleted = 0
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one verified segment at a time bounds memory
  for (const segment of segments) {
    const lines = yield* readColdSegment({ ...segment, file: path.join(options.directory, segment.file) })
    const ids = (yield* Effect.forEach(lines, line => decodeLine(line))).map(entry => entry.id)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- short transactions, one after the other, so a prune never holds the write lock long
    for (let index = 0; index < ids.length; index += pruneBatch) {
      const removed = yield* transaction(sql`DELETE FROM usage_entries WHERE ${sql.in('id', ids.slice(index, index + pruneBatch))} RETURNING 1`)
      deleted += removed.length
    }
    yield* sql`UPDATE usage_archive_segments SET pruned_at = ${yield* Clock.currentTimeMillis} WHERE file = ${segment.file}`
  }

  return { segments: segments.length, deleted }
})
