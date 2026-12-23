import { assert, describe, it } from '@effect/vitest'
import { RedFirst } from '../red-first.ts'

describe('RedFirst', () => {
  it('puts the named files in front, in the order named, and leaves the others in theirs', () => {
    const named = RedFirst.named(' c.test.ts a.test.ts gone.test.ts\n')
    assert.deepStrictEqual(RedFirst.namedFirst({ items: ['long.test.ts', 'a.test.ts', 'b.test.ts', 'c.test.ts'], named, fileOf: file => file }), [
      'c.test.ts',
      'a.test.ts',
      'long.test.ts',
      'b.test.ts',
    ])
  })

  it('names nothing when the gate named nothing', () => {
    assert.deepStrictEqual(RedFirst.named(undefined), [])
    assert.deepStrictEqual(RedFirst.named(' '), [])
  })
})
