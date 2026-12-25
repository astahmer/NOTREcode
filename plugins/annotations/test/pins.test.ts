import { describe, expect, it } from '@effect/vitest'
import { Pins } from '../src/ui/pins.ts'

/** Which annotations share a margin pin, and what the pin says. */

const line = (id: string, top: number) => ({ id, top, bottom: top + 20 })

describe('margin pins', () => {
  it('drafts on one line share a pin, in the order of their numbers; the next line has its own', () => {
    expect(Pins.group([line('a1', 100), line('a2', 100), line('a3', 124)])).toEqual([
      { top: 100, bottom: 120, ids: ['a1', 'a2'] },
      { top: 124, bottom: 144, ids: ['a3'] },
    ])
    // Annotated from the bottom up: the pins go down the page, the numbers stay in order.
    expect(Pins.group([line('a1', 124), line('a2', 104), line('a3', 100)])).toEqual([
      { top: 100, bottom: 120, ids: ['a2', 'a3'] },
      { top: 124, bottom: 144, ids: ['a1'] },
    ])
  })

  it('no two pins cover each other, however close the lines are', () => {
    const groups = Pins.group([100, 112, 124, 136, 148].map((top, index) => line(`a${String(index)}`, top)))
    for (const [index, group] of groups.entries()) expect(group.top - (groups[index - 1]?.top ?? -Infinity)).toBeGreaterThanOrEqual(Pins.size)
  })

  it('says which numbers it holds, briefly', () => {
    expect([[3], [1, 2], [1, 2, 3], [1, 4], [1, 3, 7]].map(Pins.label)).toEqual(['3', '1–2', '1–3', '1,4', '1+2'])
    expect([[3], [1, 2], [1, 3, 7]].map(Pins.named)).toEqual(['Annotation 3', 'Annotations 1 and 2', 'Annotations 1, 3 and 7'])
  })
})
