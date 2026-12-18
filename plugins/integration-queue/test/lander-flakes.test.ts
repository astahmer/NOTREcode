import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderFlakes } from '../src/lander-flakes.ts'

/**
 * The lander's known flakes (one-landing-path P16, `known_flaky` in land-git.sh): a new red whose id flakes.txt recorded
 * inside the window is a flake without the rerun, unless the line edited that test file.
 */

const flakes = [
  '2026-12-10 08:00:00 line=l-old apps/old.test.ts > too old',
  '2026-12-12 09:00:00 line=l-a,l-b apps/flaky.test.ts > flakes under load',
  '2026-12-17 10:00:00 line=l-c apps/flaky.test.ts > flakes under load',
  '2026-12-17 10:00:00 line=l-c apps/edited.test.ts > flakes too',
  'not a flake row',
  '',
].join('\n')

describe('LanderFlakes', () => {
  it('reads the ids flakes.txt recorded on or after the cut day, once each, sorted', () => {
    assert.deepStrictEqual(LanderFlakes.recent({ flakes, cut: '2026-12-11' }), ['apps/edited.test.ts > flakes too', 'apps/flaky.test.ts > flakes under load'])
    assert.deepStrictEqual(LanderFlakes.recent({ flakes, cut: '2026-12-18' }), [])
  })

  it('moves a recorded new red to flaky, unless the line edited its test file', () => {
    assert.deepStrictEqual(
      LanderFlakes.moveKnown({
        known: ['apps/edited.test.ts > flakes too', 'apps/flaky.test.ts > flakes under load', 'apps/absent.test.ts > not red'],
        newIds: ['apps/real.test.ts > red', 'apps/flaky.test.ts > flakes under load', 'apps/edited.test.ts > flakes too'],
        tests: ['apps/edited.test.ts'],
      }),
      { flaky: ['apps/flaky.test.ts > flakes under load'], newIds: ['apps/real.test.ts > red', 'apps/edited.test.ts > flakes too'] },
    )
  })

  it.effect('answers land-git.sh from the command line: known-flaky rewrites <gate>.new and appends to <gate>.flaky', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-flakes-' })
      const flakesFile = path.join(root, 'flakes.txt')
      yield* fs.writeFileString(flakesFile, flakes)
      yield* fs.writeFileString(
        path.join(root, 'tests.new'),
        'apps/real.test.ts > red\napps/flaky.test.ts > flakes under load\napps/edited.test.ts > flakes too\n',
      )
      yield* fs.writeFileString(path.join(root, 'tests.flaky'), 'apps/rerun.test.ts > passed alone\n')
      const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      const child = yield* spawner.spawn(
        ChildProcess.make('node', [main, 'known-flaky', flakesFile, root, 'tests', '2026-12-11', 'apps/edited.test.ts'], { stdin: 'ignore' }),
      )
      const [stdout, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })

      assert.deepStrictEqual({ stdout, code }, { stdout: '', code: 0 })
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'tests.new')), 'apps/real.test.ts > red\napps/edited.test.ts > flakes too\n')
      assert.strictEqual(
        yield* fs.readFileString(path.join(root, 'tests.flaky')),
        'apps/rerun.test.ts > passed alone\napps/flaky.test.ts > flakes under load\n',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
