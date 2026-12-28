import { Schema } from 'effect'

const Share = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
const pathPattern = /^(?:#[\w-]{1,80}|\d{1,4}(?:\.\d{1,4}){0,40}|)$/u

/** An element of the page and a point inside it: child positions from `<body>` down, or `#<name>` for `data-anchor`. */
const Pin = Schema.Struct({ id: Schema.String, path: Schema.String, u: Schema.Number, v: Schema.Number })

/** One element as it is drawn: where it is, a short sign of its look, words and place, and its share of the page. */
const Part = Schema.Struct({
  path: Schema.String.check(Schema.isPattern(pathPattern)),
  sign: Schema.String.check(Schema.isMaxLength(16)),
  area: Share,
})
const maxParts = 1500

const State = Schema.Struct({
  /** The option each decision draws, by id. */
  picks: Schema.Record(Schema.String, Schema.String),
  /** The decision being looked at; '' for none. */
  decision: Schema.String,
  thumbnail: Schema.Boolean,
  /** Comment mode: the next click or Enter points at an element instead of reaching the page. */
  aim: Schema.Boolean,
  pins: Schema.Array(Pin),
  /** Asks the page to say what it draws (`notre.page-parts`), to compare it with another option. */
  parts: Schema.Boolean,
  /** The elements to outline, by path. */
  marks: Schema.Array(Schema.String),
})

const readyType = 'notre.page-ready-for-state'
const stateType = 'notre.page-state'
const scrollType = 'notre.page-scroll-to'

const Said = Schema.Union([
  Schema.Struct({ type: Schema.Literal(readyType) }),
  /** The element a person pointed at in comment mode: untrusted text and shares, bounded here. */
  Schema.Struct({
    type: Schema.Literal('notre.page-spot'),
    path: Schema.String.check(Schema.isPattern(pathPattern)),
    label: Schema.String.check(Schema.isMaxLength(80)),
    u: Share,
    v: Share,
    x: Share,
    y: Share,
    width: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20_000 })),
  }),
  /** Where each pin is now, in the frame's pixels; `at` is null for one whose element is not on the page any more. */
  Schema.Struct({
    type: Schema.Literal('notre.page-pins'),
    pins: Schema.Array(Schema.Struct({ id: Schema.String, at: Schema.NullOr(Schema.Struct({ x: Schema.Finite, y: Schema.Finite })) })).check(
      Schema.isMaxLength(400),
    ),
  }),
  Schema.Struct({ type: Schema.Literal('notre.page-parts'), parts: Schema.Array(Part).check(Schema.isMaxLength(maxParts)) }),
  /** Something in the page was scrolled by the person; an empty path is the page itself. */
  Schema.Struct({
    type: Schema.Literal('notre.page-scroll'),
    path: Schema.String.check(Schema.isPattern(pathPattern)),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  /** Escape pressed inside the page: the one key the app hears from it. */
  Schema.Struct({ type: Schema.Literal('notre.page-escape') }),
])

const decodeSaid = Schema.decodeUnknownOption(Said)

/**
 * Runs inside the sandboxed page, before the page's own markup. Written as a function so it is type-checked and formatted;
 * only its source text crosses into the frame, so it may use nothing from this module but its argument.
 */
const bridge = (setup: {
  readonly initial: typeof State.Type
  readonly stateType: string
  readonly scrollType: string
  readonly readyType: typeof readyType
  readonly maxParts: number
}) => {
  const root = document.documentElement
  const targets = '[data-anchor],button,a,input,select,textarea,label,svg,img,h1,h2,h3,[role=button]'
  let state = setup.initial
  let aimed: Element | null = null
  let queued = false
  const say = (message: typeof Said.Encoded) => parent.postMessage(message, '*')

  const outline = document.createElement('div')
  outline.style.cssText =
    'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid var(--notre-color-accent);border-radius:3px;display:none;box-sizing:border-box'
  const cursor = document.createElement('style')
  cursor.textContent = '*{cursor:crosshair!important}'

  const marks = document.createElement('style')
  marks.textContent = '[data-notre-differs]{outline:2px solid var(--notre-color-accent)!important;outline-offset:1px!important}'

  const placeOf = (element: Element): string => {
    const steps: Array<number> = []
    let at: Element | null = element
    while (at !== null && at !== document.body) {
      const above: Element | null = at.parentElement
      if (above === null) return ''
      steps.unshift(Array.prototype.indexOf.call(above.children, at))
      at = above
    }

    return steps.join('.')
  }
  const pathOf = (element: Element): string => {
    const anchor = element.getAttribute('data-anchor')

    return anchor !== null && /^[\w-]{1,80}$/.test(anchor) ? `#${anchor}` : placeOf(element)
  }
  const elementAt = (path: string): Element | null => {
    if (path.startsWith('#')) return document.querySelector(`[data-anchor="${path.slice(1)}"]`)
    let at: Element | null = document.body
    for (const step of path === '' ? [] : path.split('.')) at = at?.children[Number(step)] ?? null

    return at
  }
  const labelOf = (element: Element): string => {
    // The words a person sees there: the first line of a whole card or section, not all of it.
    const seen = element instanceof HTMLElement ? element.innerText.trim().split('\n')[0] : element.textContent
    const text = (element.getAttribute('aria-label') ?? element.getAttribute('alt') ?? seen ?? '').replace(/\s+/g, ' ').trim()
    if (text !== '') return text.length <= 80 ? text : `${text.slice(0, 79)}…`

    return element.getAttribute('data-anchor')?.slice(0, 80) ?? element.tagName.toLowerCase()
  }
  const share = (value: number, size: number) => (size <= 0 ? 0 : Math.min(1, Math.max(0, value / size)))

  const place = () => {
    queued = false
    say({
      type: 'notre.page-pins',
      pins: state.pins.map(pin => {
        const box = elementAt(pin.path)?.getBoundingClientRect()

        return {
          id: pin.id,
          at: box === undefined || (box.width === 0 && box.height === 0) ? null : { x: box.left + box.width * pin.u, y: box.top + box.height * pin.v },
        }
      }),
    })
    if (aimed === null || !state.aim) {
      outline.style.display = 'none'
      return
    }
    const box = aimed.getBoundingClientRect()
    outline.style.display = 'block'
    outline.style.left = `${box.left - 2}px`
    outline.style.top = `${box.top - 2}px`
    outline.style.width = `${box.width + 4}px`
    outline.style.height = `${box.height + 4}px`
  }
  const queue = () => {
    if (queued) return
    queued = true
    requestAnimationFrame(place)
  }

  /**
   * What is drawn, element by element. An element's place counts from its parent, or from what stands above it there, so
   * one taller row does not make everything under it read as moved.
   */
  const looks = ['color', 'backgroundColor', 'backgroundImage', 'borderTop', 'borderBottom', 'borderLeft', 'borderRadius', 'boxShadow'] as const
  const letters = ['fontSize', 'fontWeight', 'fontStyle', 'textDecorationLine', 'textTransform', 'opacity', 'visibility', 'fill'] as const
  let told = ''
  const tell = () => {
    if (!state.parts) return
    const page = Math.max(1, root.scrollWidth * root.scrollHeight)
    const parts: Array<typeof Part.Type> = []
    for (const element of document.body.querySelectorAll('*')) {
      if (parts.length >= setup.maxParts) break
      if (element.matches('script,style,template') || element.parentElement?.closest('svg') != null) continue
      const box = element.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      let before = element.previousElementSibling
      while (before !== null && before.getClientRects().length === 0) before = before.previousElementSibling
      const above = before?.getBoundingClientRect()
      const around = element.parentElement?.getBoundingClientRect() ?? box
      const top = above !== undefined && above.bottom <= box.top ? above.bottom : around.top
      const style = getComputedStyle(element)
      const own = [...element.childNodes].flatMap(node => (node.nodeType === 3 ? [node.textContent?.trim() ?? ''] : [])).join(' ')
      const drawing = element instanceof SVGElement ? element.innerHTML : (element.getAttribute('src') ?? element.getAttribute('placeholder') ?? '')
      // Only what is painted has a size to see: words have their own, and a box that shows nothing has none, so a name
      // that merely got less room beside new buttons is the same name.
      const bordered = [style.borderTopWidth, style.borderBottomWidth, style.borderLeftWidth, style.borderRightWidth].some(width => width !== '0px')
      const filled = style.backgroundImage !== 'none' || !/^(transparent|rgba\(.*, 0\))$/.test(style.backgroundColor) || style.boxShadow !== 'none'
      const painted = bordered || filled || element.matches('svg,img,canvas,video,input,textarea,select,progress,meter')
      let seen: { readonly left: number; readonly top: number; readonly width: number; readonly height: number } = painted
        ? box
        : { left: box.left, top: box.top, width: 0, height: 0 }
      if (!painted && own.trim() !== '') {
        const words = document.createRange()
        words.selectNodeContents(element)
        seen = words.getBoundingClientRect()
      }
      const text = [
        element.tagName,
        own,
        drawing,
        ...[seen.width, seen.height, seen.left - around.left, seen.top - top].map(Math.round),
        ...looks.map(name => style[name]),
        ...letters.map(name => style[name]),
      ].join('|')
      let hash = 5381
      for (let index = 0; index < text.length; index++) hash = (Math.imul(hash, 33) ^ text.charCodeAt(index)) >>> 0
      parts.push({ path: placeOf(element), sign: hash.toString(36), area: share(box.width * box.height, page) })
    }
    const now = JSON.stringify(parts)
    if (now === told) return
    told = now
    say({ type: 'notre.page-parts', parts })
  }
  let telling: ReturnType<typeof setTimeout> | undefined
  const tellSoon = () => {
    if (!state.parts) return
    clearTimeout(telling)
    telling = setTimeout(tell, 80)
  }

  const apply = () => {
    for (const name of root.getAttributeNames()) if (name.startsWith('data-pick-') && !(name.slice(10) in state.picks)) root.removeAttribute(name)
    for (const [decision, option] of Object.entries(state.picks)) root.setAttribute(`data-pick-${decision}`, option)
    root.setAttribute('data-decision', state.decision)
    root.toggleAttribute('data-thumbnail', state.thumbnail)
    Object.assign(globalThis, { mockup: { picks: state.picks, decision: state.decision, thumbnail: state.thumbnail } })
    dispatchEvent(new Event('mockup'))
    if (state.aim) root.append(cursor, outline)
    else {
      cursor.remove()
      outline.remove()
      aimed = null
    }
    for (const marked of document.querySelectorAll('[data-notre-differs]')) marked.removeAttribute('data-notre-differs')
    for (const path of state.marks) elementAt(path)?.setAttribute('data-notre-differs', '')
    if (state.marks.length > 0) root.append(marks)
    else marks.remove()
    if (!state.parts) told = ''
    queue()
    tellSoon()
  }

  /** Where a scroll that came from the page beside this one put things: its own echo is not a person's scroll. */
  let followed: { readonly element: Element; readonly x: number; readonly y: number } | null = null
  const follow = (path: string, x: number, y: number) => {
    const element = path === '' ? document.scrollingElement : elementAt(path)
    if (element === null) return
    element.scrollTo({ left: x, top: y, behavior: 'instant' })
    followed = { element, x: element.scrollLeft, y: element.scrollTop }
  }
  const scrolled = (event: Event) => {
    const element = event.target instanceof Element ? event.target : document.scrollingElement
    if (element === null) return
    const { scrollLeft: x, scrollTop: y } = element
    if (followed?.element === element && followed.x === x && followed.y === y) return
    followed = null
    say({ type: 'notre.page-scroll', path: element === document.scrollingElement ? '' : placeOf(element), x, y })
  }

  const point = (element: Element, clientX: number, clientY: number) => {
    const box = element.getBoundingClientRect()
    say({
      type: 'notre.page-spot',
      path: pathOf(element),
      label: labelOf(element),
      u: share(clientX - box.left, box.width),
      v: share(clientY - box.top, box.height),
      x: share(clientX, innerWidth),
      y: share(clientY, innerHeight),
      width: Math.round(innerWidth),
    })
  }
  const targetOf = (event: Event): Element => {
    const hit = event.target instanceof Element ? event.target : document.body

    return hit.closest(targets) ?? hit
  }
  const swallow = (event: Event) => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  addEventListener('message', event => {
    if (event.source !== parent) return
    if (event.data?.type === setup.scrollType) return follow(event.data.path, event.data.x, event.data.y)
    if (event.data?.type !== setup.stateType) return
    state = event.data.state
    apply()
  })
  addEventListener(
    'pointermove',
    event => {
      if (!state.aim) return
      aimed = targetOf(event)
      queue()
    },
    true,
  )
  for (const name of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchend', 'submit'])
    addEventListener(name, event => (state.aim && name !== 'touchend' ? swallow(event) : undefined), true)
  window.addEventListener(
    'click',
    event => {
      if (!state.aim) return
      swallow(event)
      // A click from the keyboard has no point: it means the middle of its element.
      const element = targetOf(event)
      const box = element.getBoundingClientRect()
      const keyed = event.detail === 0
      point(element, keyed ? box.left + box.width / 2 : event.clientX, keyed ? box.top + box.height / 2 : event.clientY)
    },
    true,
  )
  window.addEventListener(
    'keydown',
    event => {
      if (!state.aim) return
      if (event.key === 'Tab') {
        const all = [...document.querySelectorAll(targets)].filter(each => each.getClientRects().length > 0)
        const next = (aimed === null ? (event.shiftKey ? all.length : -1) : all.indexOf(aimed)) + (event.shiftKey ? -1 : 1)
        // Past either end the key goes on to the app, so nobody is caught in the page.
        if (next < 0 || next >= all.length) return
        swallow(event)
        aimed = all[next] ?? null
        aimed?.scrollIntoView({ block: 'nearest' })
        queue()
      } else if ((event.key === 'Enter' || event.key === ' ') && aimed !== null) {
        swallow(event)
        const box = aimed.getBoundingClientRect()
        point(aimed, box.left + box.width / 2, box.top + box.height / 2)
      }
    },
    true,
  )
  // Last, so a menu of the page that Escape closes keeps the key for itself.
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented) say({ type: 'notre.page-escape' })
  })
  addEventListener('scroll', queue, true)
  addEventListener('scroll', scrolled, true)
  addEventListener('resize', queue)
  addEventListener('resize', tellSoon)
  // A menu the page itself opened is part of what it draws.
  addEventListener('click', tellSoon)
  addEventListener('load', () => {
    new ResizeObserver(queue).observe(document.body)
    apply()
  })
  apply()
  say({ type: setup.readyType })
}

/** How the app and a live sandboxed page talk: the state it follows, and what it may say back (`SandboxedPage.live`). */
export class PageBridge {
  static readonly State = State
  static readonly Said = Said
  static readonly Part = Part
  static readonly readyType = readyType
  static readonly stateType = stateType
  static readonly scrollType = scrollType

  static readonly heard = decodeSaid

  /** The bridge as a script tag that starts with `initial`, so the first paint already shows the right picks. */
  static readonly script = (initial: typeof State.Type): string => {
    const setup = JSON.stringify({ initial, stateType, scrollType, readyType, maxParts }).replaceAll('<', '\\u003c')

    return `<script>(${bridge.toString().replaceAll('</', '<\\/')})(${setup})</script>`
  }
}
