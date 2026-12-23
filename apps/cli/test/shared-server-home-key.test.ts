import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { homeKey, SharedServerKeyUnusable } from '../src/shared-server/slot.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

const platform = NodeServices.layer

describe('shared server home key', () => {
  it.effect('refuses an empty key file left by an interrupted start, with a recovery hint', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(path.join(dirs.home, 'servers'), { recursive: true })
        yield* fs.writeFile(path.join(dirs.home, 'servers', 'key'), new Uint8Array(0))
        const error = yield* Effect.flip(homeKey(dirs.home))
        if (!(error instanceof SharedServerKeyUnusable)) return assert.fail(`a 0-byte key is not a key: ${error._tag}`)
        assert.strictEqual(error._tag, 'SharedServerKeyUnusable')
        assert.include(error.hint, 'cli.sharedServer off')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('two first calls agree on one 32-byte 0600 key and leave no temporary file', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const [first, second] = yield* Effect.all([homeKey(dirs.home), homeKey(dirs.home)], { concurrency: 2 })
        assert.strictEqual(first.length, 32)
        assert.strictEqual(second.length, 32)
        assert.deepStrictEqual(second, first, 'both callers derive slot names from the same key')
        const directory = path.join(dirs.home, 'servers')
        assert.strictEqual(Number((yield* fs.stat(path.join(directory, 'key'))).mode) & 0o777, 0o600)
        assert.deepStrictEqual(yield* fs.readDirectory(directory), ['key'], 'the linked temporary neighbour is gone')
      }),
    ).pipe(Effect.provide(platform)),
  )
})
