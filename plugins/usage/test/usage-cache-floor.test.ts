import { assert, describe, it } from '@effect/vitest'
import { CacheScale } from '../src/ui/usage-cache-floor.ts'

describe('the cache hit chart scale labels', () => {
  it('draws round steps from the floor to 100: a floor of 75 labels 75, 80, 85, 90, 95 and 100', () => {
    assert.deepStrictEqual(CacheScale.ticks(75), [75, 80, 85, 90, 95, 100])
  })

  it('draws steps of five from 80 and of twenty from zero, so a label never lands between two round values', () => {
    assert.deepStrictEqual(CacheScale.ticks(80), [80, 85, 90, 95, 100])
    assert.deepStrictEqual(CacheScale.ticks(0), [0, 20, 40, 60, 80, 100])
  })
})

describe('the cache hit chart axis', () => {
  it('starts at zero when nothing is measured', () => {
    assert.strictEqual(CacheScale.floor([]), 0)
    assert.strictEqual(CacheScale.floor([null, null]), 0)
  })

  it('starts a few points under the lowest hit, in steps of five: 83 starts at 80', () => {
    assert.strictEqual(CacheScale.floor([88, 83, 86]), 80)
  })

  it('starts one point under a hit that is exactly on a step: 95 starts at 90', () => {
    assert.strictEqual(CacheScale.floor([95, 97]), 90)
  })

  it('never starts below zero: 0.5 starts at 0', () => {
    assert.strictEqual(CacheScale.floor([0.5, 80]), 0)
  })

  it('ignores the buckets too small to say (null): they are not drawn and do not move the axis', () => {
    assert.strictEqual(CacheScale.floor([null, 83, null]), 80)
    assert.strictEqual(CacheScale.floor([null, 40, null]), 35)
  })
})
