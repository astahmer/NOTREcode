import { Mount } from '@effect/ui'
import { Effect, Queue, Schema, Stream } from 'effect'

/**
 * Real zoom for the thread's image viewer (the gallery): the picture fitted to its box, then scaled around the point a
 * wheel, a pinch or a key turns on, panned by a drag, and back to fit with a double click, a double tap or `0`. Google
 * Photos' and Apple Photos' model, the same one the Media panel's viewer draws, with the zoom that viewer only toggled:
 * fit is the floor, 8× the ceiling, and the picture never leaves a gap inside its box.
 *
 * Fit is 100 %: the picture as the box holds it. A double click asks for the picture's own pixels instead — 100 % of the
 * picture — which is the size a screenshot's text becomes readable at; a picture smaller than its box doubles instead.
 *
 * `ImageZoom.attach` is the browser half: wheel, pointer, double click and key events read off the stage, reported as
 * gestures. The maths is `around`, `panned` and `toggled`, so the component's `update` owns the state and a test needs no
 * layout.
 */

/** The box the fitted picture takes: its rendered size, in CSS px. */
const Box = Schema.Struct({ width: Schema.Number, height: Schema.Number })
type Box = typeof Box.Type

/** A picture's zoom: the scale over its fitted size, and the pan of its box's top-left, in CSS px (never positive). */
export const Zoom = Schema.Struct({ uri: Schema.String, scale: Schema.Number, x: Schema.Number, y: Schema.Number })
export type Zoom = typeof Zoom.Type

/** The fields of the messages a gesture sends: the point is in the box's own px, and `actual` is the picture's pixels over the box's width. */
export const ZoomedFields = { factor: Schema.Number, cx: Schema.Number, cy: Schema.Number, box: Box }
export const PannedFields = { dx: Schema.Number, dy: Schema.Number, box: Box }
export const ToggledFields = { cx: Schema.Number, cy: Schema.Number, actual: Schema.Number, box: Box }

/** What the stage's own events report, before the component turns them into its messages. */
export type ZoomGesture =
  | { readonly _tag: 'Zoomed'; readonly factor: number; readonly cx: number; readonly cy: number; readonly box: Box }
  | { readonly _tag: 'Panned'; readonly dx: number; readonly dy: number; readonly box: Box }
  | { readonly _tag: 'Toggled'; readonly cx: number; readonly cy: number; readonly actual: number; readonly box: Box }
  | { readonly _tag: 'Fitted' }

const round = (value: number) => Math.round(value * 100) / 100

/** How far apart two fingers are. */
const spread = (points: ReadonlyArray<{ readonly x: number; readonly y: number }>) => {
  const [first, second] = points
  return first === undefined || second === undefined ? 0 : Math.hypot(first.x - second.x, first.y - second.y)
}

/** The zoom of one picture, and the gestures that move it. */
export class ImageZoom {
  /** The furthest a picture zooms: 8× fit reads a dense capture without losing it, as every photo viewer stops there. */
  static readonly max = 8

  /** What one press of `+` (or `−`) multiplies the scale by. */
  static readonly step = 1.5

  /**
   * A wheel's own delta, as the exponent of its factor: a mouse notch (100) is ×0.78 or ×1.28, and a trackpad's pinch,
   * which arrives as a run of small ⌘/Ctrl wheels, grows smoothly instead of jumping.
   */
  static readonly wheelRate = 0.0025

  /** A fitted picture: the whole picture in its box. */
  static fitted(uri: string): Zoom {
    return { uri, scale: 1, x: 0, y: 0 }
  }

  /** The zoom to draw for `uri`: the stored one when it is this picture's, else fitted (a new picture is never zoomed). */
  static of(zoom: Zoom, uri: string): Zoom {
    return zoom.uri === uri ? zoom : ImageZoom.fitted(uri)
  }

  /** Zoomed by `factor` around (`cx`, `cy`): the point under the pointer stays under the pointer. */
  static around(zoom: Zoom, input: { readonly factor: number; readonly cx: number; readonly cy: number; readonly box: Box }): Zoom {
    const scale = Math.min(ImageZoom.max, Math.max(1, zoom.scale * input.factor))
    if (scale === 1) return ImageZoom.fitted(zoom.uri)
    const grow = scale / zoom.scale
    return ImageZoom.clamped({ uri: zoom.uri, scale, x: input.cx - (input.cx - zoom.x) * grow, y: input.cy - (input.cy - zoom.y) * grow }, input.box)
  }

  /** Panned by a drag: nothing to pan while the whole picture is in its box. */
  static panned(zoom: Zoom, input: { readonly dx: number; readonly dy: number; readonly box: Box }): Zoom {
    return zoom.scale === 1 ? zoom : ImageZoom.clamped({ ...zoom, x: zoom.x + input.dx, y: zoom.y + input.dy }, input.box)
  }

  /**
   * A double click, or a double tap: a zoomed picture goes back to fit, and a fitted one to its own pixels (`actual`),
   * or twice its box when it has no more to show than that.
   */
  static toggled(zoom: Zoom, input: { readonly cx: number; readonly cy: number; readonly actual: number; readonly box: Box }): Zoom {
    if (zoom.scale > 1.01) return ImageZoom.fitted(zoom.uri)
    return ImageZoom.around(ImageZoom.fitted(zoom.uri), {
      factor: Math.max(2, Math.min(ImageZoom.max, input.actual)),
      cx: input.cx,
      cy: input.cy,
      box: input.box,
    })
  }

  /** The CSS transform that draws `zoom` over the fitted picture, from its box's top-left corner; `''` at fit. */
  static transform(zoom: Zoom): string {
    return zoom.scale === 1 ? '' : `translate(${round(zoom.x)}px, ${round(zoom.y)}px) scale(${round(zoom.scale)})`
  }

  /**
   * The stage's own gestures, as `emit` calls: ⌘/Ctrl + wheel (what a trackpad's pinch sends) and a two-finger pinch zoom
   * around the point they turn on, a drag pans, a double click (a double tap) toggles fit and actual size, and `+`, `−`
   * and `0` are the keys — read on the window, so they work wherever the focus is while a picture is open. Returns the detach.
   *
   * The stage is measured, never the picture: a transformed picture's own rect is its scaled one, so the box has to be
   * the untransformed stage its picture is clipped to. A plain wheel is left to the page — a modal picture has nothing to
   * scroll, but stealing the wheel would surprise a reader who only meant to scroll — while the keys are cancelled,
   * since they zoom the picture and not the page.
   */
  static attach(stage: HTMLElement, emit: (gesture: ZoomGesture) => void): () => void {
    /** The box, and a viewport point in its own px. */
    const inBox = (clientX: number, clientY: number) => {
      const rect = stage.getBoundingClientRect()
      return { box: { width: rect.width, height: rect.height }, cx: clientX - rect.left, cy: clientY - rect.top }
    }
    const boxOf = (): Box => {
      const rect = stage.getBoundingClientRect()
      return { width: rect.width, height: rect.height }
    }
    /** The keys turn around the box's middle, where the reader is looking. */
    const middle = () => {
      const box = boxOf()
      return { cx: box.width / 2, cy: box.height / 2, box }
    }
    /** The key a viewer answers, as the gesture it asks for. */
    const gestureOf = (key: string): ZoomGesture | undefined => {
      if (key === '+' || key === '=') return { _tag: 'Zoomed', factor: ImageZoom.step, ...middle() }
      if (key === '-' || key === '_') return { _tag: 'Zoomed', factor: 1 / ImageZoom.step, ...middle() }
      if (key === '0') return { _tag: 'Fitted' }
      return undefined
    }

    /** The fingers or the pointer down now, by id. */
    const down = new Map<number, { x: number; y: number }>()
    /** The last distance two fingers were apart: a pinch reports how much further apart they moved since. */
    let pinched = 0
    /** Where the one pointer down last was, for a drag. */
    let dragged: { readonly x: number; readonly y: number } | undefined

    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const at = inBox(event.clientX, event.clientY)
      emit({ _tag: 'Zoomed', factor: Math.exp(-event.deltaY * ImageZoom.wheelRate), cx: at.cx, cy: at.cy, box: at.box })
    }

    const onDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return
      // The browser's own image drag, text selection and pinch would fight this one.
      event.preventDefault()
      // A drag that leaves the picture keeps panning: the stage keeps the pointer until it is released.
      if (typeof stage.setPointerCapture === 'function') stage.setPointerCapture(event.pointerId)
      down.set(event.pointerId, { x: event.clientX, y: event.clientY })
      const points = [...down.values()]
      if (points.length === 1) dragged = { x: event.clientX, y: event.clientY }
      pinched = spread(points)
    }

    const onMove = (event: PointerEvent) => {
      if (!down.has(event.pointerId)) return
      down.set(event.pointerId, { x: event.clientX, y: event.clientY })
      const points = [...down.values()]
      if (points.length >= 2) {
        const [first, second] = points
        const distance = spread(points)
        // A pinch turns on its own middle: the point between the reader's fingers is the one they hold still.
        if (first !== undefined && second !== undefined && pinched > 0 && distance > 0) {
          const at = inBox((first.x + second.x) / 2, (first.y + second.y) / 2)
          emit({ _tag: 'Zoomed', factor: distance / pinched, cx: at.cx, cy: at.cy, box: at.box })
        }
        pinched = distance
        return
      }
      if (dragged === undefined) return
      const dx = event.clientX - dragged.x
      const dy = event.clientY - dragged.y
      dragged = { x: event.clientX, y: event.clientY }
      emit({ _tag: 'Panned', dx, dy, box: boxOf() })
    }

    const onRelease = (event: PointerEvent) => {
      down.delete(event.pointerId)
      const points = [...down.values()]
      pinched = spread(points)
      dragged = points.length === 1 ? { x: points[0]!.x, y: points[0]!.y } : undefined
    }

    const onDoubleClick = (event: MouseEvent) => {
      event.preventDefault()
      const at = inBox(event.clientX, event.clientY)
      const picture = stage.querySelector('img')
      const natural = picture instanceof HTMLImageElement ? picture.naturalWidth : 0
      const actual = at.box.width > 0 && natural > 0 ? natural / at.box.width : 1
      emit({ _tag: 'Toggled', cx: at.cx, cy: at.cy, actual, box: at.box })
    }

    const onKey = (event: KeyboardEvent) => {
      const gesture = event.ctrlKey || event.metaKey || event.altKey ? undefined : gestureOf(event.key)
      if (gesture === undefined) return
      event.preventDefault()
      emit(gesture)
    }

    stage.addEventListener('wheel', onWheel, { passive: false })
    stage.addEventListener('pointerdown', onDown)
    stage.addEventListener('pointermove', onMove)
    stage.addEventListener('pointerup', onRelease)
    stage.addEventListener('pointercancel', onRelease)
    stage.addEventListener('dblclick', onDoubleClick)
    window.addEventListener('keydown', onKey)
    return () => {
      stage.removeEventListener('wheel', onWheel)
      stage.removeEventListener('pointerdown', onDown)
      stage.removeEventListener('pointermove', onMove)
      stage.removeEventListener('pointerup', onRelease)
      stage.removeEventListener('pointercancel', onRelease)
      stage.removeEventListener('dblclick', onDoubleClick)
      window.removeEventListener('keydown', onKey)
    }
  }

  /** Where the picture may sit at its scale: it covers its box, so it never slides off it. */
  private static clamped(zoom: Zoom, box: Box): Zoom {
    const x = Math.min(0, Math.max(-box.width * (zoom.scale - 1), zoom.x))
    const y = Math.min(0, Math.max(-box.height * (zoom.scale - 1), zoom.y))
    return x === zoom.x && y === zoom.y ? zoom : { ...zoom, x, y }
  }
}

/** How far a viewer's key moves among its pictures: one back or on, or to an end (the thread view stops at the ends). */
const stepOf = (key: string): number | undefined => {
  if (key === 'ArrowLeft') return -1
  if (key === 'ArrowRight') return 1
  if (key === 'Home') return Number.MIN_SAFE_INTEGER
  if (key === 'End') return Number.MAX_SAFE_INTEGER
  return undefined
}

const openGallery = () => globalThis.document.querySelector('[data-part="image-gallery"]')

/** Who takes the steps of each viewer on the page, and the ones asked of a viewer that is drawn but not listening yet. */
const galleries = new WeakMap<Element, (delta: number) => void>()
const held = new WeakMap<Element, ReadonlyArray<number>>()

/**
 * ←, →, Home and End while the viewer is open, read on the window before anything under it: the dialog itself hears a key
 * only while the focus is inside it, and the focus falls to the page when the pressed Next button turns off at the last
 * picture. An open menu keeps its own keys, and a key with a modifier is the browser's.
 */
const onGalleryKey = (event: KeyboardEvent) => {
  const delta = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ? undefined : stepOf(event.key)
  if (delta === undefined || (event.target instanceof Element && event.target.closest('[role="menu"]') !== null)) return
  const gallery = openGallery()
  if (gallery === null) return
  event.preventDefault()
  event.stopPropagation()
  const stepped = galleries.get(gallery)
  if (stepped === undefined) held.set(gallery, [...(held.get(gallery) ?? []), delta])
  else stepped(delta)
}

// From the load of this module, which comes before any viewer: a mount starts some milliseconds after its picture is on
// screen, and a key pressed in between would be lost.
if (globalThis.window !== undefined) globalThis.window.addEventListener('keydown', onGalleryKey, { capture: true })

/** Hands a viewer the steps its keys ask for, those pressed since it was drawn first. */
export const attachGalleryKeys = (gallery: Element, stepped: (delta: number) => void) => {
  galleries.set(gallery, stepped)
  for (const delta of held.get(gallery) ?? []) stepped(delta)
  held.delete(gallery)
  return () => galleries.delete(gallery)
}

/** The steps those keys ask for, for as long as the viewer is on the page. */
export const GalleryKeys = Mount.makeStream('GalleryKeys', { args: {} }, (gallery: HTMLElement) =>
  Stream.callback<{ readonly delta: number }>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => attachGalleryKeys(gallery, delta => Queue.offerUnsafe(queue, { delta }))),
      detach => Effect.sync(detach),
    ),
  ),
)

/**
 * The gesture stream of the stage the gallery shows its picture on: one mount per picture, so a step from one image to
 * the next starts a press, a pinch and a pan from nothing.
 */
export const ZoomImage = Mount.makeStream('ZoomImage', { args: { uri: Schema.String } }, (stage: HTMLElement) =>
  Stream.callback<ZoomGesture>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => ImageZoom.attach(stage, gesture => Queue.offerUnsafe(queue, gesture))),
      detach => Effect.sync(detach),
    ),
  ),
)
