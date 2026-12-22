import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, Ref } from 'effect'
import { makeHotGate } from '../src/hot-gate.ts'

describe('the --hot watcher gate an update holds', () => {
  it.effect('hands the release decision to the watcher once per hold', () =>
    Effect.gen(function* () {
      const gate = yield* makeHotGate
      const releases = yield* Ref.make<ReadonlyArray<boolean>>([])
      yield* gate.onRelease(input => Ref.update(releases, seen => [...seen, input.reload]))
      assert.isFalse(yield* gate.held)
      yield* gate.release({ reload: true })
      assert.deepStrictEqual(yield* Ref.get(releases), [], 'a release with no hold reached the watcher')
      yield* gate.hold
      assert.isTrue(yield* gate.held)
      yield* gate.release({ reload: true })
      // The update's own `ensuring` releases again after an in-place serve: the second call must not drop or replay anything.
      yield* gate.release({ reload: false })
      assert.isFalse(yield* gate.held)
      assert.deepStrictEqual(yield* Ref.get(releases), [true])
    }).pipe(Effect.provide(Path.layer)),
  )

  it.effect('covers a file only when a hot watcher watches its directory (plugin dirs: source files only)', () =>
    Effect.gen(function* () {
      const gate = yield* makeHotGate
      const root = '/repo'
      assert.isFalse(yield* gate.covers({ root, files: ['plugins/runs/src/runs-plugin.ts'] }), 'nothing watched yet')
      yield* gate.watch({ directories: ['/repo/plugins/runs/src'], sourceFiles: true })
      assert.isTrue(yield* gate.covers({ root, files: ['plugins/runs/src/runs-plugin.ts'] }))
      assert.isFalse(yield* gate.covers({ root, files: ['plugins/runs/src/runs.test.ts'] }), 'a test is not served')
      assert.isFalse(yield* gate.covers({ root, files: ['plugins/other/src/other-plugin.ts'] }), 'another package')
      yield* gate.watch({ directories: ['/repo/apps/web/src'], sourceFiles: false })
      assert.isTrue(
        yield* gate.covers({ root, files: ['plugins/runs/src/runs-plugin.ts', 'apps/web/src/web/shell/root.ts'] }),
        'plugin and web sources both watched',
      )
      assert.isTrue(yield* gate.covers({ root, files: ['apps/web/src/base.css'] }), 'web sources are not only TS')
    }).pipe(Effect.provide(Path.layer)),
  )
})
