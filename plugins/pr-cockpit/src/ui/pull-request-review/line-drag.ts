import { Subscription } from '@effect/ui'
import { processState } from '@notrecode/kernel/process-state'
import { Effect, Queue, Stream } from 'effect'
import { diffLineKey } from '../../domain/diff-placement.ts'
import type { DiffLineRef } from '../../domain/pull-request-review.ts'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { ReviewMessage } from './pull-request-review-message.ts'

const LINE_DRAG_SUBSCRIPTION = 'line-drag'
export const LINE_BUTTON_SELECTOR = '[data-pr-line-button]'
export const LINE_HUNK_SELECTOR = '[data-diff-hunk-block]'
export const LINE_ROW_SELECTOR = '[data-diff-row]'

const pressedButtonAt = (doc: Document, key: string, x: number, y: number): Element | null => {
  const hit = doc.elementFromPoint(x, y)?.closest(LINE_BUTTON_SELECTOR) ?? null
  return hit !== null && hit.getAttribute('data-pr-line-button') === key ? hit : null
}

const verticalDistance = (element: Element, y: number): number => {
  const box = element.getBoundingClientRect()
  return y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0
}

const pressedButtonNear = (doc: Document, key: string, y: number): Element | null => {
  let nearest: Element | null = null
  let nearestDistance = Number.POSITIVE_INFINITY
  for (const element of Array.from(doc.querySelectorAll(LINE_BUTTON_SELECTOR))) {
    if (element.getAttribute('data-pr-line-button') !== key) {
      continue
    }
    const distance = verticalDistance(element, y)
    if (distance < nearestDistance) {
      nearest = element
      nearestDistance = distance
    }
  }
  return nearest
}

interface LineDragStart {
  readonly key: string
  readonly held: Element | null
  readonly x: number
  readonly y: number
}

interface LineDragState {
  pendingStart: LineDragStart | null
  removeClickGuard: (() => void) | null
}

const dragState = processState<LineDragState>({
  key: '@notrecode/pr-cockpit/line-drag#state',
  make: () => ({ pendingStart: null, removeClickGuard: null }),
})

// oxlint-disable-next-line antislop/no-export-bag -- the line drag seam: the detail panel and line comment button use its selectors, drag start, pointer lines, stream and subscription, as the drag tests do
export const rememberLineDragStart = (key: string, x: number, y: number): void => {
  const doc = globalThis.document
  const held = doc === undefined || typeof doc.elementFromPoint !== 'function' ? null : pressedButtonAt(doc, key, x, y)
  dragState.pendingStart = { key, held, x, y }
}

export interface PointerRowBox {
  readonly ref: DiffLineRef
  readonly top: number
  readonly bottom: number
  readonly left?: number
  readonly right?: number
}

export const lineAtPointerY = (rows: ReadonlyArray<PointerRowBox>, y: number): DiffLineRef | null => {
  if (rows.length === 0) {
    return null
  }
  let low = 0
  let high = rows.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    const row = rows[middle]
    if (row !== undefined && row.top <= y) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return (rows[found === -1 ? 0 : found] ?? rows[0])?.ref ?? null
}

export const lineAtPointer = (rows: ReadonlyArray<PointerRowBox>, x: number | undefined, y: number): DiffLineRef | null => {
  if (rows.length === 0) {
    return null
  }
  if (x === undefined) {
    return lineAtPointerY(rows, y)
  }
  const bounded = rows.filter(
    (row): row is PointerRowBox & { readonly left: number; readonly right: number } => row.left !== undefined && row.right !== undefined,
  )
  if (bounded.length === 0) {
    return lineAtPointerY(rows, y)
  }
  let leftEdge = Number.POSITIVE_INFINITY
  let rightEdge = Number.NEGATIVE_INFINITY
  let hasNarrow = false
  for (const row of bounded) {
    if (row.left < leftEdge) {
      leftEdge = row.left
    }
    if (row.right > rightEdge) {
      rightEdge = row.right
    }
  }
  const span = rightEdge - leftEdge
  if (span <= 0) {
    return lineAtPointerY(rows, y)
  }
  for (const row of bounded) {
    if (row.right - row.left <= span * 0.75) {
      hasNarrow = true
      break
    }
  }
  if (!hasNarrow) {
    return lineAtPointerY(rows, y)
  }
  const split = leftEdge + span / 2
  const rightColumn = x >= split
  let aboveRef: DiffLineRef | null = null
  let aboveBottom = Number.NEGATIVE_INFINITY
  let belowRef: DiffLineRef | null = null
  let belowTop = Number.POSITIVE_INFINITY
  for (const row of bounded) {
    const center = (row.left + row.right) / 2
    if (rightColumn ? center < split : center >= split) {
      continue
    }
    if (row.top <= y && y < row.bottom) {
      return row.ref
    }
    if (row.bottom <= y) {
      if (row.bottom > aboveBottom) {
        aboveBottom = row.bottom
        aboveRef = row.ref
      }
    } else if (row.top < belowTop) {
      belowTop = row.top
      belowRef = row.ref
    }
  }
  return aboveRef ?? belowRef
}

const readRef = (element: Element): DiffLineRef | null => {
  const side = element.getAttribute('data-diff-row-side')
  const line = Number(element.getAttribute('data-diff-row-line'))
  if ((side !== 'old' && side !== 'new') || !Number.isInteger(line) || line < 1) {
    return null
  }
  return { side, line }
}

const rowBoxesOf = (hunk: Element): ReadonlyArray<PointerRowBox> =>
  Array.from(hunk.querySelectorAll(LINE_ROW_SELECTOR)).flatMap(element => {
    const ref = readRef(element)
    if (ref === null) {
      return []
    }
    const box = element.getBoundingClientRect()
    return [{ ref, top: box.top, bottom: box.bottom, left: box.left, right: box.right }]
  })

const keyOf = (ref: DiffLineRef): string => diffLineKey('', ref)

const guardCancelledClick = (doc: Document): void => {
  dragState.removeClickGuard?.()
  let timer: ReturnType<typeof setTimeout> | undefined
  const cleanup = () => {
    doc.removeEventListener('click', onClick, true)
    doc.removeEventListener('pointerup', onRelease, true)
    doc.removeEventListener('pointercancel', onRelease, true)
    doc.removeEventListener('pointerdown', onDown, true)
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (dragState.removeClickGuard === cleanup) {
      dragState.removeClickGuard = null
    }
  }
  const onClick = (event: Event) => {
    const detail = 'detail' in event && typeof event.detail === 'number' ? event.detail : 0
    if (detail === 0) {
      return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    cleanup()
  }
  const onRelease = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    timer = setTimeout(cleanup, 0)
  }
  const onDown = () => cleanup()
  doc.addEventListener('click', onClick, true)
  doc.addEventListener('pointerup', onRelease, true)
  doc.addEventListener('pointercancel', onRelease, true)
  doc.addEventListener('pointerdown', onDown, true)
  dragState.removeClickGuard = cleanup
}

interface ClosestElement {
  getAttribute(name: string): string | null
}

interface ClosestTarget {
  closest(selector: string): ClosestElement | null
}

const isClosestTarget = (value: unknown): value is ClosestTarget => {
  if (typeof value !== 'object' || value === null || !('closest' in value)) {
    return false
  }
  return typeof value.closest === 'function'
}

const targetIsButton = (target: EventTarget | null, key: string, button: Element | null): boolean => {
  if (!isClosestTarget(target)) {
    return false
  }
  const hit = target.closest(LINE_BUTTON_SELECTOR)
  return hit !== null && (hit === button || hit.getAttribute('data-pr-line-button') === key)
}

interface PointerDetails {
  readonly pointerType: string | undefined
  readonly clientX: number | undefined
  readonly clientY: number | undefined
  readonly buttons: number | undefined
}

const pointerOf = (event: Event): PointerDetails => ({
  pointerType: 'pointerType' in event && typeof event.pointerType === 'string' ? event.pointerType : undefined,
  clientX: 'clientX' in event && typeof event.clientX === 'number' ? event.clientX : undefined,
  clientY: 'clientY' in event && typeof event.clientY === 'number' ? event.clientY : undefined,
  buttons: 'buttons' in event && typeof event.buttons === 'number' ? event.buttons : undefined,
})

const keyOfEvent = (event: Event): string | null => ('key' in event && typeof event.key === 'string' ? event.key : null)

export const lineDragStream = (options: { readonly path: string; readonly from: DiffLineRef }) =>
  Stream.callback<ReviewMessage>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const doc = globalThis.document
        const win = globalThis.window
        if (doc === undefined) {
          return () => {}
        }
        const key = diffLineKey(options.path, options.from)
        let active = true
        let lastKey = keyOf(options.from)
        const start = dragState.pendingStart?.key === key ? dragState.pendingStart : null
        dragState.pendingStart = null
        let lastX = start?.x ?? 0
        let lastY = start?.y ?? 0
        let held: Element | null = start?.held ?? null
        if (held !== null && held.isConnected === false) {
          held = pressedButtonNear(doc, key, lastY)
        }
        const hunk: Element | null = held?.closest(LINE_HUNK_SELECTOR) ?? null
        const listeners: Array<readonly [EventTarget, string, EventListener, boolean]> = []

        const cleanup = () => {
          if (!active) {
            return
          }
          active = false
          for (const [target, type, listener, capture] of listeners) {
            target.removeEventListener(type, listener, capture)
          }
          listeners.length = 0
        }

        const current = (x: number, y: number): DiffLineRef | null => {
          if (hunk === null) {
            return null
          }
          const rows = rowBoxesOf(hunk)
          return rows.length === 0 ? null : lineAtPointer(rows, x, y)
        }

        const moveTo = (x: number, y: number) => {
          if (!active) {
            return
          }
          lastX = x
          lastY = y
          const ref = current(x, y)
          if (ref === null) {
            return
          }
          const next = keyOf(ref)
          if (next === lastKey) {
            return
          }
          lastKey = next
          Queue.offerUnsafe(queue, ReviewMessage.MovedLineDrag({ ref }))
        }

        const finish = (message: ReviewMessage) => {
          if (!active) {
            return
          }
          cleanup()
          Queue.offerUnsafe(queue, message)
        }

        const cancel = () => {
          if (!active) {
            return
          }
          guardCancelledClick(doc)
          finish(ReviewMessage.CancelledLineDrag())
        }

        const onMove = (event: Event) => {
          const pointer = pointerOf(event)
          if (pointer.pointerType !== undefined && pointer.pointerType !== '' && pointer.pointerType !== 'mouse') {
            return
          }
          if (pointer.buttons === 0) {
            cancel()
            return
          }
          if (pointer.clientY !== undefined) {
            moveTo(pointer.clientX ?? lastX, pointer.clientY)
          }
        }
        const onUp = (event: Event) => {
          const pointer = pointerOf(event)
          if (pointer.pointerType === 'touch' || pointer.pointerType === 'pen') {
            return
          }
          const x = pointer.clientX ?? lastX
          const y = pointer.clientY ?? lastY
          const ref = current(x, y) ?? options.from
          finish(
            ReviewMessage.ReleasedLineDrag({
              to: ref,
              overPressedButton: targetIsButton(event.target, key, held),
            }),
          )
        }
        const onCancel = () => cancel()
        const onKey = (event: Event) => {
          if (keyOfEvent(event) === 'Escape') {
            cancel()
          }
        }
        const onScroll = () => moveTo(lastX, lastY)
        const onBlur = () => cancel()
        const onContextMenu = () => cancel()

        const listen = (target: EventTarget, type: string, listener: EventListener) => {
          target.addEventListener(type, listener, true)
          listeners.push([target, type, listener, true])
        }
        listen(doc, 'pointermove', onMove)
        listen(doc, 'pointerup', onUp)
        listen(doc, 'pointercancel', onCancel)
        listen(doc, 'keydown', onKey)
        listen(doc, 'scroll', onScroll)
        listen(doc, 'contextmenu', onContextMenu)
        if (win !== undefined) {
          listen(win, 'blur', onBlur)
        }
        return cleanup
      }),
      cleanup => Effect.sync(cleanup),
    ),
  )

export const lineDragSubscription = (options: { readonly path: string; readonly from: DiffLineRef }) =>
  Subscription.make(LINE_DRAG_SUBSCRIPTION, [options.path, options.from.side, options.from.line], () =>
    lineDragStream(options).pipe(Stream.map(message => PullRequestDetailPanelMessage.GotReviewMessage({ message }))),
  )
