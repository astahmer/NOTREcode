import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeStore, migrationLedger, migrations } from '../src/store.ts'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'workspaces.db')
})

describe('workspace store under a held write lock', () => {
  // A serve that boots beside the one serving runs its migrations in one transaction; an index on messages held the write
  // lock for 20 s, and the serving one's workspaces.create failed after the 5 s busy timeout.
  it.live(
    'insert waits out another connection holding the write lock past the busy timeout, then records the workspace',
    () =>
      Effect.gen(function* () {
        const filename = yield* databaseFile
        const holding = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
        const waiting = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
        yield* migrate({ plugin: migrationLedger, migrations }).pipe(Effect.provideService(SqlClient.SqlClient, holding))
        yield* holding`CREATE TABLE boot_work (id INTEGER PRIMARY KEY)`
        const locked = yield* Deferred.make<void>()
        const held = yield* Effect.forkChild(
          holding.withTransaction(
            holding`INSERT INTO boot_work (id) VALUES (1)`.pipe(
              Effect.andThen(Deferred.succeed(locked, undefined)),
              // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- SQLite's busy wait is a synchronous wall-clock wait inside the driver that blocks every fiber, so the hold ends on its own once the first 5 s attempt gave up
              Effect.andThen(Effect.sleep('1 second')),
            ),
          ),
        )
        yield* Deferred.await(locked)
        const workspace = yield* makeStore(waiting).insert({
          thread: 'thread-busy',
          project: '/repo',
          name: 'thread-busy',
          path: '/repo-workspaces/thread-busy',
          base: 'main',
          vcs: 'jj',
          createdAt: 1,
          repos: [],
        })
        yield* Fiber.join(held)
        assert.strictEqual(workspace.thread, 'thread-busy')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
