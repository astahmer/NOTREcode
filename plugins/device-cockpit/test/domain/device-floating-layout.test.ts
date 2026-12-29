import { describe, expect, it } from '@effect/vitest'
import {
  choiceAfterMove,
  choiceAfterResize,
  clampFloatingRect,
  computeFloatingRect,
  defaultFloatingRect,
  defaultFloatingSize,
  dragFloatingRect,
  emptyFloatingChoice,
  floatingAspect,
  floatingCornerRadius,
  floatingDragHandleInset,
  floatingDragHandleSize,
  floatingLimits,
  floatingMinimumSize,
  floatingPageAllowsAutoShow,
  floatingPictureAspect,
  floatingPillOffset,
  moveFloatingRect,
  resizeFloatingRect,
  reshapeFloatingRect,
} from '../../src/domain/device-floating-layout.ts'
import type { FloatingBounds, FloatingRect } from '../../src/domain/device-floating-layout.ts'

const bounds: FloatingBounds = { left: 0, top: 0, width: 1000, height: 800 }
const ios = floatingAspect('ios')
const android = floatingAspect('android')

const rect = (left: number, top: number, width: number, height: number): FloatingRect => ({ left, top, width, height })

describe('floating window layout', () => {
  it('uses the smaller of 320 and the width of a 320 high picture as default width, then enforces the minimum', () => {
    expect(defaultFloatingSize(ios)).toEqual({ width: 150, height: 325 })
    expect(defaultFloatingSize(android).width).toBe(150)
    expect(defaultFloatingSize(2)).toEqual({ width: 320, height: 160 })
    expect(floatingMinimumSize(1)).toEqual({ width: 240, height: 240 })
    expect(floatingMinimumSize(0.5)).toEqual({ width: 150, height: 300 })
    expect(floatingMinimumSize(2)).toEqual({ width: 300, height: 150 })
  })

  it('places a new window 12 px from the lower-right corner and clamps it inside the container margins', () => {
    const placed = defaultFloatingRect(bounds, ios)
    expect(placed).toEqual({ left: 1000 - 12 - 150, top: 800 - 12 - 325, width: 150, height: 325 })
    const clamped = clampFloatingRect(rect(-40, 2000, 150, 325), bounds, ios)
    expect(clamped).toEqual({ left: 12, top: 800 - 12 - 325, width: 150, height: 325 })
    const shrunk = clampFloatingRect(rect(500, 300, 900, 1900), bounds, ios)
    expect(shrunk).toEqual({ left: 500, top: 24, width: 353, height: 765 })
  })

  it('leaves room for the drag bar at the top when moved up and when the area shrinks', () => {
    const start = rect(300, 200, 150, 325)
    expect(moveFloatingRect(start, 0, -1000, bounds)).toEqual(rect(300, 24, 150, 325))
    const shrunk: FloatingBounds = { left: 0, top: 0, width: 1000, height: 430 }
    expect(clampFloatingRect(rect(300, 0, 150, 325), shrunk, ios).top).toBe(24)
    expect(computeFloatingRect(choiceAfterMove(emptyFloatingChoice, rect(300, 0, 150, 325)), shrunk, ios).top).toBe(24)
    expect(reshapeFloatingRect(rect(300, 0, 150, 325), choiceAfterResize(rect(300, 0, 150, 325)), shrunk, 0.75).rect.top).toBe(24)
    expect(resizeFloatingRect(rect(300, 0, 150, 325), 'n', { x: 0, y: 0 }, { x: 0, y: -100 }, shrunk, ios).top).toBe(24)
  })

  it('clamps a stored width per layout without discarding it when there is room', () => {
    const smallBounds: FloatingBounds = { left: 100, top: 50, width: 400, height: 500 }
    const kept = clampFloatingRect(rect(120, 80, 200, 433), smallBounds, ios)
    expect(kept.width).toBe(200)
    expect(kept.height).toBe(433)
    const limited = clampFloatingRect(rect(120, 80, 200, 433), { left: 0, top: 0, width: 220, height: 500 }, ios)
    expect(limited.width).toBe(196)
    expect(limited.height).toBe(425)
    expect(limited.left).toBe(12)
    expect(limited.top).toBe(500 - 12 - 425)
  })

  it('moves by drag delta only after the 6 px tap slop and stays inside the margins', () => {
    const start = rect(300, 200, 150, 325)
    expect(dragFloatingRect(start, { x: 10, y: 10 }, { x: 15, y: 14 }, bounds)).toEqual(start)
    expect(dragFloatingRect(start, { x: 10, y: 10 }, { x: 16, y: 10 }, bounds)).toEqual(moveFloatingRect(start, 6, 0, bounds))
    expect(moveFloatingRect(start, -1000, -1000, bounds)).toEqual(rect(12, 24, 150, 325))
    expect(moveFloatingRect(start, 1000, 1000, bounds)).toEqual(rect(1000 - 12 - 150, 800 - 12 - 325, 150, 325))
  })

  it('resizes with aspect kept and the opposite edge held still on each handle', () => {
    const start = rect(300, 200, 150, 325)
    const east = resizeFloatingRect(start, 'e', { x: 0, y: 0 }, { x: 50, y: 0 }, bounds, ios)
    expect(east).toEqual(rect(300, 200, 200, 433))
    const west = resizeFloatingRect(start, 'w', { x: 0, y: 0 }, { x: -50, y: 0 }, bounds, ios)
    expect(west).toEqual(rect(250, 200, 200, 433))
    const south = resizeFloatingRect(start, 's', { x: 0, y: 0 }, { x: 0, y: 100 }, bounds, ios)
    expect(south.width).toBe(196)
    expect(south.height).toBe(425)
    expect(south.left).toBe(300)
    expect(south.top).toBe(200)
    const north = resizeFloatingRect(start, 'n', { x: 0, y: 0 }, { x: 0, y: -100 }, bounds, ios)
    expect(north.width).toBe(196)
    expect(north.top + north.height).toBe(start.top + start.height)
    const northeast = resizeFloatingRect(start, 'ne', { x: 0, y: 0 }, { x: 50, y: -100 }, bounds, ios)
    expect(northeast.left).toBe(300)
    expect(northeast.top + northeast.height).toBe(200 + 325)
    expect(northeast.width).toBeGreaterThan(150)
  })

  it('clamps resizing to the minimum and the container maximum', () => {
    const start = rect(300, 200, 150, 325)
    const tooSmall = resizeFloatingRect(start, 'se', { x: 0, y: 0 }, { x: -500, y: -500 }, bounds, ios)
    expect(tooSmall).toEqual(rect(300, 200, 150, 325))
    const tooBig = resizeFloatingRect(start, 'e', { x: 0, y: 0 }, { x: 2000, y: 0 }, bounds, ios)
    const limits = floatingLimits(bounds, ios)
    expect(tooBig.width).toBe(Math.round(limits.maxWidth))
    expect(tooBig.height).toBe(Math.round(tooBig.width / ios))
    expect(tooBig.left + tooBig.width).toBeLessThanOrEqual(bounds.width - 12)
  })

  it('uses 12 px corners except dynamic Android corners based on the short side', () => {
    expect(floatingCornerRadius('ios', 150, 325)).toBe(12)
    expect(floatingCornerRadius('ios', 50, 100)).toBe(12)
    expect(floatingCornerRadius('android', 150, 325)).toBe(21)
    expect(floatingCornerRadius('android', 300, 650)).toBe(42)
    expect(floatingCornerRadius('android', 40, 80)).toBe(12)
  })

  it('keeps untouched windows lower-right across bounds changes and restores chosen place and width when space returns', () => {
    const wide: FloatingBounds = { left: 0, top: 0, width: 1000, height: 800 }
    const narrow: FloatingBounds = { left: 0, top: 0, width: 400, height: 400 }
    expect(computeFloatingRect(emptyFloatingChoice, wide, ios)).toEqual({ left: 838, top: 463, width: 150, height: 325 })
    expect(computeFloatingRect(emptyFloatingChoice, narrow, ios)).toEqual({ left: 238, top: 63, width: 150, height: 325 })
    expect(computeFloatingRect(emptyFloatingChoice, wide, ios)).toEqual({ left: 838, top: 463, width: 150, height: 325 })

    const chosen = choiceAfterResize({ left: 300, top: 200, width: 250, height: 542 })
    expect(computeFloatingRect(chosen, wide, ios)).toEqual({ left: 300, top: 200, width: 250, height: 542 })
    const squeezed = computeFloatingRect(chosen, narrow, ios)
    expect(squeezed.width).toBe(168)
    expect(squeezed.height).toBe(364)
    expect(computeFloatingRect(chosen, wide, ios)).toEqual({ left: 300, top: 200, width: 250, height: 542 })

    const moved = choiceAfterMove(emptyFloatingChoice, rect(700, 100, 150, 325))
    expect(moved).toEqual({ left: 700, top: 100, width: null })
    expect(computeFloatingRect(moved, narrow, ios).left).toBe(238)
    expect(computeFloatingRect(moved, wide, ios)).toEqual({ left: 700, top: 100, width: 150, height: 325 })
  })

  it('reshapes with the nearest corner kept and keeps a chosen width as far as the limits allow', () => {
    const bounds: FloatingBounds = { left: 0, top: 0, width: 1000, height: 800 }
    const phone = rect(700, 400, 150, 325)
    const untouched = reshapeFloatingRect(phone, emptyFloatingChoice, bounds, 0.75)
    expect(untouched.rect).toEqual({ left: 1000 - 12 - 240, top: 800 - 12 - 320, width: 240, height: 320 })
    expect(untouched.choice).toEqual(emptyFloatingChoice)

    const chosen = choiceAfterResize(phone)
    const ipad = reshapeFloatingRect(phone, chosen, bounds, 0.75)
    expect(ipad.rect).toEqual({ left: 670, top: 485, width: 180, height: 240 })
    expect(ipad.rect.left + ipad.rect.width).toBe(phone.left + phone.width)
    expect(ipad.rect.top + ipad.rect.height).toBe(phone.top + phone.height)
    expect(ipad.choice).toEqual({ left: 670, top: 485, width: 150 })

    const topLeft = rect(20, 20, 150, 325)
    const chosenTopLeft = choiceAfterResize(topLeft)
    const landscape = reshapeFloatingRect(topLeft, chosenTopLeft, bounds, 650 / 300)
    expect(landscape.rect.left).toBe(20)
    expect(landscape.rect.top).toBe(24)
    expect(landscape.rect.width).toBe(325)
    expect(landscape.rect.height).toBe(150)

    const huge = { left: 300, top: 200, width: 900, height: 1950 }
    const hugeChoice = choiceAfterResize(huge)
    const limited = reshapeFloatingRect(huge, hugeChoice, bounds, ios)
    expect(limited.rect.width).toBe(Math.round(floatingLimits(bounds, ios).maxWidth))
    expect(limited.choice.width).toBe(900)
  })

  it('takes the picture shape from the frame dimensions and orientation', () => {
    expect(floatingPictureAspect(300, 650, 'portrait')).toBe(300 / 650)
    expect(floatingPictureAspect(300, 650, 'portrait_upside_down')).toBe(300 / 650)
    expect(floatingPictureAspect(300, 650, 'landscape_left')).toBe(650 / 300)
    expect(floatingPictureAspect(650, 300, 'landscape_right')).toBe(650 / 300)
    expect(floatingPictureAspect(600, 800, 'portrait')).toBe(0.75)
    expect(floatingPictureAspect(0, 650, 'portrait')).toBeNull()
    expect(floatingPictureAspect(Number.NaN, 650, 'portrait')).toBeNull()
  })

  it('sets handle inset, coarse pointer sizes and the wide-page threshold', () => {
    expect(floatingDragHandleInset(12)).toBe(8)
    expect(floatingDragHandleInset(42)).toBe(23)
    expect(floatingDragHandleSize(false)).toBe(12)
    expect(floatingDragHandleSize(true)).toBe(32)
    expect(floatingPillOffset(false)).toBe(0)
    expect(floatingPillOffset(true)).toBe(10)
    expect(floatingPageAllowsAutoShow(980)).toBe(false)
    expect(floatingPageAllowsAutoShow(981)).toBe(true)
    expect(floatingPageAllowsAutoShow(1440)).toBe(true)
    expect(floatingPageAllowsAutoShow(390)).toBe(false)
  })
})
