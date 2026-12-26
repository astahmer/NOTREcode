import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { Clock, Deferred, Effect, Fiber, FileSystem, Option, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { addWorkspace } from '../src/checkout.ts'
import { makePool, type PoolDeps } from '../src/pool.ts'
import { makePoolStore } from '../src/pool-store.ts'
import { migrationLedger, migrations } from '../src/store.ts'
import { initRepo, services } from './harness.ts'

const gigabyte = 1024 ** 3
const hour = 3_600_000

const ago = (ms: number) => Clock.currentTimeMillis.pipe(Effect.map(now => now - ms))

/** A repository with a pool of `size`, whose setup writes the ignored file `installed`. */
const setUp = ({ size = 1 }: { readonly size?: number } = {}) =>
  Effect.gen(function* () {
    const { root, jj } = yield* initRepo
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* migrate({ plugin: migrationLedger, migrations })
    const store = makePoolStore(yield* SqlClient.SqlClient)
    yield* fs.writeFileString(path.join(root, '.gitignore'), 'installed\n')
    /** Commits what the project folder holds and moves main to it. */
    const commit = (message: string) =>
      Effect.gen(function* () {
        yield* jj.text(['describe', '-m', message], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        return yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root })
      })
    const main = yield* commit('ignore what setup writes')
    const make = (changes: Partial<PoolDeps>) =>
      makePool({
        jj,
        fs,
        path,
        spawner,
        store,
        size: () => Effect.succeed(size),
        base: project => jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: project, ignoreWorkingCopy: true }),
        directory: project => `${project}-threads`,
        prepare: folder => fs.writeFileString(path.join(folder.path, 'installed'), folder.thread ?? 'pool'),
        freeBytes: () => Effect.succeed(100 * gigabyte),
        isLanding: Effect.succeed(false),
        isThreadFolder: () => Effect.succeed(false),
        ...changes,
      })
    const workspaces = jj
      .text(['workspace', 'list', '-T', 'name ++ "\\n"'], { cwd: root, ignoreWorkingCopy: true })
      .pipe(Effect.map(names => names.split('\n').filter(name => name !== 'default')))
    const folders = fs.readDirectory(`${root}-threads`).pipe(Effect.orElseSucceed(() => []))
    const parentOf = (cwd: string) => jj.text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd })

    return { root, jj, fs, path, store, main, commit, make, pool: yield* make({}), workspaces, folders, parentOf }
  })

const states = (store: ReturnType<typeof makePoolStore>) => store.list().pipe(Effect.map(all => all.map(({ state }) => state)))

const only = <A>(items: ReadonlyArray<A>) => {
  const [item, ...others] = items
  assert.isDefined(item)
  assert.lengthOf(others, 0)

  return item
}

describe('workspace folders made ahead', () => {
  it.live('a refill makes as many as the size, set up and on main, and a second one makes none', () =>
    Effect.gen(function* () {
      const { root, pool, store, main, fs, path, parentOf, folders } = yield* setUp({ size: 2 })
      assert.deepStrictEqual(yield* pool.refill(root), { made: 2, removed: 0, held: null })
      for (const each of yield* store.list()) {
        assert.strictEqual(each.state, 'ready')
        assert.match(each.name, /^thread-pool-/u)
        assert.strictEqual(yield* parentOf(each.path), main)
        assert.strictEqual(yield* fs.readFileString(path.join(each.path, 'installed')), 'pool')
      }
      assert.deepStrictEqual(yield* pool.refill(root), { made: 0, removed: 0, held: null })
      assert.strictEqual((yield* folders).length, 2)
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('two threads that start at once get a folder each, moved to the wanted commit and set up for them; the third gets none', () =>
    Effect.gen(function* () {
      const { root, pool, commit, fs, path, parentOf } = yield* setUp({ size: 2 })
      yield* pool.refill(root)
      yield* fs.writeFileString(path.join(root, 'later.txt'), 'later\n')
      const revision = yield* commit('later')
      const given = (yield* Effect.all(
        ['one', 'two', 'three'].map(thread => pool.take({ project: root, thread, revision }).pipe(Effect.map(folder => ({ thread, folder })))),
        { concurrency: 'unbounded' },
      )).flatMap(({ thread, folder }) => (Option.isSome(folder) ? [{ thread, path: folder.value.path }] : []))
      assert.strictEqual(new Set(given.map(each => each.path)).size, 2)
      for (const each of given) {
        assert.strictEqual(yield* parentOf(each.path), revision)
        assert.strictEqual(yield* fs.readFileString(path.join(each.path, 'later.txt')), 'later\n')
        assert.strictEqual(yield* fs.readFileString(path.join(each.path, 'installed')), each.thread)
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a setup that fails, or leaves a change, never becomes a ready folder and leaves nothing behind', () =>
    Effect.gen(function* () {
      const { root, make, store, workspaces, folders, fs, path } = yield* setUp()
      const failing = yield* make({ prepare: () => Effect.fail({ message: 'install failed' }) })
      assert.include((yield* Effect.flip(failing.refill(root))).message, 'install failed')
      const leaving = yield* make({ prepare: folder => fs.writeFileString(path.join(folder.path, 'generated.txt'), 'x') })
      assert.include((yield* Effect.flip(leaving.refill(root))).message, 'not clean')
      assert.deepStrictEqual([yield* states(store), yield* workspaces, yield* folders], [[], [], []])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a refill that is stopped halfway removes the folder it was making', () =>
    Effect.gen(function* () {
      const { root, make, store, workspaces, folders } = yield* setUp()
      const reached = yield* Deferred.make<void>()
      const pool = yield* make({ prepare: () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)) })
      const refill = yield* Effect.forkChild(pool.refill(root))
      yield* Deferred.await(reached)
      assert.deepStrictEqual(yield* states(store), ['making'])
      yield* Fiber.interrupt(refill)
      assert.deepStrictEqual([yield* states(store), yield* workspaces, yield* folders], [[], [], []])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a folder whose maker was killed is never handed out, stays while it may still be made, and is replaced after that', () =>
    Effect.gen(function* () {
      const { root, jj, store, pool, main, fs } = yield* setUp()
      const killed = { name: 'thread-pool-killed', project: root, path: `${root}-threads/thread-pool-killed`, commit: main }
      yield* fs.makeDirectory(`${root}-threads`)
      yield* store.begin({ ...killed, createdAt: yield* ago(0) }, 1)
      yield* addWorkspace(jj, { project: root, directory: killed.path, name: killed.name, revision: main, full: true })
      assert.isTrue(Option.isNone(yield* pool.take({ project: root, thread: 'one', revision: main })))
      assert.deepStrictEqual(yield* pool.refill(root), { made: 0, removed: 0, held: null })
      yield* store.forget(killed.name)
      yield* store.begin({ ...killed, createdAt: yield* ago(2 * hour) }, 1)
      assert.deepStrictEqual(yield* pool.refill(root), { made: 1, removed: 1, held: null })
      assert.isFalse(yield* fs.exists(killed.path))
      assert.deepStrictEqual(yield* states(store), ['ready'])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a hand-over that was killed gives the folder back to nobody: it goes, unless a thread has it by then', () =>
    Effect.gen(function* () {
      const { root, make, store, fs } = yield* setUp()
      const pool = yield* make({})
      yield* pool.refill(root)
      const taken = Option.getOrThrow(yield* store.take({ project: root, thread: 'one', at: yield* ago(2 * hour) }))
      const unknown = yield* make({ size: () => Effect.succeed(0), isThreadFolder: () => Effect.fail({ message: 'the record cannot be read' }) })
      yield* Effect.flip(unknown.refill(root))
      assert.isTrue(yield* fs.exists(taken.path))
      const owned = yield* make({ size: () => Effect.succeed(0), isThreadFolder: () => Effect.succeed(true) })
      assert.deepStrictEqual(yield* owned.refill(root), { made: 0, removed: 0, held: null })
      assert.isTrue(yield* fs.exists(taken.path))
      assert.deepStrictEqual(yield* states(store), [])

      yield* pool.refill(root)
      const lost = Option.getOrThrow(yield* store.take({ project: root, thread: 'two', at: yield* ago(2 * hour) }))
      const off = yield* make({ size: () => Effect.succeed(0) })
      assert.deepStrictEqual(yield* off.refill(root), { made: 0, removed: 1, held: null })
      assert.isFalse(yield* fs.exists(lost.path))
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a folder somebody wrote or committed in is not handed out, and its files stay', () =>
    Effect.gen(function* () {
      const { root, jj, pool, store, main, fs, path } = yield* setUp({ size: 2 })
      yield* pool.refill(root)
      const [edited, committed] = yield* store.list()
      assert.isDefined(edited)
      assert.isDefined(committed)
      yield* fs.writeFileString(path.join(edited.path, 'note.txt'), 'mine\n')
      yield* fs.writeFileString(path.join(committed.path, 'note.txt'), 'mine too\n')
      yield* jj.text(['commit', '-m', 'work'], { cwd: committed.path })
      for (const thread of ['one', 'two']) assert.isTrue(Option.isNone(yield* pool.take({ project: root, thread, revision: main })))
      assert.strictEqual(yield* fs.readFileString(path.join(edited.path, 'note.txt')), 'mine\n')
      assert.strictEqual(yield* fs.readFileString(path.join(committed.path, 'note.txt')), 'mine too\n')
      assert.deepStrictEqual(yield* states(store), [])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a folder whose setup fails for the thread is not handed out and does not stay', () =>
    Effect.gen(function* () {
      const { root, pool, make, store, main, folders } = yield* setUp()
      yield* pool.refill(root)
      const failing = yield* make({ prepare: () => Effect.fail({ message: 'install failed' }) })
      assert.isTrue(Option.isNone(yield* failing.take({ project: root, thread: 'one', revision: main })))
      assert.deepStrictEqual([yield* states(store), yield* folders], [[], []])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('below 8 GB free, with free space unknown, or while a landing check runs, nothing is made', () =>
    Effect.gen(function* () {
      const { root, make, store } = yield* setUp()
      const held = (changes: Partial<PoolDeps>) => make(changes).pipe(Effect.flatMap(pool => pool.refill(root)))
      assert.deepStrictEqual(yield* held({ freeBytes: () => Effect.succeed(8 * gigabyte - 1) }), { made: 0, removed: 0, held: 'space' })
      assert.deepStrictEqual(yield* held({ freeBytes: () => Effect.fail({ message: 'no answer' }) }), { made: 0, removed: 0, held: 'space' })
      assert.deepStrictEqual(yield* held({ isLanding: Effect.succeed(true) }), { made: 0, removed: 0, held: 'landing' })
      assert.deepStrictEqual(yield* states(store), [])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('turned off, it hands out nothing, removes its clean folders and leaves one with work in it', () =>
    Effect.gen(function* () {
      const { root, pool, make, store, main, fs, path, folders } = yield* setUp({ size: 2 })
      yield* pool.refill(root)
      const [edited] = yield* store.list()
      assert.isDefined(edited)
      yield* fs.writeFileString(path.join(edited.path, 'note.txt'), 'mine\n')
      const off = yield* make({ size: () => Effect.succeed(0) })
      assert.isTrue(Option.isNone(yield* off.take({ project: root, thread: 'one', revision: main })))
      assert.deepStrictEqual(yield* off.refill(root), { made: 0, removed: 1, held: null })
      assert.deepStrictEqual([yield* states(store), yield* folders], [[], [edited.name]])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a folder older than two days is replaced once main moved, and kept while main stands still', () =>
    Effect.gen(function* () {
      const { root, pool, store, commit } = yield* setUp()
      yield* pool.refill(root)
      const first = only(yield* store.list())
      yield* store.forget(first.name)
      yield* store.begin({ ...first, createdAt: yield* ago(49 * hour) }, 1)
      yield* store.ready(first.name)
      assert.deepStrictEqual(yield* pool.refill(root), { made: 0, removed: 0, held: null })
      const moved = yield* commit('later')
      assert.deepStrictEqual(yield* pool.refill(root), { made: 1, removed: 1, held: null })
      const second = only(yield* store.list())
      assert.notStrictEqual(second.name, first.name)
      assert.strictEqual(second.commit, moved)
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a folder a process works in is not removed', () =>
    Effect.gen(function* () {
      const { root, pool, make, store, fs } = yield* setUp()
      yield* pool.refill(root)
      const folder = only(yield* store.list())
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      // `cat` waits on its open stdin, in the folder, until the scope ends.
      yield* spawner.spawn(ChildProcess.make('cat', [], { cwd: folder.path, stdin: 'pipe' }))
      const off = yield* make({ size: () => Effect.succeed(0) })
      assert.deepStrictEqual(yield* off.refill(root), { made: 0, removed: 0, held: null })
      assert.isTrue(yield* fs.exists(folder.path))
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})
