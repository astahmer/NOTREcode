import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import type { DiskRoot } from '../src/contracts.ts'
import { withClones } from '../src/clone-probe.ts'
import { reclaimableBytes, walkRoots } from '../src/walk.ts'

const root = (id: string, at: string): DiskRoot => ({ id, path: at, label: id, kind: 'thread', source: 'config' })

const tree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-disk-walk-' })
  const one = path.join(base, 'one')
  const two = path.join(base, 'two')
  yield* fs.makeDirectory(path.join(one, 'src'), { recursive: true })
  yield* fs.makeDirectory(path.join(one, 'node_modules', 'pkg'), { recursive: true })
  yield* fs.makeDirectory(path.join(one, '.tmp'), { recursive: true })
  yield* fs.makeDirectory(path.join(one, 'dist'), { recursive: true })
  yield* fs.makeDirectory(two, { recursive: true })

  return { base, one, two, fs, path }
})

const writeOfSize = (file: string, bytes: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(file, 'x'.repeat(bytes))
  })

describe('the disk walk', () => {
  it.effect('counts a hard link shared by two roots once and attributes it to both as shared', () =>
    Effect.gen(function* () {
      const { one, two, fs, path } = yield* tree
      const shared = path.join(one, 'src', 'shared.bin')
      yield* writeOfSize(shared, 4096)
      yield* fs.link(shared, path.join(two, 'shared.bin'))
      const walk = yield* walkRoots({ roots: [root('one', one), root('two', two)] })
      const first = walk.roots.find(usage => usage.root.id === 'one')
      const second = walk.roots.find(usage => usage.root.id === 'two')
      assert.isDefined(first)
      assert.isDefined(second)
      assert.isAtLeast(first.sharedBytes, 4096, 'the first root shares the linked file')
      assert.isAtLeast(second.sharedBytes, 4096, 'the second root shares it too')
      assert.isBelow(first.uniqueBytes, first.sizeBytes, 'shared bytes never count as unique')
      assert.deepStrictEqual(walk.errors, [])
      assert.isFalse(walk.truncated)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('gives the same numbers whatever order the roots are walked in', () =>
    Effect.gen(function* () {
      const { one, two, fs, path } = yield* tree
      const shared = path.join(one, 'src', 'shared.bin')
      yield* writeOfSize(shared, 2048)
      yield* fs.link(shared, path.join(two, 'shared.bin'))
      yield* writeOfSize(path.join(one, 'src', 'only-one.txt'), 100)
      yield* writeOfSize(path.join(two, 'only-two.txt'), 50)
      const forward = yield* walkRoots({ roots: [root('one', one), root('two', two)] })
      const backward = yield* walkRoots({ roots: [root('two', two), root('one', one)] })
      const numbers = (walk: typeof forward) =>
        [...walk.roots]
          .sort((left, right) => left.root.id.localeCompare(right.root.id))
          .map(usage => ({ id: usage.root.id, unique: usage.uniqueBytes, shared: usage.sharedBytes }))
      assert.deepStrictEqual(numbers(forward), numbers(backward))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('classifies dependencies, scratch and artifacts from the folders above a file', () =>
    Effect.gen(function* () {
      const { one, path } = yield* tree
      yield* writeOfSize(path.join(one, 'src', 'main.ts'), 10)
      yield* writeOfSize(path.join(one, 'node_modules', 'pkg', 'index.js'), 20)
      yield* writeOfSize(path.join(one, '.tmp', 'scratch'), 30)
      yield* writeOfSize(path.join(one, 'dist', 'app.js'), 40)
      const walk = yield* walkRoots({ roots: [root('one', one)] })
      const usage = walk.roots[0]
      assert.isDefined(usage)
      assert.isAtLeast(usage.roles.dependencies, 20)
      assert.isAtLeast(usage.roles.scratch, 30)
      assert.isAtLeast(usage.roles.artifacts, 40)
      assert.isAtLeast(usage.roles.checkout, 10)
      assert.strictEqual(usage.roles.checkout + usage.roles.dependencies + usage.roles.scratch + usage.roles.artifacts, usage.sizeBytes)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('frees a shared file only when every holder is in the selection', () =>
    Effect.gen(function* () {
      const { one, two, fs, path } = yield* tree
      const shared = path.join(one, 'src', 'shared.bin')
      yield* writeOfSize(shared, 4096)
      yield* fs.link(shared, path.join(two, 'shared.bin'))
      const walk = yield* walkRoots({ roots: [root('one', one), root('two', two)] })
      const oneAlone = reclaimableBytes(walk, new Set(['one']))
      const both = reclaimableBytes(walk, new Set(['one', 'two']))
      assert.isBelow(oneAlone, both, 'deleting one holder keeps the shared bytes alive')
      assert.isAtLeast(both - oneAlone, 4096)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a jj snapshot of an untouched copy is not a write to it: the last write skips .jj', () =>
    Effect.gen(function* () {
      const { one, fs, path } = yield* tree
      const longAgo = new Date('2026-01-01T00:00:00.000Z')
      const source = path.join(one, 'src', 'main.ts')
      yield* writeOfSize(source, 10)
      yield* fs.utimes(source, longAgo, longAgo)
      yield* fs.makeDirectory(path.join(one, '.jj', 'working_copy'), { recursive: true })
      yield* writeOfSize(path.join(one, '.jj', 'working_copy', 'checkout'), 10)
      const walk = yield* walkRoots({ roots: [root('one', one)] })
      assert.strictEqual(walk.roots[0]?.lastWriteMs, longAgo.getTime())
      assert.isAtLeast(walk.roots[0]?.sizeBytes ?? 0, 20)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a missing root is reported, never counted', () =>
    Effect.gen(function* () {
      const { base, path } = yield* tree
      const walk = yield* walkRoots({ roots: [{ ...root('gone', path.join(base, 'gone')), kind: 'store' }] })
      assert.strictEqual(walk.files, 0)
      assert.strictEqual(walk.errors.length, 1)
      assert.isEmpty(walk.roots)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('the file budget is per root: a large root stops incomplete and the next root is still measured in full', () =>
    Effect.gen(function* () {
      const { one, two, path } = yield* tree
      yield* writeOfSize(path.join(one, 'src', 'a.ts'), 10)
      yield* writeOfSize(path.join(one, 'src', 'b.ts'), 10)
      yield* writeOfSize(path.join(one, 'src', 'c.ts'), 10)
      yield* writeOfSize(path.join(two, 'd.ts'), 10)
      yield* writeOfSize(path.join(two, 'e.ts'), 10)
      const walk = yield* walkRoots({ roots: [root('one', one), root('two', two)], maxFiles: 2 })
      const first = walk.roots.find(usage => usage.root.id === 'one')
      const second = walk.roots.find(usage => usage.root.id === 'two')
      assert.strictEqual(second?.files, 2)
      assert.isAtLeast(second?.sizeBytes ?? 0, 20)
      assert.isTrue(second?.complete)
      assert.isTrue(walk.truncated)
      assert.isFalse(first?.complete)
      assert.isNull(first?.lastWriteMs)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('deferred dependencies leave node_modules to the clone probe and keep the bytes the walk saw', () =>
    Effect.gen(function* () {
      const { one, path } = yield* tree
      yield* writeOfSize(path.join(one, 'src', 'main.ts'), 10)
      yield* writeOfSize(path.join(one, 'node_modules', 'pkg', 'index.js'), 10)
      const walk = yield* walkRoots({ roots: [root('one', one)], deferDependencies: true })
      const usage = walk.roots[0]
      assert.strictEqual(usage?.files, 1)
      assert.isTrue(usage?.dependenciesDeferred)
      assert.strictEqual(usage?.roles.dependencies, 0)
      assert.strictEqual(usage?.singleLinkBytes, usage?.sizeBytes)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('the probe fills in deferred dependencies; a root it did not answer stays incomplete', () => {
    const usage = {
      root: root('one', '/one'),
      sizeBytes: 100,
      uniqueBytes: 100,
      sharedBytes: 0,
      externalBytes: 0,
      roles: { checkout: 100, dependencies: 0, scratch: 0, artifacts: 0 },
      lastWriteMs: 1,
      files: 1,
      complete: true,
      dependenciesDeferred: true,
      singleLinkBytes: 100,
    }
    const filled = withClones(usage, new Map([['/one', { path: '/one', allocatedBytes: 1_100, privateBytes: 150, unknownBytes: 0 }]]))
    assert.strictEqual(filled.sizeBytes, 1_100)
    assert.strictEqual(filled.roles.dependencies, 1_000)
    assert.strictEqual(filled.uniqueBytes, 150)
    assert.strictEqual(filled.sharedBytes, 950)
    assert.isTrue(filled.complete)
    assert.isFalse(withClones(usage, new Map()).complete)
  })
})
