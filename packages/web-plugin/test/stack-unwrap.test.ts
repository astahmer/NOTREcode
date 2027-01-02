// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { StackUnwrap } from '../src/stack-unwrap.ts'

describe('the composer-stack unwrap direction (web.stackUnwrap)', () => {
  it.effect('sets the root attribute and remembers the last direction across reloads', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* StackUnwrap.set('downward'), 'downward')
      assert.strictEqual(document.documentElement.getAttribute('data-stack-unwrap'), 'downward')
      assert.strictEqual(StackUnwrap.remembered(), 'downward')

      assert.strictEqual(yield* StackUnwrap.set('upward'), 'upward')
      assert.strictEqual(document.documentElement.getAttribute('data-stack-unwrap'), 'upward')
      assert.strictEqual(StackUnwrap.remembered(), 'upward')
    }),
  )

  it.effect('an unknown or unset value defaults to downward', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* StackUnwrap.follow(StackUnwrap.decode('sideways')), 'downward')
      assert.strictEqual(yield* StackUnwrap.follow(StackUnwrap.decode(undefined)), 'downward')
      assert.strictEqual(document.documentElement.getAttribute('data-stack-unwrap'), 'downward')
    }),
  )
})
