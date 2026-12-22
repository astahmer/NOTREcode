/**
 * What persisting a burst of decisions costs.
 *
 *   node verification/bench/perf-hunt/decisions-write.ts [decisions=2000]
 *
 * Records `decisions` verdicts through the SQLite decision ring on a temp file (the shape of a run whose guards decide
 * every call), closes the layer so the writer flushes, and prints the milliseconds and the rows that landed. Each row
 * used to be its own autocommit transaction plus a retention delete per batch; one transaction per drained batch is the
 * fix. JSON line, no timing assertion.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { Verdict } from '@notrecode/kernel/contribution'
import { DecisionLog } from '@notrecode/kernel/explain'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { sqlDecisionRing } from '../../../plugins/decisions/src/decisions-sql.ts'

const decisions = Number(process.argv[2] ?? 2000)

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-decisions-bench-' }), 'decisions.sqlite')
  // Migrate and warm the connection first, so the measurement is the writes alone.
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Layer.build(sqlDecisionRing({ capacity: 256 }).pipe(Layer.provide(SqliteClient.layer({ filename }))))
    }),
  )
  const start = performance.now()
  yield* Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* Layer.build(sqlDecisionRing({ capacity: 256 }).pipe(Layer.provide(SqliteClient.layer({ filename }))))
      const log = yield* DecisionLog.pipe(Effect.provide(writer))
      for (let index = 0; index < decisions; index++)
        log.record({ operationId: `op-${index % 7}`, contribution: 'verification/bench/guard', verdict: Verdict.deny('bench'), correlationId: `c${index}` })
    }),
  )
  const elapsed = performance.now() - start
  const rows = yield* Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provide(yield* Layer.build(SqliteClient.layer({ filename }))))
      return yield* sql.unsafe<ReadonlyArray<{ total: number }>>('SELECT COUNT(*) AS total FROM decisions')
    }),
  )

  return { decisions, rowsPersisted: rows[0]?.total ?? 0, ms: Math.round(elapsed), msPerThousand: Math.round((elapsed / decisions) * 1_000_000) / 1_000 }
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

Effect.runPromise(program).then(result => console.log(JSON.stringify(result)))
