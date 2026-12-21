import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Effect, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'locked.db')
})

describe('sqlite error code', () => {
  it.effect(
    "a write that waited out the busy timeout names SQLITE_BUSY in the SqlError's message",
    () =>
      Effect.gen(function* () {
        const filename = yield* databaseFile
        const holder = yield* Layer.build(SqlitePlatform.node({ filename }))
        const waiter = yield* Layer.build(SqlitePlatform.node({ filename, busyWait: 0 }))
        const holding = Context.get(holder, SqlClient.SqlClient)
        const waiting = Context.get(waiter, SqlClient.SqlClient)
        yield* holding`CREATE TABLE notes (id INTEGER PRIMARY KEY)`
        const message = yield* holding
          .withTransaction(Effect.andThen(holding`INSERT INTO notes (id) VALUES (1)`, waiting`INSERT INTO notes (id) VALUES (2)`.pipe(Effect.flip)))
          .pipe(Effect.map(error => error.message))
        assert.match(message, /SQLITE_BUSY/)
        assert.match(message, /database is locked/)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
