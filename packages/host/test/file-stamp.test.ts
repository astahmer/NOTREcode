import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option } from 'effect'
import { FileStamp } from '../src/file-stamp.ts'

describe('FileStamp', () => {
  it.effect('stamps many paths as it stamps each one, in their order, links and gone files included', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const stamps = yield* FileStamp
      const root = yield* fs.makeTempDirectoryScoped()
      // More than one slice, so the order holds across the pauses between slices.
      const paths = Array.from({ length: 600 }, (_, index) => `${root}/file-${index}`)
      yield* Effect.forEach(paths, (path, index) => fs.writeFileString(path, 'x'.repeat(index)), { concurrency: 16 })
      yield* fs.symlink(`${root}/file-1`, `${root}/link`)
      const asked = [...paths, `${root}/link`, `${root}/gone`, root]
      const together = yield* stamps.stampAll(asked)
      assert.deepStrictEqual(together, yield* Effect.forEach(asked, stamps.stamp))
      assert.deepStrictEqual(together.slice(599).map(Option.map(stamp => stamp.kind)), [
        Option.some('File'),
        Option.some('SymbolicLink'),
        Option.none(),
        Option.some('Directory'),
      ])
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
