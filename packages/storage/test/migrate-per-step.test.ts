import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Effect, FileSystem, Layer, Path, Ref } from 'effect'
import { SqlClient } from 'effect/sql'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'steps.db')
})

describe('storage migrate', () => {
  // 2026-12-20: a successor serve applied two threads migrations in one transaction and held the write lock for their
  // sum (20 s) while the old serve still served; each migration commits on its own, so the lock is held for one at a time.
  it.effect('commits each migration before running the next one', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const migrating = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
      const watching = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
      const seenByOthers = yield* Ref.make<ReadonlyArray<string>>([])
      yield* migrate({
        plugin: 'steps',
        migrations: [
          { id: '001-first', run: Effect.asVoid(migrating`CREATE TABLE first (id INTEGER PRIMARY KEY)`) },
          {
            id: '002-second',
            run: watching<{ readonly id: string }>`SELECT id FROM _migrations WHERE plugin = 'steps'`.pipe(
              Effect.flatMap(rows =>
                Ref.set(
                  seenByOthers,
                  rows.map(row => row.id),
                ),
              ),
            ),
          },
        ],
      }).pipe(Effect.provideService(SqlClient.SqlClient, migrating))
      assert.deepStrictEqual(yield* Ref.get(seenByOthers), ['001-first'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
