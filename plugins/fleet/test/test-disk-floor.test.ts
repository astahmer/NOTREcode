import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Every test builds its fleet coordinator through `@notrecode/fleet/testing`, which applies a 1 MiB free-disk floor. A test
 * worker reports the free disk of its temporary home, and a host whose `/tmp` is a tmpfs under the 8 GiB production
 * default (build-box: 7.8 GB) refuses every such worker with PlacementFailed: on 2026-12-09 that turned 30 cases red on main.
 *
 * The two files that prove the floor itself build the coordinator directly and set the floor they test.
 */
const direct = /\b(?:makeCoordinator|hostedFleetPlugin)\(/u
const provesTheFloor = new Set(['plugins/fleet/test/disk-floor.test.ts', 'plugins/fleet/test/execution-admission.system.test.ts'])
/** This guard names both constructors in its own pattern cases. */
const self = 'plugins/fleet/test/test-disk-floor.test.ts'

describe('fleet coordinators in tests', () => {
  it('the pattern names the production constructors and lets the test ones through', () => {
    assert.isTrue(direct.test('const coordinator = yield* makeCoordinator({ leaseTtlMs: 10_000 })'))
    assert.isTrue(direct.test('plugins: [hostedFleetPlugin({ listen: { port: 0 } })]'))
    assert.isFalse(direct.test('const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000 })'))
    assert.isFalse(direct.test('plugins: [hostedTestFleetPlugin({ listen: { port: 0 } })]'))
  })

  it.live(
    'no test builds a coordinator with the production free-disk floor',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
        const files = yield* fs.glob(['{apps,packages,plugins,poc,tooling}/*/test/**/*.{ts,tsx}', '!**/node_modules', '!**/dist', '!**/__snapshots__'], {
          root,
        })
        assert.isAbove(files.length, 500, 'the scan reached the test sources')
        const offenders: Array<string> = []
        for (const file of files) {
          if (provesTheFloor.has(file) || file === self) continue
          const text = yield* fs.readFileString(path.join(root, file))
          if (direct.test(text)) offenders.push(file)
        }
        assert.deepStrictEqual(offenders, [], 'build these coordinators with makeTestCoordinator or hostedTestFleetPlugin from @notrecode/fleet/testing')
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
