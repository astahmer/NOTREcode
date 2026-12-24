import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeStore, migrations } from '../src/store.ts'

describe('the groups the inbox badges count', () => {
  // 2026-12-24: grouping 9,644 active rows of a busy inbox sorted them and read each one, for every badge drawn.
  it.effect('come from an index in their own order: no row read, nothing sorted', () =>
    Effect.gen(function* () {
      yield* migrate({ plugin: 'inbox', migrations })
      const sql = yield* SqlClient.SqlClient
      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text' && typeof value === 'string') statements.push(value)
            attribute(key, value)
          }
          return span
        },
      })
      for (const installation of [null, 'laptop']) {
        const filter = { participant: { id: 'alice', kind: 'human', installation }, status: 'all', now: 1 } as const
        assert.deepStrictEqual(yield* makeStore({ sql }).pendingGroups(filter).pipe(Effect.provideService(Tracer.Tracer, recording)), [])
        const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statements.at(-1) ?? ''}`, ['alice', installation, 1, 1])
        assert.deepStrictEqual(
          plan.map(step => step.detail),
          ['SEARCH inbox_items USING COVERING INDEX inbox_items_pending (installation=? AND participant_id=?)'],
        )
      }
    }).pipe(Effect.provide(Layer.fresh(SqlitePlatform.node({ filename: ':memory:' }))), Effect.scoped),
  )
})
