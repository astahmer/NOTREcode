import { type Duration, Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Fragment } from 'effect/sql/Statement'
import { type Migration, transaction } from '@notrecode/storage'
import type { CacheMisses } from '@notrecode/runtime-contracts/usage'
import { UsageQuiet, type QuietTimes } from './usage-quiet.ts'

/**
 * `usage_hours`: what the calls of one hour add up to, one row for each provider, model, participant, thread, account,
 * project, purpose, outcome and source they share. A trigger adds each call as it is stored, so a view over a month reads
 * its hours and not its calls, and an archived call stays counted after it was deleted.
 *
 * The hours stored before this table did are listed in `usage_hours_fill` until `buildHours` has added them up, after the start
 * and while the server is quiet. A listed hour is not in the sums yet: its calls answer for it, the trigger leaves it alone,
 * and its calls are not deleted.
 *
 * A stored call never changes but for its account, which the rename of `ai-accounts` rewrites in every table, this one too; the trigger
 * `usage_hours_sealed` refuses any other change, which would leave the sums behind.
 */

const missed = (cause: keyof CacheMisses) => `COALESCE(json_extract(cache_misses, '$.${cause}'), 0)`

/** What one `usage_entries` row adds to each sum of its hour. */
const callAmounts = {
  calls: '1',
  model_calls: 'model_calls',
  input_tokens: 'input_tokens',
  output_tokens: 'output_tokens',
  cached_tokens: 'cached_tokens',
  cache_write_tokens: 'cache_write_tokens',
  reasoning_tokens: 'reasoning_tokens',
  cost_micros: 'cost_micros',
  estimated_calls: '1 - measured',
  timed_calls: 'CASE WHEN duration_ms IS NULL THEN 0 ELSE 1 END',
  duration_ms: 'COALESCE(duration_ms, 0)',
  ttft_calls: 'CASE WHEN ttft_ms IS NULL THEN 0 ELSE 1 END',
  ttft_ms: 'COALESCE(ttft_ms, 0)',
  // The same time and tokens the memory store folds: how long the model wrote, tools left out, and what it wrote in that time.
  output_ms: 'CASE WHEN output_tokens > 0 THEN COALESCE(output_ms, 0) ELSE 0 END',
  timed_output_tokens: 'CASE WHEN output_ms IS NULL THEN 0 ELSE output_tokens END',
  missed_new_text: missed('newText'),
  missed_compaction: missed('compaction'),
  missed_expired: missed('expired'),
  missed_rewritten: missed('rewritten'),
  missed_first_call: missed('firstCall'),
  missed_switched: missed('switched'),
  // A call whose recorder named no cause counts its misses as unclassified.
  missed_unclassified: `CASE WHEN cache_misses IS NOT NULL THEN ${missed('unclassified')}
    WHEN input_tokens > cached_tokens THEN input_tokens - cached_tokens ELSE 0 END`,
} as const

type HourSum = keyof typeof callAmounts
/** The sums a view reads, by the name it reads each one under. */
export type SummedAs = Readonly<Record<string, HourSum>>

/** The sums over stored calls, and the same ones over the kept hours. */
const callSums = (names: SummedAs) =>
  Object.entries(names)
    .map(([name, column]) => `COALESCE(SUM(${callAmounts[column]}), 0) AS "${name}"`)
    .join(', ')
const hourSums = (names: SummedAs) =>
  Object.entries(names)
    .map(([name, column]) => `COALESCE(SUM(${column}), 0) AS "${name}"`)
    .join(', ')

const sumColumns = Object.keys(callAmounts).join(', ')
/**
 * Two older sums of `usage_hours` and `usage_thread_sums`, whose times held the tools too. No figure is made from them, and a new
 * row holds 0 there. They are kept because the calls of an archived hour are gone, so nothing could make them again; what must
 * be known before they are dropped is `^dbdecms4` in `plans/work/db-space.md`.
 */
const unreadSums = ['decode_ms', 'decode_tokens']
const unreadColumns = unreadSums.join(', ')
const unreadZeros = unreadSums.map(() => '0').join(', ')
const keyColumns = ['provider', 'model', 'participant', 'thread', 'account', 'project', 'purpose', 'outcome', 'source'] as const
const keys = keyColumns.join(', ')
/** The columns the sums are made of, account aside. */
const summedColumns = [
  ...keyColumns.filter(column => column !== 'account'),
  'at',
  'model_calls',
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'cache_write_tokens',
  'reasoning_tokens',
  'cost_micros',
  'measured',
  'duration_ms',
  'ttft_ms',
  'output_ms',
  'cache_misses',
]

const hourOf = 'at - at % 3600000'

/** Adds up the stored calls `where` picks, into rows for hours that have none yet. */
const countCalls = (where: string) => `INSERT INTO usage_hours (at, ${keys}, ${sumColumns}, ${unreadColumns})
  SELECT ${hourOf}, ${keys}, ${Object.values(callAmounts)
    .map(amount => `SUM(${amount})`)
    .join(', ')}, ${unreadZeros}
  FROM usage_entries WHERE ${where} GROUP BY ${hourOf}, ${keys}`

/** An amount as the trigger reads it from the call being stored. */
const ofNew = (amount: string) => amount.replaceAll(new RegExp(`\\b(?:${summedColumns.join('|')})\\b`, 'gu'), column => `NEW.${column}`)

/** A restored call was counted before it was archived: the archive of its day names the last id it holds. */
const notArchived = `NEW.id > COALESCE((SELECT MAX(last_id) FROM usage_archive_segments WHERE day = strftime('%Y-%m-%d', NEW.at / 1000, 'unixepoch')), 0)`

const countNewCalls = (when: string) => `CREATE TRIGGER usage_hours_counted AFTER INSERT ON usage_entries WHEN ${when} BEGIN
    UPDATE usage_hours SET ${Object.entries(callAmounts)
      .map(([column, amount]) => `${column} = ${column} + ${ofNew(amount)}`)
      .join(', ')}
      WHERE rowid = (SELECT rowid FROM usage_hours WHERE at = NEW.at - NEW.at % 3600000 AND ${keyColumns.map(column => `${column} IS NEW.${column}`).join(' AND ')} LIMIT 1);
    INSERT INTO usage_hours (at, ${keys}, ${sumColumns}, ${unreadColumns})
      SELECT NEW.at - NEW.at % 3600000, ${keyColumns.map(column => `NEW.${column}`).join(', ')}, ${Object.values(callAmounts).map(ofNew).join(', ')}, ${unreadZeros} WHERE changes() = 0;
  END`

/** The days whose calls were all deleted after they were archived, and not restored: only their hours are left. */
const prunedDays = 'SELECT day FROM usage_archive_segments GROUP BY day HAVING COUNT(pruned_at) = COUNT(*) AND COUNT(restored_at) = 0'

const runStatements = (statements: ReadonlyArray<string>) =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.forEach(statements, statement => sql.unsafe(statement), { discard: true }))

/** The days with fewer calls stored than were archived: the hours are all that knows the others. A stopped delete leaves such a day too. */
const daysWithCallsGone = `SELECT day FROM (SELECT day, SUM(rows) AS archived, MAX(last_id) AS last, CAST(strftime('%s', day) AS INTEGER) * 1000 AS start
    FROM usage_archive_segments GROUP BY day) AS days
  WHERE archived > (SELECT COUNT(*) FROM usage_entries WHERE at >= days.start AND at < days.start + 86400000 AND +id <= days.last)`

const usageHoursMigrations: ReadonlyArray<Migration> = [
  // Until here the hours held archived calls only, and every view of the last 30 days added up its calls one by one: up to
  // 3.3 s of the server's one thread. A start only lists the hours to add up; adding them up here took it 4.4 s.
  {
    id: '020_usage_hours',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const gone = yield* sql.unsafe<{ readonly day: string }>(daysWithCallsGone)
      const days = gone.map(({ day }) => `'${day}'`).join(', ')
      yield* runStatements([
        'ALTER TABLE usage_archived_hours RENAME TO usage_hours',
        'DROP INDEX usage_archived_hours_at',
        'DROP INDEX usage_archived_hours_thread',
        'CREATE INDEX usage_hours_at ON usage_hours (at)',
        'CREATE INDEX usage_hours_thread_at ON usage_hours (thread, at)',
        // The sums per thread of 2026-12-24: a thread's hours answer the same question.
        ...['added', 'removed', 'changed'].map(name => `DROP TRIGGER IF EXISTS usage_thread_totals_${name}`),
        'DROP TABLE IF EXISTS usage_thread_totals',
        'DROP TABLE IF EXISTS usage_thread_totals_fill',
        // An archived day that still has its calls is counted from them again.
        `DELETE FROM usage_hourly WHERE substr(hour, 1, 10) NOT IN (${days})`,
        `DELETE FROM usage_hours WHERE strftime('%Y-%m-%d', at / 1000, 'unixepoch') NOT IN (${days})`,
        // `counted` is the last id already added up, in an hour with more calls than one step takes.
        'CREATE TABLE usage_hours_fill (hour INTEGER PRIMARY KEY, counted INTEGER NOT NULL DEFAULT 0)',
        // Every hour from the first call to the last, with calls or not: looking up which have some read 700 cold pages, 0.1 to 0.2 s.
        `INSERT INTO usage_hours_fill (hour)
          WITH RECURSIVE hours (hour, last) AS (
            SELECT (SELECT MIN(at) FROM usage_entries) / 3600000, (SELECT MAX(at) FROM usage_entries) / 3600000
            UNION ALL
            SELECT hour + 1, last FROM hours WHERE hour < last
          )
          SELECT hour FROM hours WHERE hour IS NOT NULL AND strftime('%Y-%m-%d', hour * 3600, 'unixepoch') NOT IN (${days})`,
      ])
    }),
  },
]

/** Both triggers name every summed column, so they are made after the last change of those (`UsageThreadSums.migrations`). */
const triggers = [
  countNewCalls(`${notArchived} AND NOT EXISTS (SELECT 1 FROM usage_hours_fill WHERE hour = NEW.at / 3600000)`),
  `CREATE TRIGGER usage_hours_sealed BEFORE UPDATE OF ${summedColumns.join(', ')} ON usage_entries
    BEGIN SELECT RAISE(ABORT, 'a stored call is summed in usage_hours: change both, or only its account'); END`,
]

/** How many calls one step of the build adds up: about 6 ms of an Apple M4. */
const builtPerStep = 500

/**
 * Adds up the next calls of the newest listed hour, in one transaction with its place in the list, so a stop between two
 * steps loses nothing and counts nothing twice. A call stored meanwhile has a higher id and is still to come. Answers
 * whether an hour was finished, or `undefined` when none is listed.
 */
const buildStep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const [next] = yield* sql<{ readonly hour: number; readonly counted: number }>`SELECT hour, counted FROM usage_hours_fill ORDER BY hour DESC LIMIT 1`
  if (next === undefined) return undefined
  const start = next.hour * 3_600_000
  // `+id` keeps the read on the hour's index: along the ids it would go through every later call.
  const left = `at >= ${start} AND at < ${start + 3_600_000} AND +id > ${next.counted}`
  const [taken] = yield* sql<{ readonly calls: number; readonly last: number | null }>`SELECT COUNT(*) AS "calls", MAX(id) AS "last"
    FROM (SELECT id FROM usage_entries WHERE ${sql.literal(left)} ORDER BY id LIMIT ${builtPerStep})`
  if (next.counted === 0 && (taken?.last ?? null) === null) {
    // Nothing was stored in this hour: the list goes on at the last one before it that has a call.
    yield* sql`DELETE FROM usage_hours_fill WHERE hour > COALESCE((SELECT MAX(at) FROM usage_entries WHERE at < ${start}), -1) / 3600000`
    return false
  }
  const last = taken?.last ?? next.counted
  yield* sql.unsafe(countCalls(`${left} AND +id <= ${last}`))
  if (taken?.calls === builtPerStep) {
    yield* sql`UPDATE usage_hours_fill SET counted = ${last} WHERE hour = ${next.hour}`
    return false
  }
  if (next.counted > 0) {
    // The steps of a long hour left a row each for the same names: one row takes their place, with what an earlier build kept in the unread sums.
    const [newest] = yield* sql<{ readonly row: number | null }>`SELECT MAX(rowid) AS "row" FROM usage_hours WHERE at = ${start}`
    yield* sql.unsafe(`INSERT INTO usage_hours (at, ${keys}, ${sumColumns}, ${unreadColumns}) SELECT at, ${keys}, ${[...Object.keys(callAmounts), ...unreadSums]
      .map(column => `SUM(${column})`)
      .join(', ')}
      FROM usage_hours WHERE at = ${start} GROUP BY at, ${keys}`)
    yield* sql`DELETE FROM usage_hours WHERE at = ${start} AND rowid <= ${newest?.row ?? 0}`
  }
  yield* sql`DELETE FROM usage_hours_fill WHERE hour = ${next.hour}`

  return true
}).pipe(transaction)

const hoursLeft = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const [left] = yield* sql<{ readonly hours: number }>`SELECT COUNT(*) AS "hours" FROM usage_hours_fill`

  return left?.hours ?? 0
})

/** Adds up every listed hour, the newest first: a person looks at this week before last month. Stopped, the next one goes on. */
const buildHours = Effect.fn('usage hours build')(function* (options: { readonly pause: Duration.Input }) {
  const times: QuietTimes = { longestHoldMs: 0, longestWaitMs: 0 }
  const listed = yield* hoursLeft
  if (listed === 0) return { hours: 0, ...times }
  let hours = 0
  const buildAll = Effect.gen(function* () {
    yield* UsageQuiet.quietSecond({ ...options, times })
    let finished: boolean | undefined = false
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the pauses between steps are the point: the server answers in them
    while (finished !== undefined) {
      finished = yield* Effect.uninterruptible(UsageQuiet.step(times, buildStep))
      if (finished === true) hours++
      yield* UsageQuiet.giveWay({ ...options, times })
    }
  })
  yield* buildAll.pipe(Effect.ensuring(Effect.suspend(() => Effect.logInfo(`usage: ${hours} hour(s) of stored calls added up; ${UsageQuiet.told(times)}`))))
  yield* Effect.annotateCurrentSpan({ 'usage.hours.built': hours, 'usage.hours.longestHoldMs': times.longestHoldMs })

  return { hours, ...times }
})

/** Counts a day again from its calls, which are all stored: what a restore does for a day archived without its threads. */
const recountDay = (day: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const start = Date.parse(`${day}T00:00:00.000Z`)
    const range = `at >= ${start} AND at < ${start + 86_400_000}`
    yield* sql`DELETE FROM usage_hourly WHERE substr(hour, 1, 10) = ${day}`
    yield* sql.unsafe(`DELETE FROM usage_hours WHERE ${range}`)
    yield* sql.unsafe(countCalls(range))
    yield* sql`DELETE FROM usage_hours_fill WHERE hour >= ${start / 3_600_000} AND hour < ${start / 3_600_000 + 24}`
  }).pipe(transaction)

const hourMs = 3_600_000
/** A whole hour later than any call: what a period with no end reads to. */
const endOfTime = 2_500_000_000 * hourMs

/** `[from, to)` in milliseconds. */
interface UsagePeriod {
  readonly from: number
  readonly to: number
}

/**
 * The parts of a period, in order: whole hours, read from their sums, and hours that `from`, `to` or one of `cuts` goes
 * through or that are not `counted` yet, read from their calls.
 */
const partsOf = (options: {
  readonly from?: number | undefined
  readonly to?: number | undefined
  readonly cuts?: ReadonlyArray<number> | undefined
  /** The starts of the hours of this period whose sums are still to be made. */
  readonly uncounted: ReadonlyArray<number>
}) => {
  const from = options.from ?? 0
  const to = options.to ?? endOfTime
  const cut = [from, to, ...(options.cuts ?? [])].filter(at => at >= from && at <= to && at % hourMs !== 0).map(at => at - (at % hourMs))
  const split = new Set([...cut, ...options.uncounted])
  const parts: Array<UsagePeriod & { readonly whole: boolean }> = []
  const add = (part: UsagePeriod, whole: boolean) => {
    const last = parts.at(-1)
    if (part.from >= part.to) return
    if (last !== undefined && last.whole === whole) parts[parts.length - 1] = { from: last.from, to: part.to, whole }
    else parts.push({ ...part, whole })
  }
  let next = from
  for (const hour of [...split].toSorted((left, right) => left - right)) {
    add({ from: next, to: Math.max(hour, next) }, true)
    next = Math.min(hour + hourMs, to)
    add({ from: Math.max(hour, from), to: next }, false)
  }
  add({ from: next, to }, true)

  return parts
}

const dayMs = 24 * hourMs

/** How many rows one statement of a long read goes through: a few milliseconds of the server's one thread. */
const stepRows = 4000

/** The hours of a day whose calls are gone. */
const ofPrunedDay = `at - at % ${dayMs} IN (SELECT CAST(strftime('%s', day) AS INTEGER) * 1000 FROM (${prunedDays}))`

/**
 * The hours archived before the sums kept thread and participant, under the columns of `usage_hours`: both are unknown,
 * and so is what caused a cache miss.
 */
const unnamedHours = `SELECT hour, CAST(strftime('%s', hour) AS INTEGER) * 1000 AS at, provider, model, NULL AS participant, NULL AS thread,
    NULLIF(account, '') AS account, NULLIF(project, '') AS project, purpose, outcome, NULLIF(source, '') AS source, calls, model_calls, input_tokens, output_tokens,
    cached_tokens, cache_write_tokens, reasoning_tokens, cost_micros, estimated_calls, timed_calls, duration_ms, ttft_calls, ttft_ms,
    0 AS output_ms, 0 AS timed_output_tokens, 0 AS missed_new_text, 0 AS missed_compaction, 0 AS missed_expired, 0 AS missed_rewritten,
    0 AS missed_first_call, 0 AS missed_switched,
    CASE WHEN input_tokens > cached_tokens THEN input_tokens - cached_tokens ELSE 0 END AS missed_unclassified
  FROM usage_hourly`

const ofThread = (sql: SqlClient.SqlClient, thread: string | undefined) => (thread === undefined ? [] : [sql`thread = ${thread}`])
const within = (sql: SqlClient.SqlClient, { from, to }: UsagePeriod) => [sql`at >= ${from}`, sql`at < ${to}`]

/**
 * Reads a period of a table in order, about {@link stepRows} rows in one `ask`, and lets the server answer its other
 * requests in between: a person's year of calls takes a while, and never holds anyone else up.
 */
const inSteps = Effect.fnUntraced(function* <E, R>(
  options: UsagePeriod & { readonly table: 'usage_entries' | 'usage_hours'; readonly thread?: string | undefined },
  ask: (step: UsagePeriod) => Effect.Effect<void, E, R>,
) {
  const sql = yield* SqlClient.SqlClient
  let from = options.from
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one step after the other is the point: each one starts where the last ended
  while (from < options.to) {
    const [next] = yield* sql<{ readonly at: number }>`SELECT at FROM ${sql.literal(options.table)}
      WHERE ${sql.and([...ofThread(sql, options.thread), ...within(sql, { from, to: options.to })])} ORDER BY at LIMIT 1 OFFSET ${stepRows}`
    const to = next === undefined ? options.to : Math.max(next.at, from + 1)
    yield* ask({ from, to })
    yield* Effect.yieldNow
    from = to
  }
})

/** Calls one statement adds up: single ones, or the kept sums of whole hours. */
export interface SummedCalls {
  readonly from: Fragment
  readonly where: Fragment
  /** The named sums, as `SELECT` columns. */
  readonly sums: (names: SummedAs) => Fragment
  /** How many calls one row stands for. */
  readonly calls: Fragment
}

/**
 * Asks `ask` about every call of a period, a step at a time: whole hours by their sums, and an hour that `from`, `to` or a
 * cut goes through, or whose sums are not made yet, by its calls. An archived hour has no calls left, so it counts whole where it starts.
 */
const eachCall = Effect.fnUntraced(function* <E, R>(
  options: {
    readonly from?: number | undefined
    readonly to?: number | undefined
    readonly cuts?: ReadonlyArray<number> | undefined
    readonly thread?: string | undefined
    /** Reads every hour by its calls: for a question the sums cannot answer. */
    readonly single?: boolean | undefined
    /** Collect the sources for one bounded window before ranking across them. */
    readonly together?: boolean
    /** Which archived calls count: all of them, those that kept their thread and participant, or none. */
    readonly archived: 'all' | 'named' | 'none'
  },
  ask: (calls: SummedCalls) => Effect.Effect<void, E, R>,
) {
  const sql = yield* SqlClient.SqlClient
  const { thread, archived } = options
  const visit: typeof inSteps = (range, read) => (options.together === true ? read(range) : inSteps(range, read))
  const hours = (where: ReadonlyArray<string | Fragment>, from = 'usage_hours'): SummedCalls => ({
    from: sql.literal(from),
    where: sql.and(where),
    sums: names => sql.literal(hourSums(names)),
    calls: sql.literal('calls'),
  })
  const inHours = (period: UsagePeriod, which: ReadonlyArray<string>) =>
    visit({ ...period, table: 'usage_hours', thread }, step =>
      ask(hours([...ofThread(sql, thread), ...within(sql, step), ...which.map(each => sql.literal(each))])),
    )
  const period = { from: options.from ?? 0, to: options.to ?? endOfTime }
  // Read once: an hour the build finishes meanwhile keeps its calls, so either way of reading it is right.
  const uncounted = sql<{ readonly at: number }>`SELECT hour * 3600000 AS "at" FROM usage_hours_fill
    WHERE hour >= ${Math.floor(period.from / hourMs)} AND hour < ${Math.ceil(period.to / hourMs)}`
  const parts = options.single === true ? [{ ...period, whole: false }] : partsOf({ ...options, uncounted: (yield* uncounted).map(({ at }) => at) })
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one statement at a time holds the server for one statement
  for (const part of parts) {
    if (part.whole) {
      yield* inHours(part, archived === 'none' ? [`NOT ${ofPrunedDay}`] : [])
      continue
    }
    yield* visit({ ...part, table: 'usage_entries', thread }, step =>
      ask({
        from: sql.literal('usage_entries'),
        where: sql.and([...ofThread(sql, thread), ...within(sql, step)]),
        sums: names => sql.literal(callSums(names)),
        calls: sql.literal('1'),
      }),
    )
    if (archived !== 'none') yield* inHours(part, [ofPrunedDay])
  }
  if (archived === 'all') yield* ask(hours(within(sql, period), `(${unnamedHours}) AS unnamed`))
})

const endOfDay = (at: number | undefined) => (at === undefined ? undefined : at - (at % dayMs) + dayMs)

/**
 * The end of the last day whose calls match `where` and are gone, which a view of single calls says it starts from. The
 * newest hours are read first: nearly every question stops at them.
 */
const lastPruned = Effect.fnUntraced(function* (options: {
  readonly from?: number | undefined
  readonly to?: number | undefined
  readonly thread?: string | undefined
  readonly where: Fragment
}) {
  const sql = yield* SqlClient.SqlClient
  const from = options.from ?? 0
  const [last] = yield* sql<{ readonly day: string | null }>`SELECT MAX(day) AS "day" FROM (${sql.literal(prunedDays)})`
  let to = Math.min(options.to ?? endOfTime, endOfDay(Date.parse(last?.day ?? '1970-01-01')) ?? 0)
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one step after the other, newest first, until one holds a match
  while (from < to) {
    const read = [...ofThread(sql, options.thread), ...within(sql, { from, to })]
    const [next] = yield* sql<{ readonly at: number }>`SELECT at FROM usage_hours WHERE ${sql.and(read)} ORDER BY at DESC LIMIT 1 OFFSET ${stepRows}`
    const start = next?.at ?? from
    const [found] = yield* sql<{ readonly at: number }>`SELECT at FROM usage_hours
      WHERE ${sql.and([...read, sql`at >= ${start}`, sql.literal(ofPrunedDay), options.where])} ORDER BY at DESC LIMIT 1`
    if (found !== undefined) return endOfDay(found.at)
    if (next === undefined) return undefined
    yield* Effect.yieldNow
    to = start
  }

  return undefined
})

/** The same for the calls archived before the sums kept thread and participant, along their table's key. */
const lastUnnamed = Effect.fnUntraced(function* (options: { readonly from?: number | undefined; readonly to?: number | undefined; readonly where: Fragment }) {
  const sql = yield* SqlClient.SqlClient
  const period = within(sql, { from: options.from ?? 0, to: options.to ?? endOfTime })
  const [found] = yield* sql<{
    readonly at: number
  }>`SELECT at FROM (${sql.literal(unnamedHours)}) WHERE ${sql.and([...period, options.where])} ORDER BY hour DESC LIMIT 1`

  return endOfDay(found?.at)
})

/** The later of two such ends. */
const laterOf = (left: number | undefined, right: number | undefined) => (left === undefined || right === undefined ? (left ?? right) : Math.max(left, right))

/** The kept sums of each hour, and the reads that go through them a step at a time. */
export class UsageHours {
  static readonly sumNames: ReadonlyArray<string> = Object.keys(callAmounts)
  static readonly unreadColumns = unreadColumns
  static readonly unreadZeros = unreadZeros
  static readonly callSums = callSums
  static readonly hourSums = hourSums
  static readonly migrations = usageHoursMigrations
  static readonly triggers = triggers
  static readonly runStatements = runStatements
  static readonly recountDay = recountDay
  static readonly build = buildHours
  static readonly left = hoursLeft
  static readonly prunedDays = prunedDays
  static readonly unnamedHours = unnamedHours
  static readonly keyColumns = keyColumns
  static readonly callAmounts = callAmounts
  static readonly inSteps = inSteps
  static readonly eachCall = eachCall
  static readonly lastPruned = lastPruned
  static readonly lastUnnamed = lastUnnamed
  static readonly laterOf = laterOf
}
