import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { patchFocusStaysOnGapOrFree } from '../../../src/ui/pull-request-detail/patch-expansion-focus.ts'

const attr = (name: string, value: string | null) => ({
  getAttribute: (key: string) => (key === name ? value : null),
})

describe('patch expansion focus rule', () => {
  const body = {}
  const row = { ...attr('data-diff-gap', 'src/a.ts:1') }
  const otherRow = { ...attr('data-diff-gap', 'src/a.ts:2') }
  const field = {}

  it('allows the move only when focus is still on that gap row or on the body', () => {
    expect(patchFocusStaysOnGapOrFree({ activeElement: null, body }, 'src/a.ts', 1)).toBe(true)
    expect(patchFocusStaysOnGapOrFree({ activeElement: body, body }, 'src/a.ts', 1)).toBe(true)
    expect(patchFocusStaysOnGapOrFree({ activeElement: row, body }, 'src/a.ts', 1)).toBe(true)
    expect(patchFocusStaysOnGapOrFree({ activeElement: { closest: () => row }, body }, 'src/a.ts', 1)).toBe(true)
    expect(patchFocusStaysOnGapOrFree({ activeElement: otherRow, body }, 'src/a.ts', 1)).toBe(false)
    expect(patchFocusStaysOnGapOrFree({ activeElement: field, body }, 'src/a.ts', 1)).toBe(false)
    expect(patchFocusStaysOnGapOrFree({ activeElement: { shadowRoot: { activeElement: field } }, body }, 'src/a.ts', 1)).toBe(false)
    expect(patchFocusStaysOnGapOrFree({ activeElement: { shadowRoot: { activeElement: row } }, body }, 'src/a.ts', 1)).toBe(true)
    expect(patchFocusStaysOnGapOrFree({ activeElement: { getRootNode: () => ({ body }) }, body }, 'src/a.ts', 1)).toBe(false)
  })
})
