/**
 * Measures SQLite read latency on a ~12 MiB working set (larger than SQLite's 2 MiB default page cache, smaller than
 * the 16 MiB `-16000` cache) using `@notrecode/storage`'s `SqlitePlatform.node`.
 *
 *   node verification/bench/hot-paths/sqlite-pragmas.ts [rows=12000] [workingSet=6000]
 *
 * JSON line, no timing assertion. Run under `/usr/bin/time -l` on macOS to record `peak memory footprint`.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Stdio } from 'effect'
import { SqlClient } from 'effect/sql'
import { SqlitePlatform } from '../../../packages/storage/src/platform-sqlite.ts'

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

const round2 = (value: number) => Math.round(value * 100) / 100

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const args = yield* stdio.args
  const rows = Number(args[0] ?? 12_000)
  const workingSet = Math.min(rows, Number(args[1] ?? 6_000))
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'bench-sqlite-' })
  const filename = path.join(dir, 'bench.sqlite')

  // Seed in a separate connection so the timed connection starts with a cold SQLite page cache.
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE items (
      id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      payload TEXT NOT NULL
    )`
    yield* sql`CREATE INDEX items_thread_created ON items (thread_id, created_at)`
    const pad = 'x'.repeat(1_800)
    const batch = 500
    for (let start = 0; start < rows; start += batch) {
      const end = Math.min(start + batch, rows)
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let id = start; id < end; id++) {
            const thread = `thread-${id % 200}`
            yield* sql`INSERT INTO items (id, thread_id, created_at, payload) VALUES (${id}, ${thread}, ${id}, ${`${id}:${pad}`})`
          }
        }),
      )
    }
  }).pipe(Effect.provide(SqlitePlatform.node({ filename })))

  // Reopen with cold SQLite page cache and run two passes over the same ~11 MiB working set.
  const result = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [cacheSize] = yield* sql<{ readonly cache_size: number }>`PRAGMA cache_size`
    const [pageCount] = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`

    const runPass = Effect.gen(function* () {
      const samples: Array<number> = []
      const startAll = performance.now()
      for (let i = 0; i < workingSet; i++) {
        const id = (i * 199) % workingSet
        const start = performance.now()
        yield* sql`SELECT id, payload FROM items WHERE id = ${id}`
        samples.push(performance.now() - start)
      }

      return { totalMs: round2(performance.now() - startAll), medianUs: round2(median(samples) * 1000) }
    })

    const pass1 = yield* runPass
    const pass2 = yield* runPass
    const info = yield* fs.stat(filename)

    return {
      rows,
      workingSet,
      dbMiB: round2(Number(info.size) / (1024 * 1024)),
      pages: pageCount?.page_count ?? null,
      cacheSize: cacheSize?.cache_size ?? null,
      pass1TotalMs: pass1.totalMs,
      pass2TotalMs: pass2.totalMs,
      pass2MedianUs: pass2.medianUs,
    }
  }).pipe(Effect.provide(SqlitePlatform.node({ filename })))

  console.log(JSON.stringify(result))
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

Effect.runPromise(program)
