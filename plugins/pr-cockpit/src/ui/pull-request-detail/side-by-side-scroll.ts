import { Component, Mount } from '@effect/ui'
import { Effect } from 'effect'

export type SideBySideSelectionSide = 'old' | 'new'

export interface SideBySideTextMeasure {
  readonly textWidth: number
  readonly textInlineStart: number
  readonly cellWidth: number
}

// oxlint-disable-next-line antislop/no-export-bag -- the side-by-side scroll seam: the files view and scroll tests share scroll extents, clamping, wheel, transforms, cell transfers, touch, presses, anchors and the scroller
export const sideBySideScrollExtentOf = (measures: ReadonlyArray<SideBySideTextMeasure>): number => {
  let extent = 0
  for (const measure of measures) {
    const needed = measure.textWidth + measure.textInlineStart - measure.cellWidth
    if (needed > extent) {
      extent = needed
    }
  }
  return extent
}

export const sideBySideClampedScroll = (scrollLeft: number, extent: number): number => Math.min(Math.max(0, scrollLeft), Math.max(0, extent))

export interface SideBySideWheel {
  readonly scrollLeft: number
  readonly max: number
  readonly deltaX: number
  readonly deltaY: number
  readonly shiftKey: boolean
}

export const sideBySideWheelScrollOf = ({ scrollLeft, max, deltaX, deltaY, shiftKey }: SideBySideWheel): number | null => {
  const limit = Math.max(0, max)
  if (limit <= 0) {
    return null
  }
  const absX = Math.abs(deltaX)
  const absY = Math.abs(deltaY)
  const delta = absX > absY ? deltaX : shiftKey ? deltaY : 0
  if (delta === 0) {
    return null
  }
  if ((delta > 0 && scrollLeft >= limit - 0.5) || (delta < 0 && scrollLeft <= 0.5)) {
    return null
  }
  return sideBySideClampedScroll(scrollLeft + delta, limit)
}

export const sideBySideScrollTransform = (scrollLeft: number): string => (scrollLeft === 0 ? '' : `translateX(${-scrollLeft}px)`)

export interface SideBySideCellScrollTransfer {
  readonly scrollLeft: number
  readonly resetCell: boolean
}

export const sideBySideCellScrollTransferOf = (input: {
  readonly scrollLeft: number
  readonly max: number
  readonly cellScrollLeft: number
  readonly cellScrollTop: number
}): SideBySideCellScrollTransfer => {
  if (input.cellScrollLeft === 0 && input.cellScrollTop === 0) {
    return { scrollLeft: input.scrollLeft, resetCell: false }
  }
  return {
    scrollLeft: input.cellScrollLeft === 0 ? input.scrollLeft : sideBySideClampedScroll(input.scrollLeft + input.cellScrollLeft, input.max),
    resetCell: true,
  }
}

export interface SideBySideTouchState {
  readonly pointerId: number
  readonly startX: number
  readonly startY: number
  readonly startLeft: number
  readonly axis: 'none' | 'horizontal' | 'vertical'
}

export interface SideBySideTouchStart {
  readonly pointerId: number
  readonly clientX: number
  readonly clientY: number
  readonly scrollLeft: number
  readonly isPrimary: boolean
}

export const sideBySideTouchDownOf = (current: SideBySideTouchState | null, touch: SideBySideTouchStart): SideBySideTouchState | null =>
  current !== null || !touch.isPrimary
    ? null
    : {
        pointerId: touch.pointerId,
        startX: touch.clientX,
        startY: touch.clientY,
        startLeft: touch.scrollLeft,
        axis: 'none',
      }

export interface SideBySideTouchMove {
  readonly pointerId: number
  readonly clientX: number
  readonly clientY: number
}

export interface SideBySideTouchMoveResult {
  readonly touch: SideBySideTouchState | null
  readonly left: number | null
  readonly cancel: boolean
}

export const sideBySideTouchMoveOf = (touch: SideBySideTouchState | null, move: SideBySideTouchMove, max: number): SideBySideTouchMoveResult => {
  if (touch === null || move.pointerId !== touch.pointerId) {
    return { touch, left: null, cancel: false }
  }
  if (touch.axis === 'vertical') {
    return { touch, left: null, cancel: false }
  }
  const dx = move.clientX - touch.startX
  const dy = move.clientY - touch.startY
  if (touch.axis === 'none') {
    if (Math.abs(dx) < 6 && Math.abs(dy) < 6) {
      return { touch, left: null, cancel: false }
    }
    if (Math.abs(dx) <= Math.abs(dy)) {
      return { touch: { ...touch, axis: 'vertical' }, left: null, cancel: false }
    }
    const horizontal = { ...touch, axis: 'horizontal' as const }
    return { touch: horizontal, left: sideBySideClampedScroll(touch.startLeft - dx, max), cancel: true }
  }
  return { touch, left: sideBySideClampedScroll(touch.startLeft - dx, max), cancel: true }
}

export const sideBySidePlainPressOf = (
  press: { readonly button?: number; readonly ctrlKey?: boolean },
  mac = globalThis.navigator?.platform?.toLowerCase().includes('mac') === true,
): boolean => press.button === 0 && !(mac && press.ctrlKey === true)

interface ClosestElement {
  getAttribute(name: string): string | null
}

interface ClosestTarget {
  closest(selector: string): ClosestElement | null
}

type PressTarget = ClosestTarget | EventTarget | string | null

type PatchContained = ClosestElement | ClosestTarget | EventTarget | null

interface PatchContains {
  contains(value: PatchContained): boolean
}

const isClosestTarget = (value: unknown): value is ClosestTarget => {
  if (typeof value !== 'object' || value === null || !('closest' in value)) {
    return false
  }
  return typeof value.closest === 'function'
}

export const sideBySidePressSideOf = (target: PressTarget): SideBySideSelectionSide | null => {
  if (!isClosestTarget(target)) {
    return null
  }
  const cell = target.closest('[data-diff-sbs-cell][data-diff-sbs-side]')
  if (cell === null) {
    return null
  }
  const side = cell.getAttribute('data-diff-sbs-side')
  return side === 'old' || side === 'new' ? side : null
}

export const sideBySidePatchPressSideOf = (target: PressTarget, patch: PatchContains): SideBySideSelectionSide | null => {
  if (!isClosestTarget(target)) {
    return null
  }
  const cell = target.closest('[data-diff-sbs-cell][data-diff-sbs-side]')
  if (cell === null || !patch.contains(cell)) {
    return null
  }
  const side = cell.getAttribute('data-diff-sbs-side')
  return side === 'old' || side === 'new' ? side : null
}

interface AnchorCandidate {
  readonly nodeType?: number
  readonly parentElement?: AnchorCandidate | null
  readonly closest?: (selector: string) => ClosestElement | null
}

export const sideBySideAnchorInRowsOf = (anchor: AnchorCandidate | null, patch: PatchContains): boolean => {
  if (typeof anchor !== 'object' || anchor === null) {
    return false
  }
  const candidate = 'nodeType' in anchor && anchor.nodeType === 1 ? anchor : 'parentElement' in anchor ? anchor.parentElement : null
  if (!isClosestTarget(candidate) || candidate.closest(ROW_SELECTOR) === null) {
    return false
  }
  return patch.contains(candidate)
}

const SELECT_ATTRIBUTE = 'data-diff-sbs-select'
const SCROLL_TEXT_SELECTOR = '[data-diff-sbs-cell][data-diff-line] [data-diff-text]'
const ROW_SELECTOR = '[data-diff-sbs-row]'
const CELL_SELECTOR = '[data-diff-sbs-cell][data-diff-line]'
const TEXT_SELECTOR = '[data-diff-text]'
const SPACER_SELECTOR = '[data-diff-sbs-scroller-spacer]'

interface ScrollCell {
  scrollLeft: number
  scrollTop: number
  matches(selector: string): boolean
}

const isScrollCell = (value: unknown): value is ScrollCell =>
  typeof value === 'object' &&
  value !== null &&
  'matches' in value &&
  typeof value.matches === 'function' &&
  'scrollLeft' in value &&
  typeof value.scrollLeft === 'number' &&
  'scrollTop' in value &&
  typeof value.scrollTop === 'number'

const isDomNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && 'nodeType' in value && typeof value.nodeType === 'number'

const targetInRows = (target: PressTarget): boolean => isClosestTarget(target) && target.closest(ROW_SELECTOR) !== null

const attachSideBySideSelection = (node: HTMLElement): (() => void) => {
  const doc = node.ownerDocument
  const win = doc?.defaultView ?? globalThis.window
  const contains = (value: PatchContained): boolean => isDomNode(value) && node.contains(value)
  const patch: PatchContains = { contains }
  const clear = () => node.removeAttribute(SELECT_ATTRIBUTE)
  const onPointerDown = (event: PointerEvent) => {
    if (!sideBySidePlainPressOf(event)) {
      return
    }
    const side = sideBySidePatchPressSideOf(event.target, patch)
    if (side === null) {
      clear()
    } else {
      node.setAttribute(SELECT_ATTRIBUTE, side)
    }
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
      clear()
    }
  }
  const onSelectionChange = () => {
    if (!sideBySideAnchorInRowsOf(doc?.getSelection()?.anchorNode ?? null, patch)) {
      clear()
    }
  }
  doc?.addEventListener('pointerdown', onPointerDown, true)
  doc?.addEventListener('selectionchange', onSelectionChange)
  win?.addEventListener('keydown', onKeyDown, true)
  return () => {
    doc?.removeEventListener('pointerdown', onPointerDown, true)
    doc?.removeEventListener('selectionchange', onSelectionChange)
    win?.removeEventListener('keydown', onKeyDown, true)
    clear()
  }
}

const attachSideBySideScroller = (node: HTMLElement): (() => void) => {
  const patch = node.closest<HTMLElement>('[data-diff-patch]')
  const spacer = node.querySelector<HTMLElement>(SPACER_SELECTOR)
  if (patch === null || spacer === null) {
    return () => {}
  }
  let frame: number | null = null
  let disposed = false
  let touch: SideBySideTouchState | null = null
  const maxScroll = () => Math.max(0, node.scrollWidth - node.clientWidth)

  const applyTextTransform = (left: number) => {
    const transform = sideBySideScrollTransform(left)
    for (const text of patch.querySelectorAll<HTMLElement>(SCROLL_TEXT_SELECTOR)) {
      if (text.style.transform !== transform) {
        text.style.transform = transform
      }
    }
  }

  const measure = () => {
    frame = null
    if (disposed) {
      return
    }
    const patchWidth = patch.clientWidth
    const currentLeft = node.scrollLeft
    const measures: Array<SideBySideTextMeasure> = []
    for (const cell of patch.querySelectorAll<HTMLElement>(CELL_SELECTOR)) {
      const text = cell.querySelector<HTMLElement>(TEXT_SELECTOR)
      if (text === null) {
        continue
      }
      measures.push({
        textWidth: text.getBoundingClientRect().width,
        textInlineStart: text.offsetLeft,
        cellWidth: cell.clientWidth,
      })
    }
    const extent = Math.ceil(sideBySideScrollExtentOf(measures))
    const clamped = sideBySideClampedScroll(currentLeft, extent)
    const display = extent > 0 ? 'block' : 'none'
    if (node.style.display !== display) {
      node.style.display = display
    }
    const spacerWidth = extent > 0 ? `${Math.ceil(patchWidth + extent)}px` : '0px'
    if (spacer.style.width !== spacerWidth) {
      spacer.style.width = spacerWidth
    }
    if (extent > 0) {
      if (Math.abs(node.scrollLeft - clamped) > 0.5) {
        node.scrollLeft = clamped
      }
      applyTextTransform(clamped)
    } else {
      if (node.scrollLeft !== 0) {
        node.scrollLeft = 0
      }
      applyTextTransform(0)
    }
  }

  const scheduleMeasure = () => {
    if (frame !== null || disposed) {
      return
    }
    frame = requestAnimationFrame(() => {
      frame = null
      measure()
    })
  }

  const onScroll = () => {
    if (disposed) {
      return
    }
    applyTextTransform(node.scrollLeft)
  }

  const onCellScroll = (event: Event) => {
    if (disposed) {
      return
    }
    const cell = event.target
    if (!isScrollCell(cell) || !cell.matches(CELL_SELECTOR)) {
      return
    }
    const transfer = sideBySideCellScrollTransferOf({
      scrollLeft: node.scrollLeft,
      max: maxScroll(),
      cellScrollLeft: cell.scrollLeft,
      cellScrollTop: cell.scrollTop,
    })
    if (!transfer.resetCell) {
      return
    }
    if (transfer.scrollLeft !== node.scrollLeft) {
      node.scrollLeft = transfer.scrollLeft
    }
    applyTextTransform(transfer.scrollLeft)
    if (cell.scrollLeft !== 0) {
      cell.scrollLeft = 0
    }
    if (cell.scrollTop !== 0) {
      cell.scrollTop = 0
    }
  }

  const onWheel = (event: WheelEvent) => {
    if (!targetInRows(event.target)) {
      return
    }
    const next = sideBySideWheelScrollOf({
      scrollLeft: node.scrollLeft,
      max: maxScroll(),
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      shiftKey: event.shiftKey,
    })
    if (next === null) {
      return
    }
    event.preventDefault()
    node.scrollLeft = next
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') {
      return
    }
    if (touch !== null || !event.isPrimary) {
      touch = null
      return
    }
    if (!isDomNode(event.target) || !patch.contains(event.target) || !targetInRows(event.target)) {
      return
    }
    touch = sideBySideTouchDownOf(null, {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      scrollLeft: node.scrollLeft,
      isPrimary: event.isPrimary,
    })
  }

  const onPointerMove = (event: PointerEvent) => {
    if (touch === null || event.pointerId !== touch.pointerId) {
      return
    }
    const move = sideBySideTouchMoveOf(touch, event, maxScroll())
    touch = move.touch
    if (move.cancel && event.cancelable) {
      event.preventDefault()
    }
    if (move.left !== null) {
      node.scrollLeft = move.left
    }
  }

  const onPointerEnd = (event: PointerEvent) => {
    if (touch !== null && event.pointerId === touch.pointerId) {
      touch = null
    }
  }

  const observer = new ResizeObserver(scheduleMeasure)
  observer.observe(patch)
  const mutation = new MutationObserver(() => {
    applyTextTransform(node.scrollLeft)
    scheduleMeasure()
  })
  mutation.observe(patch, { childList: true, subtree: true, characterData: true })
  const fonts = globalThis.document?.fonts
  const onFonts = () => scheduleMeasure()
  fonts?.addEventListener('loadingdone', onFonts)
  void fonts?.ready.then(() => scheduleMeasure())
  node.addEventListener('scroll', onScroll, { passive: true })
  patch.addEventListener('scroll', onCellScroll, true)
  patch.addEventListener('wheel', onWheel, { passive: false })
  const win = globalThis.window
  win?.addEventListener('pointerdown', onPointerDown, { passive: true })
  win?.addEventListener('pointermove', onPointerMove, { passive: false })
  win?.addEventListener('pointerup', onPointerEnd)
  win?.addEventListener('pointercancel', onPointerEnd)
  measure()

  return () => {
    disposed = true
    if (frame !== null) {
      cancelAnimationFrame(frame)
      frame = null
    }
    observer.disconnect()
    mutation.disconnect()
    fonts?.removeEventListener('loadingdone', onFonts)
    node.removeEventListener('scroll', onScroll)
    patch.removeEventListener('scroll', onCellScroll, true)
    patch.removeEventListener('wheel', onWheel)
    win?.removeEventListener('pointerdown', onPointerDown)
    win?.removeEventListener('pointermove', onPointerMove)
    win?.removeEventListener('pointerup', onPointerEnd)
    win?.removeEventListener('pointercancel', onPointerEnd)
    for (const text of patch.querySelectorAll<HTMLElement>(SCROLL_TEXT_SELECTOR)) {
      text.style.transform = ''
    }
  }
}

export const SideBySideSelection = Mount.make('SideBySideSelection', { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => attachSideBySideSelection(node)),
    cleanup => Effect.sync(cleanup),
  ).pipe(Effect.as(Component.noop)),
)

export const SideBySideScroller = Mount.make('SideBySideScroller', { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => attachSideBySideScroller(node)),
    cleanup => Effect.sync(cleanup),
  ).pipe(Effect.as(Component.noop)),
)
