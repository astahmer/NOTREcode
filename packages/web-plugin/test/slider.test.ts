import { assert, describe, it } from '@effect/vitest'
import { Band } from '../src/slider.ts'

/**
 * The band slider's rules, the ones a typecheck cannot see: what a person reads, what a release writes, and what it
 * must not write. A drag that goes 4 → 9 → 4 releases nothing; moving the floor never rewrites the ceiling; a stored
 * ceiling above the track's default keeps its number instead of turning into "No limit"; and the words reach the
 * screen reader, not only the eye.
 */

const write = (input: {
  readonly stored?: readonly [number, number | null]
  readonly values: readonly [number, number | null]
  readonly next: readonly [number, number]
  readonly top?: number
  readonly lowAtLeast?: number
  readonly highAtLeast?: number
}) =>
  Band.commit({
    stored: input.stored ?? input.values,
    next: input.next,
    top: input.top ?? 20,
    lowAtLeast: input.lowAtLeast ?? 0,
    highAtLeast: input.highAtLeast ?? 1,
  })

describe('Band.words', () => {
  it('reads a floor of 0 as Off and a null ceiling as No limit, never as a number we made up', () => {
    assert.deepStrictEqual(Band.words([0, null]), ['Off', 'No limit'])
    assert.deepStrictEqual(Band.words([4, 10]), ['4', '10'])
    assert.deepStrictEqual(Band.words([10, 10]), ['10', '10'])
  })
})

describe('Band.top', () => {
  it('grows to hold a ceiling above the track default, so a real limit is not lost', () => {
    assert.strictEqual(Band.top([4, 57], 20), 57)
    assert.strictEqual(Band.top([4, 20], 20), 20)
    assert.strictEqual(Band.top([4, null], 20), 20)
  })
})

describe('Band.commit', () => {
  it('writes only the number that changed', () => {
    assert.deepStrictEqual(write({ values: [4, 20], next: [9, 20] }), { low: 9 })
    assert.deepStrictEqual(write({ values: [4, 12], next: [4, 16] }), { high: 16 })
  })

  it('writes against the stored pair, so a release after a drag that moved saves', () => {
    // The caller draws its draft: at release the drawn pair already equals the released one, and the stored pair is
    // the only thing a write can be measured against.
    assert.deepStrictEqual(write({ stored: [4, 10], values: [9, 10], next: [9, 10] }), { low: 9 })
    assert.deepStrictEqual(write({ stored: [4, 10], values: [4, 16], next: [4, 16] }), { high: 16 })
  })

  it('writes nothing for a drag that comes back to where it started', () => {
    assert.deepStrictEqual(write({ values: [4, 12], next: [9, 12] }), { low: 9 })
    assert.deepStrictEqual(write({ values: [4, 12], next: [4, 12] }), {})
  })

  it('keeps a stored ceiling of 20 a maximum, and moves the floor alone', () => {
    assert.deepStrictEqual(write({ values: [4, 20], next: [9, 20] }), { low: 9 })
    assert.strictEqual(write({ values: [4, 20], next: [9, 20] }).high, undefined)
  })

  it('takes no limit as its own last position, one step past the highest number', () => {
    assert.deepStrictEqual(write({ values: [4, 12], next: [4, 21] }), { high: null })
    assert.deepStrictEqual(write({ values: [4, null], next: [4, 20] }), { high: 20 })
  })

  it('stops the ceiling at 1 and the floor at the highest number', () => {
    assert.deepStrictEqual(write({ values: [0, 1], next: [0, 0] }), {})
    assert.deepStrictEqual(write({ values: [0, 5], next: [3, 22] }), { low: 3, high: null })
    // Past the top the floor stops at the highest number, which is a change it writes: 31 never reaches a setting.
    assert.deepStrictEqual(write({ values: [25, 30], next: [31, 30], top: 30 }), { low: 30 })
  })
})
