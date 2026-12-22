import { DecisionLog } from '@notrecode/kernel/explain'
import { type Migration, migrate } from '@notrecode/storage'
import { Effect, Layer, Queue, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import { DecisionEntry } from './decisions-contracts.ts'
import { DecisionRing, makeRing } from './decisions.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001_decisions',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE decisions (
        sequence INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        contribution TEXT NOT NULL,
        verdict TEXT NOT NULL,
        correlation_id TEXT NOT NULL
      )`
    }),
  },
  {
    id: '002_decisions_approved_by',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE decisions ADD COLUMN approved_by TEXT`)),
  },
]

const Row = Schema.Struct({
  sequence: Schema.Int,
  at: Schema.Int,
  operationId: Schema.String,
  contribution: Schema.String,
  verdict: Schema.String,
  correlationId: Schema.String,
  approvedBy: Schema.NullOr(Schema.String),
})

const decodeEntry = Schema.decodeUnknownEffect(DecisionEntry)

/** One verdict across the ring and the table: the same call, guard and moment. */
const identity = (entry: DecisionEntry) => `${entry.at}|${entry.correlationId}|${entry.operationId}|${entry.contribution}`
const verdictJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))

/**
 * The decision ring, also written to any `effect/sql` client so `decisions.recent` answers across processes (a one-shot
 * `notre decisions` reads what `notre serve` or the REPL recorded). The kernel's `DecisionLog.record` is synchronous, so a
 * verdict goes to the in-memory ring at once and to a queue a scoped fiber writes; closing the layer writes what is
 * left before storage closes. The table keeps the newest `capacity` rows.
 */
export const sqlDecisionRing = (options: { readonly capacity?: number } = {}) => {
  const capacity = Math.max(1, options.capacity ?? 256)
  const ring = Layer.effect(
    DecisionRing,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'observability-decisions', migrations })
      const memory = yield* makeRing(capacity)
      // Decisions waiting for their SQL write: 4096 survive a stalled database; beyond that the oldest are only in `memory`.
      const pending = yield* Queue.sliding<DecisionEntry>(4_096)
      const write = (entries: ReadonlyArray<DecisionEntry>) =>
        entries.length === 0
          ? Effect.void
          : Effect.gen(function* () {
              // One transaction for the batch: a verdict is one guarded call, and a drain can carry thousands of them.
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  for (const entry of entries)
                    yield* sql`INSERT INTO decisions (at, operation_id, contribution, verdict, correlation_id, approved_by)
                      VALUES (${entry.at}, ${entry.operationId}, ${entry.contribution}, ${JSON.stringify(entry.verdict)}, ${entry.correlationId}, ${entry.approvedBy ?? null})`
                  yield* sql`DELETE FROM decisions WHERE sequence <= (SELECT MAX(sequence) FROM decisions) - ${capacity}`
                }),
              )
            }).pipe(
              Effect.uninterruptible,
              Effect.catch(error => Effect.logWarning(`decisions were not persisted: ${error.message}. decisions.recent still lists them in this process.`)),
            )
      // Registered before the writer: finalizers run in reverse, so the writer stops first and this writes the rest.
      yield* Effect.addFinalizer(() => Effect.flatMap(Queue.clear(pending), write))
      yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.takeAll(pending), write)))

      const newest = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Row,
        execute:
          limit => sql`SELECT sequence, at, operation_id AS "operationId", contribution, verdict, correlation_id AS "correlationId", approved_by AS "approvedBy"
          FROM decisions ORDER BY sequence DESC LIMIT ${limit}`,
      })
      return {
        record: decision => {
          // The very entry the ring stored, so the read-your-writes merge recognizes it once the writer stored it too.
          const entry = memory.record(decision)
          if (entry !== undefined) Queue.offerUnsafe(pending, entry)
        },
        recordsAllowed: memory.recordsAllowed,
        allowAllowed: memory.allowAllowed,
        recent: memory.recent,
        persisted: limit => {
          const count = Math.min(limit ?? capacity, capacity)
          return newest(count).pipe(
            Effect.flatMap(rows =>
              Effect.forEach(rows.toReversed(), row =>
                Effect.flatMap(verdictJson(row.verdict), verdict => {
                  const fields = {
                    sequence: row.sequence,
                    at: row.at,
                    operationId: row.operationId,
                    contribution: row.contribution,
                    verdict,
                    correlationId: row.correlationId,
                  }
                  return decodeEntry(row.approvedBy === null ? fields : { ...fields, approvedBy: row.approvedBy })
                }),
              ),
            ),
            // Read-your-writes: this process's verdicts the writer has not stored yet come from its own ring.
            Effect.map(stored => {
              const seen = new Set(stored.map(identity))
              const last = stored.at(-1)?.sequence ?? 0
              const unwritten = memory
                .recent(count)
                .filter(entry => !seen.has(identity(entry)))
                .map((entry, index) => ({ ...entry, sequence: last + index + 1 }))
              return [...stored, ...unwritten].slice(-count)
            }),
            Effect.orElseSucceed(() => memory.recent(limit)),
          )
        },
      }
    }),
  )
  return Layer.provideMerge(
    Layer.effect(
      DecisionLog,
      Effect.map(DecisionRing, entries => ({ record: entries.record, recordsAllowed: entries.recordsAllowed })),
    ),
    ring,
  )
}
