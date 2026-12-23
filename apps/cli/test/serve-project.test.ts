import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('notre serve needs a project', () => {
  live(
    'refuses to boot from $HOME, naming the project directory to run it from instead of loading a server without tools',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const result = yield* runMainIn({ home: dirs.home, project: dirs.home, args: ['serve', '--port', '0'] })
        assert.strictEqual(result.exitCode, 1)
        assert.include(result.stderr, 'notre serve has no project')
        assert.include(result.stderr, 'NOTRECODE_PROJECT')
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'servers', 'served.json')), 'no server was booted or recorded')
      }),
    15_000,
  )
})
