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

describe('a usage report filtered by one thread', () => {
  it.effect('reads that thread through its index, not the whole table', () =>
    Effect.gen(function* () {
      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text' && typeof value === 'string' && value.includes('FROM usage_entries')) statements.push(value)
            attribute(key, value)
          }
          return span
        },
      })
      const store = yield* UsageStore
      yield* store.report({ groupBy: 'thread', thread: 'th-1' }).pipe(Effect.provideService(Tracer.Tracer, recording))
      const [statement] = statements
      assert.isString(statement)
      const sql = yield* SqlClient.SqlClient
      const parameters = Array.from({ length: (statement ?? '').split('?').length - 1 }, () => 'th-1')
      const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, parameters)
      assert.isTrue(
        plan.some(step => step.detail.startsWith('SEARCH usage_entries USING') && step.detail.includes('(thread=?')),
        plan.map(step => step.detail).join('\n'),
      )
    }).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, sqlite))),
  )
})
