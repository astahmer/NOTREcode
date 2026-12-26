import { Kernel } from '@notrecode/kernel/kernel-service'
import { type UsageCorrection, usageCopyRows, usageCorrectCopies } from '@notrecode/runtime-contracts/usage'
import { type Migration, transaction } from '@notrecode/storage'
import { Clock, type Duration, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { UsageCheck } from './usage-check.ts'
import { CallAmounts, WrongCall } from './usage-contracts.ts'
import { UsageHours } from './usage-hours.ts'
import { UsageQuiet, type QuietTimes } from './usage-quiet.ts'

/**
 * Gives the calls `UsageCheck` proves wrong the amounts they should have, and can give them their old ones back.
 *
 * One call is one transaction: its old amounts leave its hour, `usage_corrections` keeps them, the call is stored again under
 * its own id, so the trigger of `usage_hours` adds the new ones, and `usage.correctCopies` lets the other plugins correct what
 * they keep of it. If any of these cannot be done, none is. A corrected call is no longer wrong, so a stopped run needs no
 * place to go on from: the next one finds what is left.
 *
 * The call stays: it was made, and only its amounts were wrong.
 */

const migrations: ReadonlyArray<Migration> = [
  {
    id: '025_usage_corrections',
    run: UsageHours.runStatements([
      // `old` and `new` are the columns that changed, as JSON: every other column of the call stays, so `old` is all a way back needs.
      `CREATE TABLE usage_corrections (
        call INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        thread TEXT NOT NULL,
        fault TEXT NOT NULL,
        proof TEXT NOT NULL,
        corrected_at INTEGER NOT NULL,
        old TEXT NOT NULL,
        new TEXT NOT NULL
      )`,
      'CREATE INDEX usage_corrections_at ON usage_corrections (at)',
    ]),
  },
]

/** The columns a correction changes. */
const Changed = Schema.Struct({
  input_tokens: Schema.Number,
  output_tokens: Schema.Number,
  cached_tokens: Schema.Number,
  cache_write_tokens: Schema.Number,
  cost_micros: Schema.Number,
  reasoning_tokens: Schema.Number,
  cache_misses: Schema.NullOr(Schema.String),
})
type Changed = typeof Changed.Type
const changedNames = ['input_tokens', 'output_tokens', 'cached_tokens', 'cache_write_tokens', 'cost_micros', 'reasoning_tokens', 'cache_misses'] as const

const decodeStored = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...Changed.fields,
    id: Schema.Number,
    at: Schema.Number,
    run_id: Schema.NullOr(Schema.String),
    participant: Schema.String,
    model: Schema.String,
  }),
)
const decodeKept = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      at: Schema.Number,
      thread: Schema.String,
      fault: WrongCall.fields.fault,
      proof: Schema.String,
      old: Schema.fromJsonString(Changed),
      new: Schema.fromJsonString(Changed),
    }),
  ),
)

const amountsOf = (row: Changed): CallAmounts => ({
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  cachedTokens: row.cached_tokens,
  cacheWriteTokens: row.cache_write_tokens,
  costMicros: row.cost_micros,
})
const amountNames = ['inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'costMicros'] as const
const same = (left: CallAmounts, right: CallAmounts) => amountNames.every(name => left[name] === right[name])
const sumOf = (all: ReadonlyArray<CallAmounts>): CallAmounts => {
  const sum = (name: (typeof amountNames)[number]) => all.reduce((total, amounts) => total + amounts[name], 0)

  return {
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cachedTokens: sum('cachedTokens'),
    cacheWriteTokens: sum('cacheWriteTokens'),
    costMicros: sum('costMicros'),
  }
}

/** One call to change. */
interface Change {
  readonly id: number
  readonly at: number
  readonly thread: string
  readonly fault: WrongCall['fault']
  readonly proof: string
  readonly from: CallAmounts
  readonly to: CallAmounts
  /** Its kept columns, when it gets those back. */
  readonly kept?: { readonly old: Changed; readonly new: Changed }
}

/** Why a call stays as it is: thrown out of its transaction, which undoes the part already done. */
// audit-justified error-hint: `run` catches it and lists the call among those left, with its reason
class CallStays extends Schema.TaggedError<CallStays>()('CallStays', { reason: Schema.String }) {}

/** A call of an archived month is in a file that never changes: correcting the table would make the two differ. */
const isArchived = `SELECT 1 FROM usage_archive_segments WHERE day = strftime('%Y-%m-%d', ? / 1000, 'unixepoch') AND last_id >= ? LIMIT 1`

const callColumns = Object.entries(UsageHours.callAmounts)
/** Takes a stored call's amounts off the row of its hour that holds them; an hour added up in steps can have several. */
const leaveHour = `WITH spent AS (SELECT at - at % 3600000 AS hour, ${UsageHours.keyColumns.join(', ')}, ${callColumns
  .map(([column, amount]) => `${amount} AS less_${column}`)
  .join(', ')} FROM usage_entries WHERE id = ?)
  UPDATE usage_hours SET ${callColumns.map(([column]) => `${column} = usage_hours.${column} - spent.less_${column}`).join(', ')} FROM spent
  WHERE usage_hours.rowid = (SELECT kept.rowid FROM usage_hours AS kept, spent WHERE kept.at = spent.hour
    AND ${UsageHours.keyColumns.map(column => `kept.${column} IS spent.${column}`).join(' AND ')}
    AND ${callColumns.map(([column]) => `kept.${column} >= spent.less_${column}`).join(' AND ')} LIMIT 1)
  RETURNING usage_hours.rowid AS row`

/** Changes one call and everything made from it, or fails and changes nothing. */
const changeCall = (change: Change) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const kernel = yield* Kernel
    const [found] = yield* sql`SELECT * FROM usage_entries WHERE id = ${change.id}`
    if (found === undefined) return yield* new CallStays({ reason: 'it is no longer stored' })
    const stored = yield* decodeStored(found)
    const expected = change.kept
    const asExpected = expected === undefined ? same(amountsOf(stored), change.from) : changedNames.every(name => stored[name] === expected.new[name])
    if (!asExpected || stored.at !== change.at) return yield* new CallStays({ reason: 'it changed since it was listed' })
    if ((yield* sql.unsafe(isArchived, [change.at, change.id])).length > 0)
      return yield* new CallStays({ reason: 'it is in the usage archive, which never changes' })
    if ((yield* sql`SELECT 1 FROM usage_hours_fill WHERE hour = ${Math.floor(change.at / 3_600_000)}`).length > 0)
      return yield* new CallStays({ reason: 'its hour is not added up yet: run it again later' })

    const old: Changed = {
      input_tokens: stored.input_tokens,
      output_tokens: stored.output_tokens,
      cached_tokens: stored.cached_tokens,
      cache_write_tokens: stored.cache_write_tokens,
      cost_micros: stored.cost_micros,
      reasoning_tokens: stored.reasoning_tokens,
      cache_misses: stored.cache_misses,
    }
    const next: Changed = expected?.old ?? {
      input_tokens: change.to.inputTokens,
      output_tokens: change.to.outputTokens,
      cached_tokens: change.to.cachedTokens,
      cache_write_tokens: change.to.cacheWriteTokens,
      cost_micros: change.to.costMicros,
      reasoning_tokens: Math.min(stored.reasoning_tokens, change.to.outputTokens),
      // What caused the misses was told for the whole total.
      cache_misses: null,
    }
    if ((yield* sql.unsafe(leaveHour, [change.id])).length !== 1) return yield* new CallStays({ reason: 'the sums of its hour do not hold it' })
    if (expected === undefined)
      yield* sql`INSERT INTO usage_corrections (call, at, thread, fault, proof, corrected_at, old, new) VALUES (${change.id}, ${change.at}, ${change.thread},
        ${change.fault}, ${change.proof}, ${yield* Clock.currentTimeMillis}, ${JSON.stringify(old)}, ${JSON.stringify(next)})`
    else yield* sql`DELETE FROM usage_corrections WHERE call = ${change.id}`
    yield* sql`DELETE FROM usage_entries WHERE id = ${change.id}`
    yield* sql`INSERT INTO usage_entries ${sql.insert({ ...found, ...next })}`
    const copied = (amounts: CallAmounts) => ({ inputTokens: amounts.inputTokens, outputTokens: amounts.outputTokens, costMicros: amounts.costMicros })
    yield* kernel.invoke(usageCorrectCopies, {
      id: change.id,
      at: change.at,
      run: stored.run_id,
      thread: change.thread,
      participant: stored.participant,
      model: stored.model,
      from: copied(change.from),
      to: copied(change.to),
    } satisfies UsageCorrection)
  }).pipe(transaction)

/** The most rows other plugins may search through for every call that changes. */
const maxCopyRows = 10_000

class CopiesTooMany extends Schema.TaggedError<CopiesTooMany>()('CopiesTooMany', { rows: Schema.Number, hint: Schema.String }) {
  override get message() {
    return `every call would search ${this.rows} backlog receipts, more than the ${maxCopyRows} allowed`
  }
}

const copyRows = Effect.gen(function* () {
  const kernel = yield* Kernel
  const { rows } = yield* kernel.invoke(usageCopyRows, {})
  if (rows > maxCopyRows)
    return yield* new CopiesTooMany({
      rows,
      hint: 'Nothing changed, and running it again stops here too: `backlog_receipts` needs an index on the thread first.',
    })

  return rows
})

/** The proven calls of the days, which ones are left out, and what the search cost. */
const provenCalls = Effect.fnUntraced(function* (options: CorrectOptions) {
  const { wrong, unread, longestHoldMs } = yield* UsageCheck.run({ days: options.days, pause: options.pause })
  const calls = wrong.flatMap(({ id, at, thread, fault, certainty, proof, recorded, should }): ReadonlyArray<Change> =>
    certainty === 'proven' && should !== null && !same(recorded, should) ? [{ id, at, thread, fault, proof, from: recorded, to: should }] : [],
  )

  return { calls, unread, unsure: wrong.filter(({ certainty }) => certainty !== 'proven').length, longestHoldMs }
})

/** The corrected calls of the days, turned round. */
const correctedCalls = Effect.fnUntraced(function* (options: CorrectOptions) {
  const sql = yield* SqlClient.SqlClient
  const { from, to } = UsageCheck.periodOf(options.days)
  const kept = yield* decodeKept(
    yield* sql`SELECT call AS id, at, thread, fault, proof, old, new FROM usage_corrections WHERE at >= ${from} AND at < ${to} ORDER BY at, call`,
  )
  const calls = kept.map(({ id, at, thread, fault, proof, ...columns }): Change => ({
    id,
    at,
    thread,
    fault,
    proof,
    from: amountsOf(columns.new),
    to: amountsOf(columns.old),
    kept: columns,
  }))

  return { calls, unread: [], unsure: 0, longestHoldMs: 0 }
})

interface CorrectOptions {
  readonly days: string
  readonly pause: Duration.Input
}

const run = Effect.fn('usage correct')(function* (
  options: CorrectOptions & {
    readonly apply: boolean
    readonly putBack: boolean
    /** Tells whoever shows this thread's figures that they moved. */
    readonly changed: (thread: string) => Effect.Effect<unknown>
  },
) {
  const searched = yield* copyRows
  const { calls, unread, unsure, longestHoldMs } = yield* options.putBack ? correctedCalls(options) : provenCalls(options)
  const times: QuietTimes = { longestHoldMs, longestWaitMs: 0 }
  const done: Array<Change> = []
  const left: Array<{ readonly id: number; readonly reason: string }> = []
  const quiet = { pause: options.pause, times }
  let stopped = false
  const changeAll = Effect.gen(function* () {
    yield* UsageQuiet.quietSecond(quiet)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one call at a time: the server answers in the pauses
    for (const change of calls) {
      stopped = UsageQuiet.tooLong(times)
      if (stopped) break
      yield* Effect.uninterruptible(
        UsageQuiet.step(times, changeCall(change)).pipe(
          Effect.andThen(Effect.sync(() => done.push(change))),
          Effect.andThen(options.changed(change.thread)),
          Effect.catch(error => Effect.sync(() => left.push({ id: change.id, reason: reasonOf(error) }))),
        ),
      )
      yield* UsageQuiet.giveWay(quiet)
    }
  })
  if (options.apply && calls.length > 0)
    yield* changeAll.pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          Effect.logInfo(
            `usage: ${done.length} of ${calls.length} call(s) of ${options.days} ${options.putBack ? 'have their old amounts again' : 'corrected'}; ${UsageQuiet.told(times)}`,
          ),
        ),
      ),
    )
  yield* Effect.annotateCurrentSpan({
    'usage.correct.calls': calls.length,
    'usage.correct.changed': done.length,
    'usage.correct.longestHoldMs': times.longestHoldMs,
  })
  const counted = options.apply ? done : calls

  return {
    days: options.days,
    dryRun: !options.apply,
    putBack: options.putBack,
    calls: calls.map(({ kept: _, ...call }) => call),
    changed: done.length,
    left,
    stopped,
    copyRows: searched,
    unsure,
    unread,
    before: sumOf(counted.map(({ from }) => from)),
    after: sumOf(counted.map(({ to }) => to)),
    longestHoldMs: Math.ceil(times.longestHoldMs),
  }
})

const reasonOf = (error: { readonly _tag: string; readonly message: string }) =>
  'reason' in error && typeof error.reason === 'string' ? error.reason : error.message

/** The correction of stored calls that count spending a second time, and the way back from it. */
export class UsageCorrect {
  static readonly migrations = migrations
  static readonly run = run
}
