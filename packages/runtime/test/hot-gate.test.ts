import { assert, describe, it } from '@effect/vitest'
import { Effect, Ref } from 'effect'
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
    }),
  )
})
