import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { workstreamBoard } from '@notrecode/workstream/contracts'
import { workstreamPlugin } from '@notrecode/workstream'
import { Effect, FileSystem, Path } from 'effect'
import { operations, sharedPreview, SharedWorkFailure } from '../src/contracts.ts'
import { sharedWorkPlugin } from '../src/plugin.ts'

const sharedIds = operations.map(operation => operation.id)

it.effect('with workstream alone, the board answers and no registered operation id contains shared', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db')
    yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([workstreamPlugin()])
      const board = yield* kernel.invoke(workstreamBoard, { roots: [root] })
      assert.deepStrictEqual(board.rows, [])
      const ids = (yield* kernel.operations).map(operation => operation.id)
      assert.deepStrictEqual(
        ids.filter(id => /shared/iu.test(id)),
        [],
      )
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)

it.effect('with both on, every sharedWork operation is registered next to the board', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'both.db')
    yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([workstreamPlugin(), sharedWorkPlugin()])
      const ids = (yield* kernel.operations).map(operation => operation.id)
      assert.deepStrictEqual(ids.filter(id => id.startsWith('sharedWork.')).sort(), [...sharedIds].sort())
      assert.include(ids, workstreamBoard.id)
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)

it.effect('with workstream off, preview refuses with a typed error that names Workstreams', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'shared-only.db')
    yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([sharedWorkPlugin()])
      const error = yield* kernel.invoke(sharedPreview, { ids: ['aaaa0001'] }).pipe(Effect.flip)
      assert.instanceOf(error, SharedWorkFailure)
      assert.include(error.hint, 'Turn on Workstreams')
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)
