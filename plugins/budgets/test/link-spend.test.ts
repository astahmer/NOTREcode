import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeStore } from '../src/store.ts'

// 2026-12-24: `run_id` had no index, so every start of a run read all 59,200 rows of spending, 36 ms each on a busy server.
describe('the place of a run in its tree', () => {
  it.live('finds the spending of that run by index, not by reading every row', () =>
    Effect.gen(function* () {
      const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-budgets-link-' })
      yield* Effect.gen(function* () {
        const statements: Array<string> = []
        const recording = Tracer.make({
          span: span => {
            const native = new Tracer.NativeSpan(span)
            const attribute = native.attribute.bind(native)
            native.attribute = (key, value) => {
              if (key === 'db.query.text' && typeof value === 'string' && value.startsWith('UPDATE budget_spend')) statements.push(value)
              attribute(key, value)
            }
            return native
          },
        })
        const store = yield* makeStore
        yield* store
          .putLink({ runId: 'child', rootRun: 'root', parentRun: 'root', triggerId: null, createdAt: 1 })
          .pipe(Effect.provideService(Tracer.Tracer, recording))
        const [statement] = statements
        assert.isString(statement)

        const sql = yield* SqlClient.SqlClient
        const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement ?? ''}`, ['root', null, 'child', 'child'])
        const steps = plan.map(row => row.detail)
        assert.notInclude(steps, 'SCAN budget_spend')
        assert.include(steps, 'SEARCH budget_spend USING INDEX budget_spend_run (run_id=?)')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: `${home}/budgets.sqlite` })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
