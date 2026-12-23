import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { inject } from 'vitest'
import { builtCli } from '../src/served.ts'

/**
 * The first case to ask for the run's CLI bundle used to build it inside its own limit: `config-live` gives a case 30 s,
 * and on a loaded machine the build took part of them.
 */
describe('the CLI bundle of a run', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('is built before the first test of a run that starts it', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const share = path.join(inject('servedBundleRun'), 'build-no-web')

        assert.isTrue(yield* fs.exists(path.join(share, 'ready')), 'the setup of the run left the bundle to the first test')
        assert.strictEqual(yield* builtCli, path.join(share, 'bundle', 'notre.mjs'))
        assert.isTrue(yield* fs.exists(yield* builtCli))
      }),
    )
  })
})
