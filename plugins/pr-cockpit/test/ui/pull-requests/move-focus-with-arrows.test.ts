import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { rowAfterKey } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'

describe('rowAfterKey', () => {
  it('moves by one row, around both ends, or to either end', () => {
    expect([rowAfterKey('ArrowDown', 0, 3), rowAfterKey('ArrowDown', 2, 3), rowAfterKey('ArrowDown', -1, 3)]).toEqual([1, 0, 0])
    expect([rowAfterKey('ArrowUp', 1, 3), rowAfterKey('ArrowUp', 0, 3), rowAfterKey('ArrowUp', -1, 3)]).toEqual([0, 2, 2])
    expect([rowAfterKey('Home', 2, 3), rowAfterKey('End', 0, 3)]).toEqual([0, 2])
  })

  it('leaves any other key, and a menu without rows, alone', () => {
    expect([rowAfterKey('a', 1, 3), rowAfterKey('Tab', 1, 3), rowAfterKey('ArrowDown', -1, 0)]).toEqual([null, null, null])
  })
})
