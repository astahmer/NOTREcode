import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { ServedBundleRuns } from './served-bundle-global.ts'

/**
 * The system run's shared bundle directory outlives an interrupted run: vitest answers SIGINT and SIGTERM with
 * `process.exit()` and never calls a global teardown, and eleven `notrecode-served-bundle-*` directories piled up on the
 * lander that way. Each one names the vitest process that owns it, and the next run removes the ones whose owner is gone.
 */
describe('the served bundle runs', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('removes the run directories whose owner is gone and the ownerless ones a day old, and keeps the rest', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'served-bundle-runs-' })
        const make = (name: string) => fs.makeDirectory(path.join(root, name, 'build', 'bundle'), { recursive: true })
        yield* make(`${ServedBundleRuns.prefixFor(41)}dead`)
        yield* make(`${ServedBundleRuns.prefixFor(42)}live`)
        yield* make('notrecode-web-43-other')
        yield* make('notrecode-served-bundle-young')
        yield* make('notrecode-served-bundle-old')
        const young = Option.getOrThrow((yield* fs.stat(path.join(root, 'notrecode-served-bundle-young'))).mtime).getTime()
        const now = young + 60 * 60 * 1000
        const twoDaysBefore = new Date(now - 2 * 24 * 60 * 60 * 1000)
        yield* fs.utimes(path.join(root, 'notrecode-served-bundle-old'), twoDaysBefore, twoDaysBefore)

        const removed = yield* ServedBundleRuns.sweep({ root, live: new Set([42, 43]), now })

        assert.deepStrictEqual(removed, [path.join(root, `${ServedBundleRuns.prefixFor(41)}dead`), path.join(root, 'notrecode-served-bundle-old')])
        assert.deepStrictEqual((yield* fs.readDirectory(root)).toSorted(), [
          'notrecode-served-bundle-42-live',
          'notrecode-served-bundle-young',
          'notrecode-web-43-other',
        ])
      }).pipe(Effect.scoped),
    )

    it.effect('leaves nothing of the last bundle in a run that starts again, so the next file builds from the current sources', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const run = yield* fs.makeTempDirectoryScoped({ prefix: 'served-bundle-rerun-' })
        yield* fs.makeDirectory(path.join(run, 'build', 'bundle'), { recursive: true })
        yield* fs.writeFileString(path.join(run, 'build', 'ready'), '')
        yield* fs.makeDirectory(path.join(run, 'build-no-web'))

        yield* ServedBundleRuns.empty(run)

        assert.deepStrictEqual(yield* fs.readDirectory(run), [])
      }).pipe(Effect.scoped),
    )
  })
})
