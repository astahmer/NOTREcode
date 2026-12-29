import { assert, it } from '@effect/vitest'
import { PoolRange } from '../src/ui/pool-range.ts'

const saved = { minimum: 2, maximum: 8 }

it('keeps the draft in the panel that moved a thumb', () => {
  const first = PoolRange.read(saved, [2, 9])
  const second = PoolRange.read(saved, null)
  assert.deepEqual(first.values, [2, 9])
  assert.deepEqual(second.values, [2, 8])
})

it('one arrow step writes just the changed setting', () => {
  assert.deepEqual(PoolRange.setting({ high: 9 }), { key: 'runs.maxRunningTurns', value: 9 })
  assert.deepEqual(PoolRange.setting({ low: 3 }), { key: 'runs.minRunningTurns', value: 3 })
  assert.equal(PoolRange.setting({}), undefined)
})

it('shows an idle chip only when a bound is configured', () => {
  assert.equal(PoolRange.read({}, null).idleLabel, null)
  assert.equal(PoolRange.read({ minimum: 2 }, null).idleLabel, '0 running')
  assert.equal(PoolRange.read({ maximum: 8 }, null).idleLabel, '0 running')
})
