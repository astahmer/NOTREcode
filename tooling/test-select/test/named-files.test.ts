import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { AffectedTests } from '../t.ts'

describe('node --run t -- <folder>', () => {
  it.effect('keeps the two system-only Vitest globs out of a named unit run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const system = ['poc/interop/test/manifest.test.ts', 'poc/machine-home-handoff/test/home.test.ts']
      const files = ['poc/interop/test/deep/unit.test.ts', 'poc/other/test/manifest.test.ts']
      for (const file of [...system, ...files]) {
        yield* fs.makeDirectory(path.join(root, path.dirname(file)), { recursive: true })
        yield* fs.writeFileString(path.join(root, file), '')
      }
      const plan = yield* AffectedTests.planNamed({ root, files: ['poc/interop', 'poc/machine-home-handoff/test/home.test.ts', 'poc/other'] })

      assert.deepStrictEqual(plan, { files, left: [], system })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('names the tests under the folder and never opens the packages installed beside them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const installed = path.join(root, 'plugins/a/test/node_modules/b')
      yield* fs.makeDirectory(installed, { recursive: true })
      yield* fs.makeDirectory(path.join(root, 'plugins/a/test/deep'))
      for (const file of ['one.test.ts', 'deep/two.test.ts', 'slow.system.test.ts', 'helper.ts'])
        yield* fs.writeFileString(path.join(root, 'plugins/a/test', file), '')
      // Workspace links in there lead back to each other: following them ran out of memory. A folder nobody may read says so at once.
      yield* Effect.acquireRelease(fs.chmod(installed, 0o000), () => Effect.orDie(fs.chmod(installed, 0o755)))

      const plan = yield* AffectedTests.planNamed({ root, files: ['plugins/a/test'] })

      assert.deepStrictEqual(plan, {
        files: ['plugins/a/test/deep/two.test.ts', 'plugins/a/test/one.test.ts'],
        left: [],
        system: ['plugins/a/test/slow.system.test.ts'],
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
