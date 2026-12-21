import { describe, expect, it } from '@effect/vitest'
import { LayoutDom } from '../src/dom.ts'
import { emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'

/**
 * Owner round 33 #11 (r33-img11): after dragging tabs around, the bottom panel's strip lost its hide button. Dragging a
 * tab to the layout's bottom edge split the main area instead of joining the bottom panel, so a group looked like the
 * bottom panel without being it. The bottom edge band is the bottom panel's drop zone, as VS Code's panel takes a view
 * dropped at the window's bottom; the side bands still split the main area.
 */
describe("the layout's edge bands", () => {
  it('lands a tab dropped on the bottom band in the bottom panel, after its tabs', () => {
    expect(LayoutDom.edgeBandTarget({ edge: 'bottom', bottomTabs: 2 })).toEqual({ _tag: 'Bottom', index: 2 })
    expect(LayoutDom.edgeBandTarget({ edge: 'right', bottomTabs: 2 })).toEqual({ _tag: 'Root', edge: 'right' })
    expect(LayoutDom.edgeBandTarget({ edge: 'top', bottomTabs: 0 })).toEqual({ _tag: 'Root', edge: 'top' })
  })

  it('makes the bottom panel when there is none, so the tab gets its hide button', () => {
    const thread = Layouts.openPanel(emptyLayout, { kind: 'thread' })
    const fleet = Layouts.openPanel(thread, { kind: 'fleet', to: { _tag: 'Center', group: thread.active ?? '' } })
    const panel = Object.values(fleet.panels).find(each => each.kind === 'fleet')?.id ?? ''
    const dropped = Layouts.movePanel(fleet, { panel, to: LayoutDom.edgeBandTarget({ edge: 'bottom', bottomTabs: 0 }) })
    const bottom = Layouts.bottomOf(dropped).group
    expect(bottom === null ? [] : dropped.groups[bottom]?.panels).toEqual([panel])
    expect(Layouts.mainGroups(dropped)).toHaveLength(1)
  })
})
