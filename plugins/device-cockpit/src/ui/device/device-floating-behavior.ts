import { Mount } from '@effect/ui'
import { Effect, Queue, Schema, Stream } from 'effect'
import { dragFloatingRect, FLOATING_TAP_SLOP, isFloatingResizeHandle, resizeFloatingRect } from '../../domain/device-floating-layout.ts'
import type { FloatingBounds, FloatingRect } from '../../domain/device-floating-layout.ts'
import { DeviceFloatingMessage, FloatingRectSchema } from './device-floating-message.ts'
import { forgetFloatingPictureShape, subscribeFloatingPictureShape } from './device-floating-picture.ts'

const sameRect = (left: FloatingRect | null, right: FloatingRect): boolean =>
  left !== null && left.left === right.left && left.top === right.top && left.width === right.width && left.height === right.height

const isElement = (value: EventTarget | null): value is Element =>
  value !== null && typeof value === 'object' && Object.prototype.isPrototypeOf.call(Element.prototype, value)

const isNode = (value: EventTarget | null): value is Node =>
  value !== null && typeof value === 'object' && Object.prototype.isPrototypeOf.call(Node.prototype, value)

const windowBounds = (): FloatingBounds => {
  const width = typeof globalThis.innerWidth === 'number' && globalThis.innerWidth > 0 ? globalThis.innerWidth : 1
  const height = typeof globalThis.innerHeight === 'number' && globalThis.innerHeight > 0 ? globalThis.innerHeight : 1
  return { left: 0, top: 0, width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) }
}

const scrollContainerOf = (element: HTMLElement): HTMLElement | null => {
  const panel = element.closest<HTMLElement>('[data-thread-panel]')
  if (panel === null) {
    return null
  }
  let node = element.parentElement
  while (node !== null && node !== panel) {
    const style = getComputedStyle(node)
    if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
      return node
    }
    node = node.parentElement
  }
  return panel
}

const measureBounds = (element: HTMLElement): FloatingBounds => {
  const panel = element.closest<HTMLElement>('[data-thread-panel]')
  const conversation = scrollContainerOf(element)
  for (const container of [conversation, panel]) {
    if (container === null) {
      continue
    }
    const rect = container.getBoundingClientRect()
    if (rect.width > 1 && rect.height > 1) {
      return {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }
    }
  }
  return windowBounds()
}

export const DeviceFloatingBehavior = Mount.makeStream(
  'DeviceFloatingWindowBehavior',
  {
    args: {
      pictureKey: Schema.String,
      aspect: Schema.Finite,
      rect: Schema.NullOr(FloatingRectSchema),
      pillOpen: Schema.Boolean,
    },
  },
  (element: HTMLElement, initialArgs, changes) =>
    Stream.callback<DeviceFloatingMessage>(queue =>
      Effect.gen(function* () {
        let args = { ...initialArgs }
        let endGesture: (() => void) | null = null
        let gesture: 'move' | 'resize' | null = null
        let dragActive = false
        let pendingAspect: number | null = null
        let unsubscribeShape: (() => void) | null = null
        let suppressNextClick = false
        let suppressTimer: ReturnType<typeof globalThis.setTimeout> | null = null
        const sendBounds = (): void => {
          Queue.offerUnsafe(queue, DeviceFloatingMessage.WindowBounds({ bounds: measureBounds(element) }))
        }
        const group = element.querySelector<HTMLElement>('[data-floating-handle-group]')
        const pill = element.querySelector<HTMLElement>('[data-floating-pill]')
        const inside = (target: EventTarget | null): boolean => isNode(target) && (group?.contains(target) === true || pill?.contains(target) === true)
        const notifyPill = (open: boolean): void => {
          if (group === null) {
            return
          }
          Queue.offerUnsafe(queue, DeviceFloatingMessage.PillOpenChanged({ open }))
        }
        const applyShape = (aspect: number): void => {
          if (aspect === args.aspect) {
            return
          }
          if (gesture === 'resize') {
            pendingAspect = aspect
            return
          }
          Queue.offerUnsafe(queue, DeviceFloatingMessage.PictureShapeChanged({ aspect }))
        }
        const listenShape = (): void => {
          unsubscribeShape?.()
          unsubscribeShape = subscribeFloatingPictureShape(args.pictureKey, applyShape)
        }
        const flushPendingShape = (): void => {
          if (pendingAspect === null) {
            return
          }
          if (pendingAspect !== args.aspect) {
            Queue.offerUnsafe(queue, DeviceFloatingMessage.PictureShapeChanged({ aspect: pendingAspect }))
          }
          pendingAspect = null
        }

        const onPointerEnter = (event: PointerEvent): void => {
          if (event.pointerType !== 'touch') {
            notifyPill(true)
          }
        }
        const onPointerLeave = (event: PointerEvent): void => {
          if (event.pointerType === 'touch' || dragActive) {
            return
          }
          if (inside(element.ownerDocument.activeElement)) {
            return
          }
          notifyPill(false)
        }
        const onFocusIn = (event: FocusEvent): void => {
          if (inside(event.target)) {
            notifyPill(true)
          }
        }
        const onFocusOut = (event: FocusEvent): void => {
          if (dragActive || inside(event.relatedTarget)) {
            return
          }
          notifyPill(false)
        }
        const onWindowResize = (): void => {
          sendBounds()
        }
        const onDocumentPointerDown = (down: PointerEvent): void => {
          if (down.pointerType !== 'touch' || !args.pillOpen) {
            return
          }
          if (inside(down.target)) {
            return
          }
          notifyPill(false)
        }
        const onClickCapture = (event: MouseEvent): void => {
          if (!suppressNextClick) {
            return
          }
          suppressNextClick = false
          if (suppressTimer !== null) {
            globalThis.clearTimeout(suppressTimer)
            suppressTimer = null
          }
          event.preventDefault()
          event.stopPropagation()
        }
        const armSuppressClick = (): void => {
          suppressNextClick = true
          if (suppressTimer !== null) {
            globalThis.clearTimeout(suppressTimer)
          }
          suppressTimer = globalThis.setTimeout(() => {
            suppressNextClick = false
            suppressTimer = null
          }, 100)
        }

        const onPointerDown = (down: PointerEvent): void => {
          if (down.button !== 0) {
            return
          }
          const target = isElement(down.target) ? down.target : null
          if (target === null || !element.contains(target)) {
            return
          }
          const resizer = target.closest<HTMLElement>('[data-floating-resize]')
          if (resizer !== null) {
            return
          }
          if (target.closest('button') !== null) {
            return
          }
          const onPill = target.closest('[data-floating-pill]') !== null
          const onHandle = target.closest('[data-floating-drag]') !== null
          if (!onPill && !onHandle) {
            return
          }
          const startRect = args.rect
          if (startRect === null) {
            return
          }
          down.preventDefault()
          down.stopPropagation()
          dragActive = true
          if (down.pointerType !== 'touch') {
            notifyPill(true)
          }
          const startX = down.clientX
          const startY = down.clientY
          const bounds = measureBounds(element)
          const pillWasOpen = args.pillOpen
          const dragHandle = element.querySelector<HTMLElement>('[data-floating-drag]')
          const previousCursor = dragHandle?.style.cursor ?? ''
          let dragging = false
          let lastSent: FloatingRect | null = null
          const cleanup = (): void => {
            globalThis.removeEventListener('pointermove', onMove)
            globalThis.removeEventListener('pointerup', onUp)
            globalThis.removeEventListener('pointercancel', onUp)
            dragActive = false
            if (dragHandle !== null) {
              dragHandle.style.cursor = previousCursor
            }
            if (endGesture === cleanup) {
              endGesture = null
            }
          }
          const onMove = (move: PointerEvent): void => {
            const deltaX = move.clientX - startX
            const deltaY = move.clientY - startY
            if (!dragging && Math.max(Math.abs(deltaX), Math.abs(deltaY)) >= FLOATING_TAP_SLOP) {
              dragging = true
              gesture = 'move'
              if (dragHandle !== null) {
                dragHandle.style.cursor = 'grabbing'
              }
              move.preventDefault()
            }
            if (!dragging) {
              return
            }
            const next = dragFloatingRect(startRect, { x: startX, y: startY }, { x: move.clientX, y: move.clientY }, bounds, FLOATING_TAP_SLOP)
            if (lastSent === null || lastSent.left !== next.left || lastSent.top !== next.top) {
              lastSent = next
              Queue.offerUnsafe(queue, DeviceFloatingMessage.Moved({ left: next.left, top: next.top }))
            }
          }
          const onUp = (up: PointerEvent): void => {
            cleanup()
            if (dragging) {
              if (gesture === 'move') {
                gesture = null
              }
              flushPendingShape()
            } else if (!pillWasOpen) {
              armSuppressClick()
              notifyPill(true)
            }
            if (inside(element.ownerDocument.activeElement) || inside(up.target)) {
              return
            }
            const rect = element.getBoundingClientRect()
            if (up.clientX < rect.left || up.clientX > rect.right || up.clientY < rect.top || up.clientY > rect.bottom) {
              notifyPill(false)
            }
          }
          endGesture = cleanup
          globalThis.addEventListener('pointermove', onMove)
          globalThis.addEventListener('pointerup', onUp)
          globalThis.addEventListener('pointercancel', onUp)
        }

        const onResizePointerDown = (down: PointerEvent): void => {
          if (down.button !== 0) {
            return
          }
          const target = isElement(down.target) ? down.target : null
          if (target === null) {
            return
          }
          const resizer = target.closest<HTMLElement>('[data-floating-resize]')
          if (resizer === null) {
            return
          }
          const rawHandle = resizer.getAttribute('data-floating-resize') ?? ''
          if (!isFloatingResizeHandle(rawHandle)) {
            return
          }
          const startRect = args.rect
          if (startRect === null) {
            return
          }
          down.preventDefault()
          down.stopPropagation()
          gesture = 'resize'
          const startX = down.clientX
          const startY = down.clientY
          const bounds = measureBounds(element)
          const aspect = args.aspect
          let lastSent: FloatingRect | null = null
          const cleanup = (): void => {
            globalThis.removeEventListener('pointermove', onMove)
            globalThis.removeEventListener('pointerup', onUp)
            globalThis.removeEventListener('pointercancel', onUp)
            if (endGesture === cleanup) {
              endGesture = null
            }
          }
          const finish = (): void => {
            cleanup()
            if (gesture === 'resize') {
              gesture = null
            }
            flushPendingShape()
          }
          const onMove = (move: PointerEvent): void => {
            const next = resizeFloatingRect(startRect, rawHandle, { x: startX, y: startY }, { x: move.clientX, y: move.clientY }, bounds, aspect)
            if (!sameRect(lastSent, next)) {
              lastSent = next
              Queue.offerUnsafe(queue, DeviceFloatingMessage.Resized({ rect: next }))
            }
          }
          const onUp = (): void => {
            finish()
          }
          endGesture = cleanup
          globalThis.addEventListener('pointermove', onMove)
          globalThis.addEventListener('pointerup', onUp)
          globalThis.addEventListener('pointercancel', onUp)
        }

        const onRootPointerDown = (down: PointerEvent): void => {
          const target = isElement(down.target) ? down.target : null
          if (target !== null && target.closest('[data-floating-resize]') !== null) {
            onResizePointerDown(down)
            return
          }
          onPointerDown(down)
        }

        yield* changes.pipe(
          Stream.runForEach(next =>
            Effect.sync(() => {
              const previousKey = args.pictureKey
              args = { ...next }
              if (args.pictureKey !== previousKey) {
                if (previousKey !== '') {
                  forgetFloatingPictureShape(previousKey)
                }
                listenShape()
              }
            }),
          ),
          Effect.forkScoped,
        )

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            element.addEventListener('pointerdown', onRootPointerDown)
            globalThis.addEventListener('resize', onWindowResize)
            element.addEventListener('pointerenter', onPointerEnter)
            element.addEventListener('pointerleave', onPointerLeave)
            element.addEventListener('focusin', onFocusIn)
            element.addEventListener('focusout', onFocusOut)
            element.ownerDocument.addEventListener('pointerdown', onDocumentPointerDown, true)
            element.ownerDocument.addEventListener('click', onClickCapture, true)
            let observer: ResizeObserver | null = null
            if (typeof ResizeObserver !== 'undefined') {
              observer = new ResizeObserver(() => {
                sendBounds()
              })
              const panel = element.closest<HTMLElement>('[data-thread-panel]')
              const conversation = scrollContainerOf(element)
              if (conversation !== null) {
                observer.observe(conversation)
              }
              if (panel !== null && panel !== conversation) {
                observer.observe(panel)
              }
            }
            listenShape()
            sendBounds()
            return () => {
              endGesture?.()
              if (suppressTimer !== null) {
                globalThis.clearTimeout(suppressTimer)
                suppressTimer = null
              }
              unsubscribeShape?.()
              unsubscribeShape = null
              forgetFloatingPictureShape(args.pictureKey)
              element.removeEventListener('pointerdown', onRootPointerDown)
              globalThis.removeEventListener('resize', onWindowResize)
              element.removeEventListener('pointerenter', onPointerEnter)
              element.removeEventListener('pointerleave', onPointerLeave)
              element.removeEventListener('focusin', onFocusIn)
              element.removeEventListener('focusout', onFocusOut)
              element.ownerDocument.removeEventListener('pointerdown', onDocumentPointerDown, true)
              element.ownerDocument.removeEventListener('click', onClickCapture, true)
              observer?.disconnect()
            }
          }),
          cleanup => Effect.sync(cleanup),
        )

        return yield* Effect.never
      }),
    ),
)
