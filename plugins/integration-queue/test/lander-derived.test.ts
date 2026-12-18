import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderDerived } from '../src/lander-derived.ts'

/**
 * Which red gates the lander's derived repair owns (one-landing-path P16, `derived_owned` in land-git.sh): fmt, regen and
 * map are generated output, a features red counts only beside one of them, and a tests red only when every new failure is
 * a test that reads generated output. Any other red step refuses as it is.
 */

const green = { typecheck: '0', lint: '0', fmt: '0', regen: '0', map: '0', features: '0', tests: '0', system: '0' }

describe('LanderDerived', () => {
  it('owns a gate whose only reds are generated output', () => {
    assert.isTrue(LanderDerived.owned({ rcs: { ...green, regen: '1' }, newTests: [] }))
    assert.isTrue(LanderDerived.owned({ rcs: { ...green, fmt: '1', features: '1' }, newTests: [] }))
    assert.isTrue(
      LanderDerived.owned({
        rcs: { ...green, regen: '1', tests: '1' },
        newTests: ['apps/cli/test/generated.test.ts > tables', 'tooling/regen/test/deep/x.test.ts > y'],
      }),
    )
  })

  it('refuses anything else: a green gate, features alone, a real test red, an unrun or other red step', () => {
    assert.isFalse(LanderDerived.owned({ rcs: green, newTests: [] }))
    assert.isFalse(LanderDerived.owned({ rcs: { ...green, features: '1' }, newTests: [] }))
    assert.isFalse(
      LanderDerived.owned({ rcs: { ...green, regen: '1', tests: '1' }, newTests: ['apps/cli/test/generated.test.ts > t', 'apps/web/test/a.test.ts > b'] }),
    )
    assert.isFalse(LanderDerived.owned({ rcs: { ...green, regen: '1', tests: '1' }, newTests: [] }))
    assert.isFalse(LanderDerived.owned({ rcs: { ...green, regen: '1', system: undefined }, newTests: [] }))
    assert.isFalse(LanderDerived.owned({ rcs: { ...green, regen: '1', typecheck: '2' }, newTests: [] }))
  })

  it.effect('answers land-git.sh from the command line: derived-owned exits 0 only for an owned gate', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-derived-' })
      const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      const owned = Effect.fn(function* () {
        const child = yield* spawner.spawn(ChildProcess.make('node', [main, 'derived-owned', root], { stdin: 'ignore', stdout: 'ignore' }))

        return yield* child.exitCode
      })
      yield* Effect.forEach(Object.entries(green), ([step, rc]) => fs.writeFileString(path.join(root, `${step}.rc`), `${rc}\n`))
      yield* fs.writeFileString(path.join(root, 'regen.rc'), '1\n')
      assert.strictEqual(yield* owned(), 0)
      yield* fs.writeFileString(path.join(root, 'tests.rc'), '1\n')
      yield* fs.writeFileString(path.join(root, 'tests.new'), 'apps/web/test/a.test.ts > b\n')
      assert.strictEqual(yield* owned(), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
