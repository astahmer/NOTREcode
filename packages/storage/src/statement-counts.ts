import { Clock, Context, Effect, Tracer } from 'effect'
import type { SqlClient } from 'effect/sql'

/** What one statement did since counting began. `statement` has its lists of `?` shortened, so one query is one row. */
export interface StatementCount {
  readonly statement: string
  /** The SQL as it was first sent, for `EXPLAIN QUERY PLAN`. */
  readonly sent: string
  readonly calls: number
  /** Rows it answered, not rows it read: SQLite does not tell those here. */
  readonly rows: number
  /** Time inside SQLite. It is synchronous, so nothing else of this process ran meanwhile. */
  readonly totalMs: number
  readonly maxMs: number
  /** Calls and time per caller: the operation it ran for, else the nearest named span, else `unknown`. */
  readonly callers: ReadonlyMap<string, { readonly calls: number; readonly totalMs: number }>
}

/** What the SQLite client reports to: with no `record`, a statement pays one property read. */
export interface StatementObserver {
  record: ((sql: string, rows: number, millis: number, context: Context.Context<never>) => void) | undefined
}

/** Hears of each statement right after it ran, still in its step: the text as sent, how long it blocked, and who sent it. */
export type StatementListener = (sql: string, millis: number, caller: () => string) => void

interface Counting {
  readonly listeners: Set<StatementListener>
  readonly since: number
  readonly counts: ReadonlyMap<string, StatementCount>
  users: number
}

/** Different statements kept apart; the product has about a thousand. Later ones are counted together. */
const maxStatements = 2_000
const maxCallers = 50
const others = '(other statements)'
const otherCallers = '(others)'

/**
 * `SCAN messages`, `SCAN runs USING INDEX …`; not `SCAN CONSTANT ROW` nor a subquery's own rows. A virtual table reads
 * whole only with no constraint (`INDEX 0:`): a full-text search names its words after it, `json_each` its list.
 */
export const scanOf = (step: string) => {
  const scanned = /^SCAN (?!CONSTANT ROW|\()(.+)$/.exec(step)?.[1]
  const virtual = scanned === undefined ? null : /^(\S+) VIRTUAL TABLE INDEX (.*)$/.exec(scanned)
  if (virtual === null) return scanned
  return virtual[2] === '0:' ? virtual[1] : undefined
}

const observers = new WeakMap<SqlClient.SqlClient, StatementObserver>()
const countings = new WeakMap<SqlClient.SqlClient, Counting>()

/** `IN (?, ?, ?)` and a write of many rows send another text for every length: they are one statement here. */
const shorten = (sql: string) =>
  sql
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\?(?: ?, ?\?)+/g, '?, …')
    .replace(/(\([^()]*\?[^()]*\))(?: ?, ?\1)+/g, '$1, …')

const callerOf = (context: Context.Context<never>) => {
  let named: string | undefined
  let span: Tracer.AnySpan | undefined = Context.getOrUndefined(context, Tracer.ParentSpan)
  while (span?._tag === 'Span') {
    if (span.name.startsWith('op ')) return span.name.slice(3)
    if (named === undefined && !span.name.startsWith('sql.')) named = span.name
    span = span.parent._tag === 'Some' ? span.parent.value : undefined
  }

  return named ?? 'unknown'
}

const counter = () => {
  type Tally = { calls: number; totalMs: number }
  type Entry = Omit<StatementCount, 'callers' | 'calls' | 'rows' | 'totalMs' | 'maxMs'> & Tally & { rows: number; maxMs: number; callers: Map<string, Tally> }
  const counts = new Map<string, Entry>()
  /** The entry of each text as it was sent, so only a new text is shortened. */
  const bySent = new Map<string, Entry>()

  const entryOf = (sql: string) => {
    const known = bySent.get(sql)
    if (known !== undefined) return known
    const short = shorten(sql)
    const statement = counts.has(short) || counts.size < maxStatements ? short : others
    const entry = counts.get(statement) ?? { statement, sent: sql, calls: 0, rows: 0, totalMs: 0, maxMs: 0, callers: new Map<string, Tally>() }
    counts.set(statement, entry)
    // Texts that differ on every call must not grow it for ever; the counts themselves stay.
    if (bySent.size >= maxStatements * 2) bySent.clear()
    bySent.set(sql, entry)

    return entry
  }

  const listeners = new Set<StatementListener>()

  const record: NonNullable<StatementObserver['record']> = (sql, rows, millis, context) => {
    for (const listener of listeners) listener(sql, millis, () => callerOf(context))
    // The plans a reader asks for are not the product's work.
    if (sql.startsWith('EXPLAIN ')) return
    const entry = entryOf(sql)
    entry.calls += 1
    entry.rows += rows
    entry.totalMs += millis
    if (millis > entry.maxMs) entry.maxMs = millis
    const name = callerOf(context)
    const caller = entry.callers.has(name) || entry.callers.size < maxCallers ? name : otherCallers
    const tally = entry.callers.get(caller) ?? { calls: 0, totalMs: 0 }
    tally.calls += 1
    tally.totalMs += millis
    entry.callers.set(caller, tally)
  }

  return { counts, listeners, record }
}

/**
 * What each SQL statement of this process costs: calls, rows, time and callers, in memory and only while someone asks for
 * it. The counts end with the last user, so nothing is written and a server that does not count pays nothing.
 */
export class StatementCounts {
  /** The client that reports to `observer`; a driver without one is not counted. */
  static readonly observe = (sql: SqlClient.SqlClient, observer: StatementObserver) => {
    observers.set(sql, observer)
  }

  /** Counts until the scope closes. A second user joins the first one's counts, so a plugin reload keeps them. */
  static readonly start = (sql: SqlClient.SqlClient) =>
    Effect.acquireRelease(
      Effect.map(Clock.currentTimeMillis, since => {
        const observer = observers.get(sql)
        if (observer === undefined) return
        const running = countings.get(sql)
        if (running !== undefined) {
          running.users += 1
          return
        }
        const { counts, listeners, record } = counter()
        observer.record = record
        countings.set(sql, { since, counts, listeners, users: 1 })
      }),
      () =>
        Effect.sync(() => {
          const running = countings.get(sql)
          if (running === undefined) return
          running.users -= 1
          if (running.users > 0) return
          countings.delete(sql)
          const observer = observers.get(sql)
          if (observer !== undefined) observer.record = undefined
        }),
    )

  /** Tells `listener` of each statement until the scope closes; of none when nothing counts. */
  static readonly listen = (sql: SqlClient.SqlClient, listener: StatementListener) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listeners = countings.get(sql)?.listeners
        listeners?.add(listener)

        return listeners
      }),
      listeners => Effect.sync(() => void listeners?.delete(listener)),
    )

  /** The counts so far, `undefined` when nothing counts or the driver cannot. */
  static readonly read = (sql: SqlClient.SqlClient): { readonly since: number; readonly statements: ReadonlyArray<StatementCount> } | undefined => {
    const running = countings.get(sql)

    return running === undefined ? undefined : { since: running.since, statements: [...running.counts.values()] }
  }
}
