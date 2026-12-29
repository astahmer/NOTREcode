import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { CompileCache } from '../compile-cache-global.ts'

describe('the shared compile cache', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('is kept up to its limit, emptied past it, and may be absent', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'compile-cache-bound-' }), 'node-compile')
        assert.isFalse(yield* CompileCache.bound(directory, 2), 'nothing to empty before the first run')

        for (const version of ['v24-a', 'v24-b']) {
          yield* fs.makeDirectory(path.join(directory, version), { recursive: true })
          yield* fs.writeFileString(path.join(directory, version, 'one'), '')
        }
        assert.isFalse(yield* CompileCache.bound(directory, 2))
        assert.isTrue(yield* fs.exists(path.join(directory, 'v24-a', 'one')), 'two entries are within a limit of two')

        yield* fs.writeFileString(path.join(directory, 'v24-b', 'two'), '')
        assert.isTrue(yield* CompileCache.bound(directory, 2))
        assert.isFalse(yield* fs.exists(directory), 'the entries of every Node version count together')
      }).pipe(Effect.scoped),
    )
  })
})
