import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeStore, migrations } from '../src/store.ts'

describe('the fires a stop interrupted', () => {
  // 2026-12-24: a busy server read every fire it had kept at each start, 538 ms, and found none.
  it.effect('are found at a start without reading the fires that ended', () =>
    Effect.gen(function* () {
      yield* migrate({ plugin: 'triggers', migrations })
      const store = yield* makeStore
      const sql = yield* SqlClient.SqlClient
      const fire = (id: string, outcome: string) =>
        sql`INSERT INTO trigger_fires (id, trigger_id, trigger_name, at, outcome, reason, dedup_key, event, result, depth)
          VALUES (${id}, 't1', 'digest', 1000, ${outcome}, 'test', NULL, 'null', NULL, 0)`
      yield* fire('went', 'fired')
      yield* fire('broke', 'failed')
      yield* fire('cut', 'firing')

      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text') statements.push(String(value))
            attribute(key, value)
          }
          return span
        },
      })
      yield* store.abandonFiring.pipe(Effect.provideService(Tracer.Tracer, recording))
      const outcomes = yield* sql<{ readonly id: string; readonly outcome: string }>`SELECT id, outcome FROM trigger_fires ORDER BY id`
      assert.deepStrictEqual(
        outcomes.map(row => `${row.id} ${row.outcome}`),
        ['broke failed', 'cut failed', 'went fired'],
      )

      const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statements[0] ?? ''}`)
      assert.deepStrictEqual(
        plan.map(step => step.detail),
        ['SCAN trigger_fires USING INDEX trigger_fires_going'],
      )
    }).pipe(Effect.provide(Layer.fresh(SqlitePlatform.node({ filename: ':memory:' }))), Effect.scoped),
  )
})
