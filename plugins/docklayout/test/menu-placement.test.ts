import { describe, expect, it } from '@effect/vitest'
import { LayoutDom } from '../src/dom.ts'

/**
 * Owner round 33 (r33-img3): a group's ⋯ menu near the window's bottom was cut at the edge. A layout menu is placed as
 * a popover is (Floating UI's flip, shift and size): below its button when it fits, above when there is more room
 * there, kept inside the window horizontally, and scrolling when it is taller than the room it gets.
 */
const viewport = { width: 1280, height: 800 }
const button = (left: number, top: number) => ({ left, top, right: left + 28, bottom: top + 28 })

describe('placing a layout menu', () => {
  it('hangs below its button, right-aligned to it, when it fits', () => {
    expect(LayoutDom.menuPlacement({ anchor: button(600, 100), menu: { width: 220, height: 300 }, viewport })).toEqual({
      top: 128,
      bottom: undefined,
      left: 408,
      maxHeight: 664,
    })
  })

  it('flips above a button near the bottom edge, and scrolls when even that room is short', () => {
    const near = LayoutDom.menuPlacement({ anchor: button(1200, 700), menu: { width: 220, height: 420 }, viewport })
    expect(near.top).toBeUndefined()
    expect(near.bottom).toBe(100)
    expect(near.maxHeight).toBe(692)
    const tall = LayoutDom.menuPlacement({ anchor: button(600, 300), menu: { width: 220, height: 2000 }, viewport })
    expect(tall.maxHeight).toBeLessThan(800)
  })

  it('shifts inside the window when right-aligning would cross its left edge', () => {
    expect(LayoutDom.menuPlacement({ anchor: button(20, 100), menu: { width: 220, height: 100 }, viewport }).left).toBe(8)
  })

  // Owner 2026-12-18: a right click's menu opens at the mouse, its top-left corner on the pointer (a desktop context menu).
  it("starts at a right click's pointer instead of right-aligning to a button", () => {
    const at = { left: 300, top: 200, right: 300, bottom: 200 }
    expect(LayoutDom.menuPlacement({ anchor: at, menu: { width: 220, height: 100 }, viewport, pointer: true })).toMatchObject({ top: 200, left: 300 })
  })
})
