import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  sideBySideAnchorInRowsOf,
  sideBySideCellScrollTransferOf,
  sideBySideClampedScroll,
  sideBySidePatchPressSideOf,
  sideBySidePlainPressOf,
  sideBySidePressSideOf,
  sideBySideScrollExtentOf,
  sideBySideScrollTransform,
  sideBySideTouchDownOf,
  sideBySideTouchMoveOf,
  sideBySideWheelScrollOf,
} from '../../../src/ui/pull-request-detail/side-by-side-scroll.ts'

const cell = (side: 'old' | 'new') => ({
  getAttribute: (name: string) => (name === 'data-diff-sbs-side' ? side : null),
})

const at = (overrides: Partial<Parameters<typeof sideBySideWheelScrollOf>[0]>) =>
  sideBySideWheelScrollOf({ scrollLeft: 0, max: 300, deltaX: 0, deltaY: 0, shiftKey: false, ...overrides })

const sideFor = (side: 'old' | 'new') => ({
  closest: (selector: string) => (selector === '[data-diff-sbs-cell][data-diff-sbs-side]' ? cell(side) : null),
})

describe('side by side sideways scroll', () => {
  it('takes the widest text past its own cell as the one extent of the file', () => {
    expect(sideBySideScrollExtentOf([])).toBe(0)
    expect(sideBySideScrollExtentOf([{ textWidth: 300, textInlineStart: 56, cellWidth: 414 }])).toBe(0)
    expect(sideBySideScrollExtentOf([{ textWidth: 500, textInlineStart: 56, cellWidth: 414 }])).toBe(142)
    expect(
      sideBySideScrollExtentOf([
        { textWidth: 300, textInlineStart: 56, cellWidth: 414 },
        { textWidth: 900, textInlineStart: 56, cellWidth: 414 },
        { textWidth: 600, textInlineStart: 56, cellWidth: 414 },
      ]),
    ).toBe(542)
  })

  it('moves only the text with one transform and leaves it alone at the start', () => {
    expect(sideBySideScrollTransform(0)).toBe('')
    expect(sideBySideScrollTransform(120)).toBe('translateX(-120px)')
  })

  it('brings a position past the new end back to the end and never below zero', () => {
    expect(sideBySideClampedScroll(500, 300)).toBe(300)
    expect(sideBySideClampedScroll(120, 300)).toBe(120)
    expect(sideBySideClampedScroll(-20, 300)).toBe(0)
    expect(sideBySideClampedScroll(120, 0)).toBe(0)
  })

  it('moves on a sideways wheel or Shift + wheel, keeps a mostly vertical wheel for the page, and stops at each end', () => {
    expect(at({ deltaX: 80 })).toBe(80)
    expect(at({ deltaX: -80, scrollLeft: 200 })).toBe(120)
    expect(at({ deltaX: 30, deltaY: 300 })).toBeNull()
    expect(at({ deltaX: 0, deltaY: 300 })).toBeNull()
    expect(at({ deltaX: 10, deltaY: 300, shiftKey: true })).toBe(300)
    expect(at({ deltaX: 0, deltaY: 90, shiftKey: true })).toBe(90)
    expect(at({ deltaX: 90, deltaY: 10, shiftKey: true })).toBe(90)
    expect(at({ deltaX: 0, deltaY: -90, shiftKey: true, scrollLeft: 200 })).toBe(110)
    expect(at({ deltaX: 80, scrollLeft: 300 })).toBeNull()
    expect(at({ deltaX: -80, scrollLeft: 0 })).toBeNull()
    expect(at({ deltaX: 80, scrollLeft: 290 })).toBe(300)
    expect(at({ deltaX: -80, scrollLeft: 20 })).toBe(0)
    expect(at({ deltaX: 80, max: 0 })).toBeNull()
  })

  it('names the side of the half a press starts in and no side outside the rows', () => {
    expect(sideBySidePressSideOf(sideFor('old'))).toBe('old')
    expect(sideBySidePressSideOf(sideFor('new'))).toBe('new')
    expect(sideBySidePressSideOf({ closest: () => null })).toBeNull()
    expect(
      sideBySidePressSideOf({
        closest: () => ({ getAttribute: () => 'other' }),
      }),
    ).toBeNull()
    expect(sideBySidePressSideOf(null)).toBeNull()
    expect(sideBySidePressSideOf('text')).toBeNull()
  })

  it('limits a press to the patch own cells and only counts a plain main press', () => {
    const oldCell = cell('old')
    const target = { closest: (selector: string) => (selector === '[data-diff-sbs-cell][data-diff-sbs-side]' ? oldCell : null) }
    expect(sideBySidePatchPressSideOf(target, { contains: value => value === oldCell })).toBe('old')
    expect(sideBySidePatchPressSideOf(target, { contains: () => false })).toBeNull()
    expect(sideBySidePlainPressOf({ button: 0 }, false)).toBe(true)
    expect(sideBySidePlainPressOf({ button: 0, ctrlKey: true }, false)).toBe(true)
    expect(sideBySidePlainPressOf({ button: 0, ctrlKey: true }, true)).toBe(false)
    expect(sideBySidePlainPressOf({ button: 2 }, false)).toBe(false)
    expect(sideBySidePlainPressOf({}, false)).toBe(false)
  })

  it('names a selection anchor outside the patch rows so it clears the limited half', () => {
    const row = { closest: (selector: string) => (selector === '[data-diff-sbs-row]' ? { getAttribute: () => null } : null) }
    const element = { nodeType: 1, closest: row.closest }
    const text = { nodeType: 3, parentElement: element }
    const inside: Parameters<typeof sideBySideAnchorInRowsOf>[1] = { contains: value => value === element }
    expect(sideBySideAnchorInRowsOf(element, inside)).toBe(true)
    expect(sideBySideAnchorInRowsOf(text, inside)).toBe(true)
    expect(sideBySideAnchorInRowsOf({ nodeType: 1, closest: () => null }, { contains: () => true })).toBe(false)
    expect(sideBySideAnchorInRowsOf(element, { contains: () => false })).toBe(false)
    expect(sideBySideAnchorInRowsOf(null, inside)).toBe(false)
  })

  it('moves a cell sideways scroll onto the shared scroller and holds it to the limits', () => {
    expect(sideBySideCellScrollTransferOf({ scrollLeft: 300, max: 800, cellScrollLeft: 0, cellScrollTop: 0 })).toEqual({
      scrollLeft: 300,
      resetCell: false,
    })
    expect(sideBySideCellScrollTransferOf({ scrollLeft: 300, max: 800, cellScrollLeft: 120, cellScrollTop: 0 })).toEqual({
      scrollLeft: 420,
      resetCell: true,
    })
    expect(sideBySideCellScrollTransferOf({ scrollLeft: 750, max: 800, cellScrollLeft: 120, cellScrollTop: 0 })).toEqual({
      scrollLeft: 800,
      resetCell: true,
    })
    expect(sideBySideCellScrollTransferOf({ scrollLeft: 30, max: 800, cellScrollLeft: -120, cellScrollTop: 0 })).toEqual({
      scrollLeft: 0,
      resetCell: true,
    })
    expect(sideBySideCellScrollTransferOf({ scrollLeft: 200, max: 800, cellScrollLeft: 0, cellScrollTop: 40 })).toEqual({
      scrollLeft: 200,
      resetCell: true,
    })
  })

  it('ends a sideways touch drag when a second finger arrives and ignores the pinch fingers after', () => {
    const first = sideBySideTouchDownOf(null, { pointerId: 1, clientX: 100, clientY: 50, scrollLeft: 200, isPrimary: true })
    expect(first).not.toBeNull()
    const moved = sideBySideTouchMoveOf(first, { pointerId: 1, clientX: 60, clientY: 52 }, 800)
    expect(moved).toMatchObject({ left: 240, cancel: true })
    expect(moved.touch?.axis).toBe('horizontal')
    const limited = sideBySideTouchMoveOf(first, { pointerId: 1, clientX: -700, clientY: 52 }, 800)
    expect(limited.left).toBe(800)
    const second = sideBySideTouchDownOf(moved.touch, { pointerId: 2, clientX: 70, clientY: 40, scrollLeft: 240, isPrimary: false })
    expect(second).toBeNull()
    expect(sideBySideTouchMoveOf(second, { pointerId: 1, clientX: 20, clientY: 52 }, 800)).toEqual({
      touch: null,
      left: null,
      cancel: false,
    })
    expect(sideBySideTouchDownOf(null, { pointerId: 2, clientX: 70, clientY: 40, scrollLeft: 0, isPrimary: false })).toBeNull()
    const vertical = sideBySideTouchMoveOf(first, { pointerId: 1, clientX: 102, clientY: 150 }, 800)
    expect(vertical).toMatchObject({ left: null, cancel: false })
    expect(vertical.touch?.axis).toBe('vertical')
  })
})
