import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Context, Effect, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { SqlitePlatform } from '../src/index.ts'

const mebibyte = 1024 * 1024

describe('the write-ahead log', () => {
  // Owner 2026-12-18: the home's WAL sat at 4 GB next to a 1.3 GB database long after the burst that grew it.
  it.effect('shrinks back once a checkpoint resets it, whatever size a burst grew it to', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'wal.sqlite')
        const sql = yield* Effect.map(Layer.build(SqlitePlatform.node({ filename })), context => Context.get(context, SqlClient.SqlClient))
        yield* sql`CREATE TABLE blobs (body BLOB NOT NULL)`
        yield* sql.withTransaction(
          Effect.forEach(Array.from({ length: 80 }), () => sql`INSERT INTO blobs (body) VALUES (randomblob(${mebibyte}))`, { discard: true }),
        )
        const grown = Number((yield* fs.stat(`${filename}-wal`)).size)
        assert.isAbove(grown, 70 * mebibyte, 'the burst is written to the log first')
        yield* sql`PRAGMA wal_checkpoint(PASSIVE)`
        yield* sql`INSERT INTO blobs (body) VALUES (x'00')`
        const after = Number((yield* fs.stat(`${filename}-wal`)).size)
        assert.isAtMost(after, 64 * mebibyte, `the next write after a checkpoint truncates the log to its limit, not ${after} bytes`)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
