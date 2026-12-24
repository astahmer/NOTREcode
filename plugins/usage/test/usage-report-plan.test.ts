import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { UsageStore } from '../src/usage-store.ts'

/**
 * 2026-12-19: `usage.thread` on ae2be877 took 1.9 s cold. Its report wrapped every filter as `(? IS NULL OR thread = ?)`,
 * which the planner cannot narrow with an index, so it scanned all 721k usage entries for one thread's handful.
 */
const sqlite = SqliteClient.layer({ filename: ':memory:' })

const planOf = (groupBy: 'thread' | 'run') =>
  Effect.gen(function* () {
    const statements: Array<string> = []
    const recording = Tracer.make({
      span: options => {
        const span = new Tracer.NativeSpan(options)
        const attribute = span.attribute.bind(span)
        span.attribute = (key, value) => {
          if (key === 'db.query.text' && typeof value === 'string' && value.includes('FROM usage_')) statements.push(value)
          attribute(key, value)
        }
        return span
      },
    })
    const store = yield* UsageStore
    yield* store.report({ groupBy, thread: 'th-1' }).pipe(Effect.provideService(Tracer.Tracer, recording))
    const [statement] = statements
    assert.isString(statement)
    const sql = yield* SqlClient.SqlClient
    const parameters = Array.from({ length: (statement ?? '').split('?').length - 1 }, () => 'th-1')
    const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, parameters)

    return plan.map(step => step.detail)
  }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, sqlite)))

describe('a usage report filtered by one thread', () => {
  // What a plan's meter asks: the tokens of each run of the plan's thread.
  it.effect('grouped by run, finds its calls by the thread, not in the whole table', () =>
    Effect.gen(function* () {
      const plan = yield* planOf('run')
      assert.isTrue(
        plan.some(step => step.startsWith('SEARCH usage_entries USING') && step.includes('(thread=?')),
        plan.join('\n'),
      )
    }),
  )

  // 2026-12-24, live: summing a thread's calls took up to 1.1 s of the server's one thread. The context meter of an opening
  // thread and the thread's usage both ask for it.
  it.effect('for the whole thread, reads the one row of its kept sums and none of its calls', () =>
    Effect.gen(function* () {
      const plan = yield* planOf('thread')
      assert.deepStrictEqual(plan, ['SEARCH usage_thread_totals USING PRIMARY KEY (thread=?)'])
    }),
  )

  it.effect('keeps no index of the calls by run, which each recorded call would have to write', () =>
    Effect.gen(function* () {
      yield* UsageStore
      const sql = yield* SqlClient.SqlClient
      const indexes = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_index_list('usage_entries')`
      assert.notInclude(
        indexes.map(index => index.name),
        'usage_entries_run',
      )
    }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, sqlite))),
  )
})
