import { assert, describe, it } from '@effect/vitest'
import { CALM, makeMotion } from '../src/motion.ts'

/** Pictures every `every` ms: whether the page counts as busy after each. */
const pictures = (motion: ReturnType<typeof makeMotion>, { count, every }: { count: number; every: number }) =>
  Array.from({ length: count }, (_, index) => {
    motion.came(index * every)
    return motion.left(index * every) > 0
  })

describe('whether a page is busy', () => {
  it('stays still while a caret blinks, a clock ticks and one or two pictures come', () => {
    assert.notInclude(pictures(makeMotion(), { count: 20, every: 500 }), true)
    assert.notInclude(pictures(makeMotion(), { count: 4, every: 16 }), true)
  })

  it('is busy once an animation goes on, a slow one too, until it has rested', () => {
    for (const every of [16, 100]) {
      const motion = makeMotion()
      const seen = pictures(motion, { count: 30, every })
      assert.isFalse(seen[3])
      assert.isTrue(seen.at(-1))
      assert.strictEqual(motion.left(29 * every + CALM), 0)
    }
  })

  it('is busy from the moment a person acts, and the full picture that follows changes nothing', () => {
    const motion = makeMotion()
    motion.acted(1000)
    assert.strictEqual(motion.left(1000), CALM)
    motion.came(1020)
    motion.came(1000 + CALM)
    assert.strictEqual(motion.left(1000 + CALM), 0)
  })
})
