import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeTracingPlugin } from '@notrecode/tracing/plugin'
import { memoryUsageStore } from '@notrecode/usage/store'
import { healthPlugin } from '../src/health-plugin.ts'
import { healthReport } from '../src/health-contracts.ts'

describe('tracing health reporting', () => {
  it.effect('never traces health.report, so a failing store cannot report its own failure in a loop', () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.flatMap(makeKernel([makeTracingPlugin({ store: {} }), healthPlugin()]), kernel =>
          kernel.invoke(healthReport, {
            source: 'tracing.store',
            problem: 'spans could not be written to the local trace store',
            hint: 'Check that the SQLite database under NOTRECODE_HOME is writable.',
          }),
        ),
      )
      const sql = yield* SqlClient.SqlClient
      const [row] = yield* sql<{ readonly traced: number }>`SELECT COUNT(*) AS traced FROM trace_spans WHERE operation_id = 'health.report'`
      assert.strictEqual(row?.traced, 0)
    }).pipe(Effect.provide(Layer.mergeAll(memoryUsageStore, SqliteClient.layer({ filename: ':memory:' })))),
  )
})
