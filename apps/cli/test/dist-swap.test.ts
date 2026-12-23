import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { publishDist } from '../dist-swap.ts'
import { BuildLease } from '../src/build-lease.ts'

const listChunks = (fs: FileSystem.FileSystem, dir: string) => Effect.map(fs.readDirectory(dir), names => names.filter(name => name.endsWith('.mjs')).sort())

/** A build in `dir`: each chunk is a module that names the build it came from, so a test can import it for real. */
const writeBuild = (fs: FileSystem.FileSystem, path: Path.Path, dir: string, build: string, chunks: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* fs.makeDirectory(path.join(dir, 'chunks'), { recursive: true })
    yield* fs.writeFileString(path.join(dir, `notre-${build}.mjs`), `the entry of ${build}\n`)
    yield* fs.writeFileString(path.join(dir, 'notre.mjs'), `import './notre-${build}.mjs'\n`)
    yield* Effect.forEach(chunks, chunk => fs.writeFileString(path.join(dir, 'chunks', chunk), `export const build = ${JSON.stringify(build)}\n`), {
      discard: true,
    })
  })

const publish = (fs: FileSystem.FileSystem, path: Path.Path, dist: string, build: string, chunks: ReadonlyArray<string>) =>
  Effect.andThen(writeBuild(fs, path, `${dist}.next`, build, chunks), publishDist({ stage: `${dist}.next`, dist, build }))

/** No process has this id: kernels cap pids far below it, so the lease that names it is a dead process's. */
const deadPid = 2 ** 30

describe('publishing a CLI build over the ones running processes loaded', () => {
  // daily-drive 2026-12-06 P2: `notre-update` rebuilt dist/ under a running `notre serve`, whose next lazy import answered
  // HTTP 500 "Cannot find module …/dist/chunks/src-ChADMkyq.mjs" until a restart.
  it.effect('keeps the replaced build’s chunks, drops a build two rebuilds old that nobody leases, and leaves no staging behind', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const dist = path.join(root, 'dist')

      yield* publish(fs, path, dist, 'a', ['plugin-AAA.mjs', 'src-OLD.mjs'])
      assert.deepStrictEqual(yield* listChunks(fs, path.join(dist, 'chunks')), ['plugin-AAA.mjs', 'src-OLD.mjs'], 'a first build publishes as is')

      yield* publish(fs, path, dist, 'b', ['plugin-AAA.mjs', 'src-NEW.mjs'])
      assert.deepStrictEqual(
        yield* listChunks(fs, path.join(dist, 'chunks')),
        ['plugin-AAA.mjs', 'src-NEW.mjs', 'src-OLD.mjs'],
        'a process started on the previous build still finds the chunk it has not imported yet',
      )

      yield* publish(fs, path, dist, 'c', ['plugin-BBB.mjs', 'src-NEWER.mjs'])
      assert.deepStrictEqual(
        yield* listChunks(fs, path.join(dist, 'chunks')),
        ['plugin-AAA.mjs', 'plugin-BBB.mjs', 'src-NEW.mjs', 'src-NEWER.mjs'],
        'with no lease, only the build just replaced is carried',
      )
      assert.isFalse(yield* fs.exists(`${dist}.next`), 'the staging directory became dist')
      assert.deepStrictEqual((yield* fs.readDirectory(root)).sort(), ['dist'], 'no previous dist is left beside it')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // 2026-12-17: `notre mcp serve` children started hours earlier failed agent_delegate with "Cannot find module
  // …/apps/cli/dist/chunks/dist-BECTI0IQ.mjs" once `installation update` had rebuilt twice.
  it.effect('a process that outlives two rebuilds still imports its own build’s chunk while it holds the lease', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const dist = path.join(root, 'dist')

      yield* publish(fs, path, dist, 'a', ['src-A.mjs'])
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* BuildLease.lease({ build: 'a', dist })
          yield* publish(fs, path, dist, 'b', ['src-B.mjs'])
          yield* publish(fs, path, dist, 'c', ['src-C.mjs'])
          const chunk = yield* path.toFileUrl(path.join(dist, 'chunks', 'src-A.mjs'))
          const loaded = yield* Effect.promise(() => import(chunk.href))
          assert.strictEqual(loaded.build, 'a', 'the leased build’s chunk is still on disk after two rebuilds')
        }),
      )
      assert.deepStrictEqual(yield* fs.readDirectory(BuildLease.leasesOf(dist)), [], 'the lease goes with its process')

      yield* publish(fs, path, dist, 'd', ['src-D.mjs'])
      assert.deepStrictEqual(yield* listChunks(fs, path.join(dist, 'chunks')), ['src-C.mjs', 'src-D.mjs'], 'once released, the build is dropped')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // 2026-12-17: `notre __keeper` processes outlived serve restarts for 3 h+, past several rebuilds, outside `start.ts`'s scope.
  it.effect('a keeper started on a build still imports its chunk after two publishes, its lease kept for the process’s life', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const dist = path.join(root, 'dist')

      yield* publish(fs, path, dist, 'a', ['keeper-A.mjs'])
      const chunk = yield* path.toFileUrl(path.join(dist, 'chunks', 'keeper-A.mjs'))
      yield* Effect.scoped(BuildLease.mark({ build: 'a', moduleUrl: chunk.href }))
      yield* publish(fs, path, dist, 'b', ['keeper-B.mjs'])
      yield* publish(fs, path, dist, 'c', ['keeper-C.mjs'])
      const loaded = yield* Effect.promise(() => import(chunk.href))
      assert.strictEqual(loaded.build, 'a', 'the keeper’s build is still on disk after two rebuilds')
      assert.lengthOf(yield* fs.readDirectory(BuildLease.leasesOf(dist)), 1, 'the lease outlives the effect that wrote it')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // 2026-12-23: a server started its keepers from `notre.mjs`, which an update had replaced by a build with another spec.
  it.effect('a running build keeps its own entry through two publishes, and loses it with its lease', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const dist = path.join(root, 'dist')
      const entries = Effect.map(fs.readDirectory(dist), names => names.filter(name => name.endsWith('.mjs')).sort())

      yield* publish(fs, path, dist, 'a', ['src-A.mjs'])
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* BuildLease.lease({ build: 'a', dist })
          yield* publish(fs, path, dist, 'b', ['src-B.mjs'])
          yield* publish(fs, path, dist, 'c', ['src-C.mjs'])
          assert.deepStrictEqual(yield* entries, ['notre-a.mjs', 'notre-b.mjs', 'notre-c.mjs', 'notre.mjs'])
          assert.strictEqual(yield* fs.readFileString(path.join(dist, 'notre-a.mjs')), 'the entry of a\n', 'it is a’s entry, not the newest one')
        }),
      )
      yield* publish(fs, path, dist, 'd', ['src-D.mjs'])
      assert.deepStrictEqual(yield* entries, ['notre-c.mjs', 'notre-d.mjs', 'notre.mjs'], 'once released, it goes with the build’s chunks')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a lease whose process is gone keeps nothing and is removed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const dist = path.join(root, 'dist')

      yield* publish(fs, path, dist, 'a', ['src-A.mjs'])
      yield* fs.makeDirectory(BuildLease.leasesOf(dist), { recursive: true })
      yield* fs.writeFileString(path.join(BuildLease.leasesOf(dist), String(deadPid)), 'a\n')
      yield* publish(fs, path, dist, 'b', ['src-B.mjs'])
      yield* publish(fs, path, dist, 'c', ['src-C.mjs'])
      assert.deepStrictEqual(yield* listChunks(fs, path.join(dist, 'chunks')), ['src-B.mjs', 'src-C.mjs'])
      assert.deepStrictEqual(yield* fs.readDirectory(BuildLease.leasesOf(dist)), [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('finds the dist a bundled chunk was loaded from, and none for a source run or a compiled binary', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      assert.strictEqual(BuildLease.distOf({ moduleUrl: 'file:///opt/notrecode/apps/cli/dist/chunks/start-X1.mjs', path }), '/opt/notrecode/apps/cli/dist')
      assert.isUndefined(BuildLease.distOf({ moduleUrl: 'file:///opt/notrecode/apps/cli/src/start.ts', path }))
      assert.isUndefined(BuildLease.distOf({ moduleUrl: 'file:///$bunfs/root/notre', path }))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
