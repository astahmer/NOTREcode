import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { CardState } from '../src/ui/card-chrome.ts'

describe('a card key', () => {
  it('is the same with and without WebCrypto', async () => {
    const source = 'root = Card("Trip")'
    const withSubtle = await Effect.runPromise(CardState.key(source))
    const subtle = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    // A page over plain HTTP has no `crypto.subtle`: the key must not change there.
    Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true })
    try {
      assert.strictEqual(await Effect.runPromise(CardState.key(source)), withSubtle)
      assert.match(withSubtle, /^hash:[0-9a-f]{16}$/u)
    } finally {
      if (subtle !== undefined) Object.defineProperty(globalThis, 'crypto', subtle)
    }
  })
})
