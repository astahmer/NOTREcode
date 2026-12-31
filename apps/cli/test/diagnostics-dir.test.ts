import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { prepareDiagnostics } from '../src/diagnostics-dir.ts'

const write = (directory: string, name: string, second: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(directory, name)
    yield* fs.writeFileString(file, name)
    yield* fs.utimes(file, second, second)
  })

const listed = (directory: string) => Effect.flatMap(Effect.service(FileSystem.FileSystem), fs => Effect.map(fs.readDirectory(directory), names => names.toSorted()))

describe('heap snapshots in the diagnostics folder', () => {
  it.effect('the first start moves every snapshot already there to kept/, so none of them is deleted', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-diagnostics-' })
      const directory = path.join(home, 'diagnostics')
      yield* fs.makeDirectory(directory)
      for (const [index, name] of ['a.heapsnapshot', 'b.heapsnapshot', 'c.heapsnapshot'].entries()) yield* write(directory, name, 1_000 + index)
      yield* write(directory, 'report.json', 1_000)

      assert.deepStrictEqual(yield* prepareDiagnostics(home), { moved: 3, removed: 0 })
      assert.deepStrictEqual(yield* listed(directory), ['.pruned', 'kept', 'report.json'])
      assert.deepStrictEqual(yield* listed(path.join(directory, 'kept')), ['a.heapsnapshot', 'b.heapsnapshot', 'c.heapsnapshot'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('later starts keep the newest pair and everything in kept/', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-diagnostics-' })
      const directory = path.join(home, 'diagnostics')
      assert.deepStrictEqual(yield* prepareDiagnostics(home), { moved: 0, removed: 0 })
      yield* write(path.join(directory, 'kept'), 'asked-to-keep.heapsnapshot', 500)
      yield* write(directory, 'old-1.heapsnapshot', 1_000)
      yield* write(directory, 'old-2.heapsnapshot', 1_001)
      yield* write(directory, 'new-1.heapsnapshot', 2_000)
      yield* write(directory, 'new-2.heapsnapshot', 2_001)

      assert.deepStrictEqual(yield* prepareDiagnostics(home), { moved: 0, removed: 2 })
      assert.deepStrictEqual(yield* listed(directory), ['.pruned', 'kept', 'new-1.heapsnapshot', 'new-2.heapsnapshot'])
      assert.deepStrictEqual(yield* listed(path.join(directory, 'kept')), ['asked-to-keep.heapsnapshot'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
