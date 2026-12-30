import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { BrowserFrame, BrowserInputEvent } from '../protocol.ts'
import { PageInput } from './page-input.ts'
import { makePictureDecoder } from './picture-decoder.ts'
import { makeTurns } from './screen-turns.ts'

export { shownCodecs } from './picture-decoder.ts'

/**
 * The page of the thread browser as a person sees and uses it: its newest picture on a canvas, their pointer and keys in
 * the page's own pixels, and a text field nobody sees that takes what a phone's keyboard or an input method writes. Its
 * own chunk, fetched when a Browser panel draws.
 *
 * On a touch screen a tap is a click and a drag turns the wheel; the keyboard comes with its own button, because nothing
 * tells this page that the field they tapped is one.
 */
interface LivePage<A> {
  /** Takes the pictures in the order they came; `onReady` says when one of them is on the canvas, or will be at the screen's next frame. */
  readonly draw: (frame: A) => void
  readonly clear: () => void
  readonly focus: () => void
  readonly size: () => PageSize
  /** Whether the screen it is on has more than one pixel per CSS pixel. Read anew each time: a window can move to another screen. */
  readonly isSharp: () => boolean
  readonly dispose: () => void
}

interface PageSize {
  readonly width: number
  readonly height: number
}

/** A finger that moved further than this drags the page; one that did not taps it. */
const tapSlack = 8

/** Two presses this close, in time and place, are a double click. */
const doubleClick = { within: 500, slack: 5 }

/** One line of a wheel that counts in lines, as Firefox's can. */
const lineHeight = 16

const buttons = ['left', 'middle', 'right'] as const

const styles = {
  canvas: css.class({
    display: 'inline-block',
    verticalAlign: 'top',
    maxWidth: '100%',
    maxHeight: '100%',
    '[data-browser-zoom] &': { maxWidth: 'none', maxHeight: 'none' },
    '[data-browser-zoom="100"] &': { width: 'calc(var(--page-width) * 1px)' },
    '[data-browser-zoom="75"] &': { width: 'calc(var(--page-width) * 0.75px)' },
    '[data-browser-zoom="50"] &': { width: 'calc(var(--page-width) * 0.5px)' },
    touchAction: 'none',
    userSelect: 'none',
    cursor: 'default',
  }),
  // 16 px, or a phone zooms in on the field when it takes the focus.
  keys: css.class({
    position: 'absolute',
    left: 0,
    top: 0,
    width: '1px',
    height: '1px',
    padding: 0,
    border: 0,
    opacity: 0,
    resize: 'none',
    overflow: 'hidden',
    pointerEvents: 'none',
    fontSize: 'field',
  }),
  // On the left: a phone has the app's own “New thread” button in the other corner.
  keyboard: css.class({
    display: 'none',
    position: 'absolute',
    left: '12px',
    bottom: '12px',
    alignItems: 'center',
    gap: 1,
    height: 'tap',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    boxShadow: 'control',
    touch: { display: 'inline-flex' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
}

export const attach = <A extends BrowserFrame>(
  node: HTMLElement,
  handlers: {
    readonly onInput: (events: ReadonlyArray<BrowserInputEvent>) => void
    readonly onSize: (size: PageSize) => void
    readonly onShown: (shown: boolean) => void
    readonly onReady: (frame: A) => void
    /** The video cannot be shown here after all: the pictures have to come in another way. */
    readonly onUnreadable: () => void
  },
): LivePage<A> => {
  const page = node.ownerDocument
  const mac = /Mac|iPhone|iPad/u.test(page.defaultView?.navigator.platform ?? '')
  const listening = new AbortController()
  const { signal } = listening

  const canvas = page.createElement('canvas')
  canvas.className = styles.canvas
  const pen = canvas.getContext('2d', { alpha: false })

  const keys = page.createElement('textarea')
  keys.className = styles.keys
  keys.setAttribute('aria-label', 'Keyboard of the page: what you type goes to it')
  keys.setAttribute('autocomplete', 'off')
  keys.setAttribute('autocapitalize', 'off')
  keys.setAttribute('autocorrect', 'off')
  keys.setAttribute('data-browser-keys', '')
  keys.spellcheck = false

  const keyboard = page.createElement('button')
  keyboard.type = 'button'
  keyboard.className = styles.keyboard
  keyboard.setAttribute('data-browser-action', 'keyboard')
  const glyph = page.createElement('span')
  glyph.className = iconMasks.pencil
  glyph.setAttribute('aria-hidden', 'true')
  keyboard.append(glyph, 'Keyboard')
  node.append(canvas, keys, keyboard)
  /** Before the first picture there is no page to see or to type in. The classes set a `display`, so `hidden` would not do. */
  const reveal = (visible: boolean) => {
    for (const part of [canvas, keyboard]) part.style.display = visible ? '' : 'none'
  }
  reveal(false)

  /** The size of the page the picture shows: a picture can have fewer pixels than its page. */
  let shown: PageSize = { width: 0, height: 0 }

  const placeOf = (event: { readonly clientX: number; readonly clientY: number }) => {
    const box = canvas.getBoundingClientRect()
    const along = (at: number, length: number, size: number) => (length === 0 ? 0 : Math.min(Math.max((at / length) * size, 0), Math.max(size - 1, 0)))
    return {
      x: Math.round(along(event.clientX - box.left, box.width, shown.width)),
      y: Math.round(along(event.clientY - box.top, box.height, shown.height)),
    }
  }
  /** How many pixels of the page one pixel of the screen covers. */
  const scale = () => {
    const width = canvas.getBoundingClientRect().width
    return width === 0 ? 1 : shown.width / width
  }

  /** What the field holds. It starts with a letter to erase: an empty one tells nobody that Backspace was pressed. */
  const idle = '\u00a0'
  let written = idle
  const resetField = () => {
    written = idle
    keys.value = idle
    keys.setSelectionRange(idle.length, idle.length)
  }
  const focus = () => keys.focus({ preventScroll: true })

  let last = { at: 0, x: 0, y: 0, clicks: 0 }
  const clicksAt = (event: PointerEvent) => {
    const again =
      event.timeStamp - last.at < doubleClick.within && Math.hypot(event.clientX - last.x, event.clientY - last.y) < doubleClick.slack && last.clicks < 3
    last = { at: event.timeStamp, x: event.clientX, y: event.clientY, clicks: again ? last.clicks + 1 : 1 }
    return last.clicks
  }

  let finger: { readonly id: number; readonly x: number; readonly y: number; readonly drags: boolean } | undefined

  canvas.addEventListener(
    'pointerdown',
    event => {
      if (event.pointerType === 'touch') {
        finger ??= { id: event.pointerId, x: event.clientX, y: event.clientY, drags: false }
        return
      }
      const button = buttons[event.button]
      if (button === undefined) return
      event.preventDefault()
      focus()
      // A drag that leaves the picture still ends in the page. A pointer that is already gone cannot be held.
      try {
        canvas.setPointerCapture(event.pointerId)
      } catch {
        return
      }
      handlers.onInput([{ _tag: 'Down', ...placeOf(event), button, clicks: clicksAt(event) }])
    },
    { signal },
  )
  canvas.addEventListener(
    'pointermove',
    event => {
      if (event.pointerType !== 'touch') return handlers.onInput([{ _tag: 'Move', ...placeOf(event) }])
      if (finger?.id !== event.pointerId) return
      const [dx, dy] = [finger.x - event.clientX, finger.y - event.clientY]
      if (!finger.drags && Math.hypot(dx, dy) < tapSlack) return
      finger = { id: finger.id, x: event.clientX, y: event.clientY, drags: true }
      handlers.onInput([{ _tag: 'Wheel', ...placeOf(event), dx: Math.round(dx * scale()), dy: Math.round(dy * scale()) }])
    },
    { signal },
  )
  canvas.addEventListener(
    'pointerup',
    event => {
      if (event.pointerType !== 'touch') {
        const button = buttons[event.button]
        if (button !== undefined) handlers.onInput([{ _tag: 'Up', ...placeOf(event), button, clicks: Math.max(last.clicks, 1) }])
        return
      }
      if (finger?.id !== event.pointerId) return
      const tapped = !finger.drags
      finger = undefined
      if (!tapped) return
      const at = { ...placeOf(event), button: 'left', clicks: clicksAt(event) } as const
      handlers.onInput([
        { _tag: 'Down', ...at },
        { _tag: 'Up', ...at },
      ])
    },
    { signal },
  )
  canvas.addEventListener(
    'pointercancel',
    event => {
      if (finger?.id === event.pointerId) finger = undefined
    },
    { signal },
  )
  // The field keeps the focus, and a phone its keyboard, when the page is pressed.
  canvas.addEventListener('mousedown', event => event.preventDefault(), { signal })
  canvas.addEventListener('contextmenu', event => event.preventDefault(), { signal })
  canvas.addEventListener(
    'wheel',
    event => {
      event.preventDefault()
      const unit = event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? lineHeight : shown.height
      handlers.onInput([{ _tag: 'Wheel', ...placeOf(event), dx: Math.round(event.deltaX * unit), dy: Math.round(event.deltaY * unit) }])
    },
    { signal, passive: false },
  )

  /** The keys the page has down, by the physical key: releasing Shift first changes the name of the one still held. */
  const down = new Map<string, string>()
  const releaseAll = () => {
    if (down.size > 0) handlers.onInput([...down.values()].map(key => ({ _tag: 'KeyUp' as const, key })))
    down.clear()
  }

  keys.addEventListener(
    'keydown',
    event => {
      if (event.isComposing) return
      const meaning = PageInput.keyMeaning(
        { key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, altGraph: event.getModifierState('AltGraph') },
        mac,
      )
      if (meaning._tag === 'leave') return
      event.stopPropagation()
      if (meaning._tag === 'write') return
      event.preventDefault()
      if (meaning.held !== undefined) down.set(event.code, meaning.held)
      handlers.onInput(meaning.events)
    },
    { signal },
  )
  keys.addEventListener(
    'keyup',
    event => {
      const key = down.get(event.code)
      if (key === undefined) return
      down.delete(event.code)
      handlers.onInput([{ _tag: 'KeyUp', key }])
    },
    { signal },
  )
  keys.addEventListener(
    'input',
    event => {
      const events = PageInput.writtenEvents(written, keys.value)
      written = keys.value
      if (events.length > 0) handlers.onInput(events)
      if (!(event instanceof InputEvent) || !event.isComposing) resetField()
    },
    { signal },
  )
  keys.addEventListener('compositionend', resetField, { signal })
  keys.addEventListener(
    'paste',
    event => {
      event.preventDefault()
      const text = event.clipboardData?.getData('text/plain') ?? ''
      if (text !== '') handlers.onInput([{ _tag: 'Text', text }])
    },
    { signal },
  )
  keys.addEventListener('focus', resetField, { signal })
  keys.addEventListener('blur', releaseAll, { signal })
  keyboard.addEventListener('click', focus, { signal })

  const size = () => ({ width: node.clientWidth, height: node.clientHeight })
  const observer = new ResizeObserver(() => {
    const now = size()
    if (now.width > 0 && now.height > 0) handlers.onSize(now)
  })
  observer.observe(node)
  // Pictures for a browser tab nobody sees are not worth their capture.
  page.addEventListener('visibilitychange', () => handlers.onShown(!page.hidden), { signal })

  const turns = makeTurns<{ readonly image: ImageBitmap | VideoFrame; readonly frame: A }>({
    show: ({ image, frame }) => {
      const [width, height] = 'displayWidth' in image ? [image.displayWidth, image.displayHeight] : [image.width, image.height]
      if (canvas.width !== width) canvas.width = width
      if (canvas.height !== height) canvas.height = height
      pen?.drawImage(image, 0, 0)
      image.close()
      shown = { width: frame.width, height: frame.height }
      canvas.style.setProperty('--page-width', String(frame.width))
      canvas.setAttribute('data-browser-frame', `${frame.width}x${frame.height}`)
      canvas.setAttribute('data-browser-codec', frame.codec)
      reveal(true)
    },
    drop: ({ image }) => image.close(),
    onNextFrame: then => void requestAnimationFrame(then),
  })
  const decoder = makePictureDecoder<A>({
    onImage: (image, frame) => {
      turns.add({ image, frame })
      handlers.onReady(frame)
    },
    onFailed: handlers.onUnreadable,
  })

  return {
    draw: decoder.add,
    clear: () => {
      decoder.forget()
      turns.clear()
      reveal(false)
      canvas.removeAttribute('data-browser-frame')
      down.clear()
    },
    focus,
    size,
    isSharp: () => (page.defaultView?.devicePixelRatio ?? 1) > 1,
    dispose: () => {
      decoder.close()
      turns.clear()
      listening.abort()
      observer.disconnect()
      canvas.remove()
      keys.remove()
      keyboard.remove()
    },
  }
}
