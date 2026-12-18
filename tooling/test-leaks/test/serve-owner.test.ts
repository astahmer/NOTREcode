import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * A test that spawns `notre serve` with a clean environment (`extendEnv: false`) passes on the test run's owner pid.
 *
 * The server stops once that pid is gone (`testOwnerLoss`), which is the only thing that ends it when the run is killed
 * before its finalizers: a lander's gate timeout. Without the variable the server never watches anything: on 2026-12-17
 * a multiplayer test's `notre serve` outlived pr-36's timed-out gate on m1 for over an hour, ppid 1.
 */
const ownerVariable = 'NOTRECODE_TEST_OWNER_PID'
const cleanSpawn = /\bextendEnv:\s*false\b/u
const serveArgv = /['"]serve['"]\s*[\],]/u

describe('test serve spawns', () => {
  it.live(
    'every test file that spawns notre serve with a clean environment passes the test owner pid',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
        const files = yield* fs.glob('{apps/*/test,plugins/*/test,packages/web-testing/src}/**/*.ts', {
          root,
          exclude: ['**/node_modules', '**/dist'],
        })
        assert.isAbove(files.length, 100, 'the scan reached the test sources')
        const offenders: Array<string> = []
        for (const file of files) {
          const text = yield* fs.readFileString(path.join(root, file))
          if (cleanSpawn.test(text) && serveArgv.test(text) && !text.includes(ownerVariable)) offenders.push(file)
        }
        assert.deepStrictEqual(offenders.sort(), [], `add ${ownerVariable}: globalThis.process.env['${ownerVariable}'] ?? '' to the spawn's env`)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
