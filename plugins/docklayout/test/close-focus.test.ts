import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { type DockSide, emptyLayout, type Layout, layoutProblem, Layouts, ValidLayout as LayoutSchema } from '@notrecode/runtime-contracts/layout'

const valid = (layout: Layout) => {
  expect(layoutProblem(layout)).toBeUndefined()
  expect(Schema.is(LayoutSchema)(layout)).toBe(true)
  return layout
}

/** A threads list in one dock, a thread tab in the tree and focused: the web shell's default arrangement. */
const shell = (side: DockSide) => {
  const withList = valid(Layouts.openPanel(emptyLayout, { kind: 'threads', to: { _tag: 'Dock', side, index: 0 } }))
  return valid(Layouts.openPanel(withList, { kind: 'thread', params: { threadId: 'a' }, to: { _tag: 'Root', edge: 'right' } }))
}

describe('closing the last center panel', () => {
  it('closing the lone center tab focuses the left dock panel', () => {
    const closed = valid(Layouts.closePanel(shell('left'), { panel: 'p2' }))
    expect(Layouts.activePanel(closed)?.id).toBe('p0')
    expect(closed.active).toBe('g1')
  })

  it('focuses the right dock panel, and nothing at all when that panel goes too', () => {
    const closed = valid(Layouts.closePanel(shell('right'), { panel: 'p2' }))
    expect(closed.active).toBe('g1')
    expect(Layouts.activePanel(closed)?.id).toBe('p0')
    const empty = valid(Layouts.closePanel(closed, { panel: 'p0' }))
    expect(empty.active).toBeNull()
    expect(Layouts.activePanel(empty)).toBeUndefined()
  })

  it('focuses the dock without expanding it when it is collapsed', () => {
    const collapsed = valid(Layouts.toggleDock(shell('left'), { side: 'left' }))
    expect(Layouts.docksOf(collapsed).left.collapsed).toBe(true)
    const closed = valid(Layouts.closePanel(collapsed, { panel: 'p2' }))
    expect(closed.active).toBe('g1')
    expect(Layouts.docksOf(closed).left.collapsed).toBe(true)
  })
})
