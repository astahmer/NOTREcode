import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ShrinkPicture, type ShrinkStep } from '../src/ui/shrink-picture.ts'

/** A fake encoder: each step answers a blob whose size the test chose, and records the steps it was asked for. */
const encoderOf = (sizes: ReadonlyArray<number>) => {
  const asked: Array<ShrinkStep> = []
  const encode = (step: ShrinkStep) =>
    Effect.sync(() => {
      asked.push(step)
      return new Blob([new Uint8Array(sizes[asked.length - 1] ?? 0)], { type: 'image/webp' })
    })
  return { asked, encode }
}

describe('shrinking a picked avatar', () => {
  it('sends a small PNG, JPEG or WebP as is, and re-encodes anything heavier or of another type', () => {
    assert.isTrue(ShrinkPicture.keepsAsIs({ size: 40_000, type: 'image/jpeg' }))
    assert.isTrue(ShrinkPicture.keepsAsIs({ size: ShrinkPicture.targetBytes, type: 'image/png' }))
    assert.isFalse(ShrinkPicture.keepsAsIs({ size: 142_714, type: 'image/jpeg' }))
    assert.isFalse(ShrinkPicture.keepsAsIs({ size: 10_000, type: 'image/gif' }))
    assert.isFalse(ShrinkPicture.keepsAsIs({ size: 10_000, type: 'image/heic' }))
  })

  it.effect('stops at the first encoding that fits, trying quality before size', () =>
    Effect.gen(function* () {
      const { asked, encode } = encoderOf([90_000, 70_000, 50_000, 30_000])
      const blob = yield* ShrinkPicture.firstThatFits(encode)
      assert.strictEqual(blob?.size, 50_000)
      assert.deepStrictEqual(asked, ShrinkPicture.steps.slice(0, 3))
      assert.deepStrictEqual(
        asked.map(step => step.side),
        [256, 256, 192],
      )
    }),
  )

  it.effect('answers the smallest encoding when none fits, so the server names the limit', () =>
    Effect.gen(function* () {
      const { asked, encode } = encoderOf([90_000, 80_000, 95_000, 70_000, 75_000])
      const blob = yield* ShrinkPicture.firstThatFits(encode)
      assert.strictEqual(blob?.size, 70_000)
      assert.strictEqual(asked.length, ShrinkPicture.steps.length)
    }),
  )
})
