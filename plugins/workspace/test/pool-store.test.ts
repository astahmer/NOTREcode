import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Effect, FileSystem, Layer, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { makePoolStore } from '../src/pool-store.ts'
import { migrationLedger, migrations } from '../src/store.ts'

/** Two connections to one database, as two servers of one installation have. */
const twoServers = Effect.gen(function* () {
  const filename = (yield* Path.Path).join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(), 'workspaces.db')
  const first = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
  const second = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
  yield* migrate({ plugin: migrationLedger, migrations }).pipe(Effect.provideService(SqlClient.SqlClient, first))

  return [makePoolStore(first), makePoolStore(second)] as const
})

const folder = (id: string, createdAt: number, project = '/repo') => ({
  name: `thread-pool-${id}`,
  project,
  path: `${project}-threads/thread-pool-${id}`,
  commit: 'c0',
  createdAt,
})

const names = (folders: ReadonlyArray<Option.Option<{ readonly name: string }>>) => folders.map(each => Option.getOrNull(each)?.name ?? null)

describe('the record of waiting workspace folders', () => {
  it.live('two threads that ask at once never get one folder, and the third gets none', () =>
    Effect.gen(function* () {
      const [first, second] = yield* twoServers
      for (const each of [folder('a', 1), folder('b', 2)]) {
        yield* first.begin(each, 2)
        yield* first.ready(each.name)
      }
      const taken = yield* Effect.all(
        [
          first.take({ project: '/repo', thread: 'one', at: 10 }),
          second.take({ project: '/repo', thread: 'two', at: 10 }),
          first.take({ project: '/repo', thread: 'three', at: 10 }),
        ],
        { concurrency: 'unbounded' },
      )
      assert.deepStrictEqual(names(taken).toSorted(), ['thread-pool-a', 'thread-pool-b', null].toSorted())
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a folder still being made, or one of another project, is never handed out', () =>
    Effect.gen(function* () {
      const [store] = yield* twoServers
      yield* store.begin(folder('half', 1), 4)
      yield* store.begin(folder('elsewhere', 2, '/other'), 4)
      yield* store.ready('thread-pool-elsewhere')
      assert.deepStrictEqual(names([yield* store.take({ project: '/repo', thread: 'one', at: 10 })]), [null])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the newest ready folder goes first, and a taken one is not made ready again', () =>
    Effect.gen(function* () {
      const [store] = yield* twoServers
      for (const each of [folder('old', 1), folder('new', 2)]) {
        yield* store.begin(each, 2)
        yield* store.ready(each.name)
      }
      assert.deepStrictEqual(names([yield* store.take({ project: '/repo', thread: 'one', at: 10 })]), ['thread-pool-new'])
      yield* store.ready('thread-pool-new')
      const kept = (yield* store.list()).map(({ name, state, thread }) => ({ name, state, thread }))
      assert.deepStrictEqual(kept, [
        { name: 'thread-pool-old', state: 'ready', thread: null },
        { name: 'thread-pool-new', state: 'taken', thread: 'one' },
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('two servers that refill at once stay within the size, a taken folder frees its place, and size 0 makes none', () =>
    Effect.gen(function* () {
      const [first, second] = yield* twoServers
      const begun = yield* Effect.all([first.begin(folder('a', 1), 1), second.begin(folder('b', 2), 1)], { concurrency: 'unbounded' })
      assert.strictEqual(begun.filter(Option.isSome).length, 1)
      const [made] = yield* first.list()
      yield* first.ready(made?.name ?? '')
      yield* first.take({ project: '/repo', thread: 'one', at: 10 })
      assert.isTrue(Option.isSome(yield* second.begin(folder('c', 3), 1)))
      assert.isTrue(Option.isNone(yield* second.begin(folder('d', 4, '/other'), 0)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('two servers that claim one folder never both remove it, and a claimed folder is never handed out', () =>
    Effect.gen(function* () {
      const [first, second] = yield* twoServers
      yield* first.begin(folder('a', 1), 1)
      yield* first.ready('thread-pool-a')
      const seen = { name: 'thread-pool-a', state: 'ready', takenAt: null } as const
      const claims = yield* Effect.all([first.claim(seen, 5), second.claim(seen, 6)], { concurrency: 'unbounded' })
      assert.strictEqual(claims.filter(Boolean).length, 1)
      assert.deepStrictEqual(names([yield* first.take({ project: '/repo', thread: 'one', at: 7 })]), [null])
      assert.isFalse(yield* first.ready('thread-pool-a'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('forgetting one folder drops its record alone, and its name can be used again', () =>
    Effect.gen(function* () {
      const [store] = yield* twoServers
      for (const each of [folder('a', 1), folder('b', 2)]) yield* store.begin(each, 2)
      yield* store.forget('thread-pool-a')
      assert.deepStrictEqual(
        (yield* store.list()).map(({ name }) => name),
        ['thread-pool-b'],
      )
      assert.isTrue(Option.isSome(yield* store.begin(folder('a', 3), 2)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
