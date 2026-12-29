import { Component, Mount } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { PageFrame } from '@notrecode/runtime-contracts/page-frame'
import { Deferred, Effect, Option, Queue, Schema, Stream } from 'effect'
import { PageBridge } from './page-bridge.ts'

/**
 * The one frame agent-made HTML is drawn in (a stored page's card, the Deliverables preview, a question's preview, a page
 * in a browser tab of its own): an `iframe sandbox` on an opaque origin that cannot reach the page, the kernel or the
 * user's cookies, and whose content policy allows no network at all. It loads `PageFrame.path`, a small document with a
 * policy of its own, because the served app refuses inline scripts and a `srcdoc` frame takes that policy over. The frame
 * is its own document, so the page's `--notre-*` tokens are copied in as values, with system colours standing in when the
 * page cannot be read; under `:where(body)` the stored page's own CSS still wins.
 */

const themeFallbacks = {
  '--notre-color-bg': 'Canvas',
  '--notre-color-bg-raised': 'Canvas',
  '--notre-color-bg-muted': 'Canvas',
  '--notre-color-fg': 'CanvasText',
  '--notre-color-fg-muted': 'GrayText',
  '--notre-color-border': 'ButtonBorder',
  '--notre-color-border-strong': 'ButtonBorder',
  '--notre-color-accent': 'Highlight',
  '--notre-color-accent-subtle': 'Canvas',
  '--notre-color-success': 'CanvasText',
  '--notre-color-warning': 'CanvasText',
  '--notre-color-danger': 'CanvasText',
  '--notre-font-sans': 'system-ui, sans-serif',
  '--notre-font-mono': 'ui-monospace, monospace',
}

const themeStyle = (): string => {
  const root = globalThis.document?.documentElement
  const style = root === undefined ? undefined : globalThis.getComputedStyle(root)
  const declarations = Object.entries(themeFallbacks)
    .map(([name, fallback]) => `${name}: ${style?.getPropertyValue(name).trim() || fallback}`)
    .join(';')
  const scheme = root?.dataset['scheme'] ?? 'light dark'
  return (
    `<style>:root{${declarations}}html{color-scheme:${scheme}}` +
    `:where(body){margin:0;background:var(--notre-color-bg);color:var(--notre-color-fg);font:14px var(--notre-font-sans)}</style>`
  )
}

// The page's own height, each time it changes: the root box, not the viewport, so a short page lets its frame shrink.
const heightReporter =
  `<script>(()=>{const root=document.documentElement;const post=()=>parent.postMessage({type:'notre.frame-height',height:Math.ceil(root.getBoundingClientRect().height)},'*');` +
  `new ResizeObserver(post).observe(root);addEventListener('load',post)})()</script>`

/** What a frame tells its page's session, and gets from it. One object per card; two frames may be attached after each other. */
export interface PageStatePort {
  /** A frame is ready. `post` sends one message to it. */
  // oxlint-disable-next-line antislop/no-unknown-parameters -- the decoder entry: a frame may post anything, and `receive` decodes it
  readonly attach: (post: (message: PageStateValues) => void) => { readonly receive: (data: unknown) => void; readonly detach: () => void }
  /** The frame was drawn without its scripts, so nothing on it can be saved. */
  readonly withoutScripts: () => void
}

/** The port as a field of a view's model or a mount's arguments: it is the same object there, never a copy. */
export const PageStatePortSchema = Schema.declare<PageStatePort>(
  (value): value is PageStatePort =>
    typeof value === 'object' &&
    value !== null &&
    'attach' in value &&
    typeof value.attach === 'function' &&
    'withoutScripts' in value &&
    typeof value.withoutScripts === 'function',
)

/** A page asks for its values once it has a listener. */
export const PageStateOn = Schema.Struct({ type: Schema.Literal('notre.state-on') })
export type PageStateOn = typeof PageStateOn.Type

/** A page sets one value: `n` counts the sets of this frame from 1, `at` is the post of the values it last applied. Extra fields are ignored. */
export const PageStateSet = Schema.Struct({
  type: Schema.Literal('notre.state-set'),
  n: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  key: Schema.String.check(Schema.isBetweenLength(1, 200)),
  value: Schema.Json,
  pressed: Schema.Boolean,
  at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type PageStateSet = typeof PageStateSet.Type

/** The host answers with every value it shows, its `post` counted from 1 for this frame, and the last `n` it handled. Extra fields are ignored. */
export const PageStateValues = Schema.Struct({
  type: Schema.Literal('notre.state-values'),
  post: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  seen: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  values: Schema.Record(Schema.String, Schema.Json),
})
export type PageStateValues = typeof PageStateValues.Type

const stateScript = `(() => {
  const listeners = []
  const localSets = new Map()
  let values = null
  let asked = false
  let n = 0
  let post = 0
  let scheduled = false
  let pressToken = 0
  let recentPress = false

  const put = (target, key, value) => {
    Object.defineProperty(target, key, { value: value, writable: true, enumerable: true, configurable: true })
  }
  const isArray = value => Object.prototype.toString.call(value) === '[object Array]'
  const sameJson = (left, right) => {
    if (left === right) return true
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
    const leftArray = isArray(left)
    const rightArray = isArray(right)
    if (leftArray !== rightArray) return false
    if (leftArray) {
      if (left.length !== right.length) return false
      for (let index = 0; index < left.length; index++) if (!sameJson(left[index], right[index])) return false
      return true
    }
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (let index = 0; index < leftKeys.length; index++) {
      const key = leftKeys[index]
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false
      if (!sameJson(left[key], right[key])) return false
    }
    return true
  }
  const deliver = listener => {
    try {
      listener(JSON.parse(JSON.stringify(values)))
    } catch (error) {
      setTimeout(() => { throw error }, 0)
    }
  }
  const notify = () => {
    if (values === null) return
    const current = listeners.slice()
    for (let index = 0; index < current.length; index++) deliver(current[index])
  }
  const notifySoon = () => {
    if (scheduled) return
    scheduled = true
    setTimeout(() => {
      scheduled = false
      notify()
    }, 0)
  }
  const updatePress = () => {
    recentPress = true
    pressToken += 1
    const token = pressToken
    setTimeout(() => {
      if (token === pressToken) recentPress = false
    }, 5000)
  }
  addEventListener('pointerdown', updatePress)
  addEventListener('keydown', updatePress)

  const on = listener => {
    if (typeof listener !== 'function') return
    listeners.push(listener)
    if (!asked) {
      asked = true
      parent.postMessage({ type: 'notre.state-on' }, '*')
    }
    if (values !== null) setTimeout(() => deliver(listener), 0)
  }

  const set = (key, value) => {
    try {
      if (values === null) {
        console.warn('notre.state.set: values have not arrived yet')
        return
      }
      if (typeof key !== 'string' || key.length < 1 || key.length > 200) {
        console.error('notre.state.set: key must be a string of 1 to 200 characters')
        return
      }
      let text
      try {
        text = JSON.stringify(value)
      } catch (error) {
        console.error('notre.state.set: value cannot be written as JSON')
        return
      }
      if (typeof text !== 'string') {
        console.error('notre.state.set: value cannot be written as JSON')
        return
      }
      const parsed = JSON.parse(text)
      if (Object.prototype.hasOwnProperty.call(values, key) && sameJson(values[key], parsed)) return
      put(values, key, parsed)
      n += 1
      localSets.set(n, { key: key, value: parsed })
      const activation = typeof navigator !== 'undefined' && navigator ? navigator.userActivation : undefined
      const pressed = activation && typeof activation.isActive === 'boolean' ? activation.isActive === true : recentPress
      parent.postMessage({ type: 'notre.state-set', n: n, key: key, value: parsed, pressed: pressed, at: post }, '*')
      notifySoon()
    } catch (error) {
      console.error('notre.state.set failed', error)
    }
  }

  addEventListener('message', event => {
    if (!event || event.source !== parent) return
    const data = event.data
    if (!data || data.type !== 'notre.state-values') return
    if (typeof data.post !== 'number' || data.post < 1 || typeof data.seen !== 'number' || !data.values || typeof data.values !== 'object') return
    post = data.post
    const next = JSON.parse(JSON.stringify(data.values))
    const seen = data.seen
    localSets.forEach((entry, setN) => {
      if (setN <= seen) localSets.delete(setN)
    })
    localSets.forEach(entry => {
      put(next, entry.key, entry.value)
    })
    const first = values === null
    const changed = first || !sameJson(values, next)
    values = next
    if (changed) notify()
  })

  const frozen = Object.freeze({
    on: Object.freeze(on),
    set: Object.freeze(set),
  })
  const notre = Object.freeze({ state: frozen })
  Object.defineProperty(globalThis, 'notre', { value: notre, writable: false, configurable: false, enumerable: true })
})()`

const policyHead = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PageFrame.contentPolicy}">`

/** A stored page as the frame's document: the no-network policy, the page's theme, its height reporter, the state bridge when a port is given, then the page. */
const documentOf = (source: string, state: PageStatePort | undefined = undefined): string =>
  `${policyHead}${themeStyle()}${heightReporter}${state === undefined ? '' : `<script>${stateScript}</script>`}${source}`

const decodeFrameReady = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal(PageFrame.readyType) }))
const decodeFrameHeight = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal('notre.frame-height'), height: Schema.Finite }))

const Fit = Schema.Struct({ min: Schema.Number, max: Schema.Number })
type Fit = typeof Fit.Type

/** How long a frame that loaded may take to say it is ready before its page is drawn without its scripts. */
const readyGrace = '2 seconds'
/** How long the frame's document may take to load. Safari never says that it failed, so waiting for `load` alone would leave the frame empty. */
const loadGrace = '10 seconds'

/**
 * The last height of the pages drawn in this tab, by page and frame width: a card that scrolled away and is drawn anew
 * starts at the height it had, so the messages around it stay where they are.
 */
const lastHeights = new Map<string, number>()
const lastHeightsKept = 200
const heightKey = (frame: HTMLIFrameElement, source: string) => `${frame.clientWidth}:${source}`

const rememberHeight = (key: string, height: number) => {
  lastHeights.delete(key)
  lastHeights.set(key, height)
  const oldest = lastHeights.keys().next()
  if (lastHeights.size > lastHeightsKept && oldest.done !== true) lastHeights.delete(oldest.value)
}

/** One listener for as long as the frame is mounted. */
const listening = <Name extends 'load' | 'message'>(target: EventTarget, name: Name, hear: (event: Event) => void) =>
  Effect.acquireRelease(
    Effect.sync(() => target.addEventListener(name, hear)),
    () => Effect.sync(() => target.removeEventListener(name, hear)),
  )

/**
 * Loads the frame's document and hands it the page each time it says it is ready: `opened` runs then, and `hear` gets every
 * other message of the page. A frame that never gets ready (its document was refused or did not arrive) draws the page as
 * `srcdoc` with scripts disabled so its text stays readable, and nothing it says is heard. Each load answers whether the
 * page has its scripts.
 */
const pageLoader = Effect.fn('page-frame load')(function* (
  frame: HTMLIFrameElement,
  on: { readonly hear: (message: MessageEvent) => void; readonly opened?: () => void },
) {
  let source = ''
  let ready = yield* Deferred.make<void>()
  let loaded = yield* Deferred.make<void>()
  yield* listening(frame, 'load', () => Deferred.doneUnsafe(loaded, Effect.void))
  yield* listening(globalThis, 'message', event => {
    // The frame's origin is opaque, so its window is what names it, and `*` is the only address it has.
    if (!(event instanceof MessageEvent) || event.source !== frame.contentWindow || frame.hasAttribute('srcdoc')) return
    if (Option.isSome(decodeFrameReady(event.data))) {
      Deferred.doneUnsafe(ready, Effect.void)
      frame.contentWindow?.postMessage({ type: PageFrame.messageType, source }, '*')
      on.opened?.()
      return
    }
    on.hear(event)
  })

  return (next: string) =>
    Effect.gen(function* () {
      source = next
      ready = yield* Deferred.make<void>()
      loaded = yield* Deferred.make<void>()
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.removeAttribute('srcdoc')
      frame.src = PageFrame.path
      const givenUp = Deferred.await(loaded).pipe(
        Effect.timeoutOption(loadGrace),
        Effect.flatMap(arrived => (Option.isSome(arrived) ? Effect.sleep(readyGrace) : Effect.void)),
      )
      const answered = yield* Effect.raceFirst(Effect.as(Deferred.await(ready), true), Effect.as(givenUp, false))
      if (!answered) {
        // Only the served document receives the frame's response policies. Keep the fallback static.
        frame.setAttribute('sandbox', '')
        frame.srcdoc = `${policyHead}${next}`
      }

      return answered
    })
})

/**
 * Draws the page. It can do two things here: with `fit`, ask for a height, which is kept between the two bounds; past `max`
 * it scrolls inside; and with `state`, talk to its page's session. Another page for the same frame loads the document
 * again. `label` is the frame's accessible name, so two frames in one view are two mounts.
 */
const DrawPage = Mount.make(
  'DrawPage',
  { args: { label: Schema.String, source: Schema.String, fit: Schema.NullOr(Fit), state: Schema.NullOr(PageStatePortSchema) } },
  (frame: HTMLIFrameElement, args, changes) =>
    Effect.gen(function* () {
      let now = args
      let attached: ReturnType<PageStatePort['attach']> | undefined = undefined
      const detach = () => {
        attached?.detach()
        attached = undefined
      }
      yield* Effect.addFinalizer(() => Effect.sync(detach))
      const load = yield* pageLoader(frame, {
        opened: () => {
          detach()
          if (now.state !== null) attached = now.state.attach(message => frame.contentWindow?.postMessage(message, '*'))
        },
        hear: ({ data }) => {
          if (Option.isNone(decodeFrameHeight(data))) {
            attached?.receive(data)
            return
          }
          const height = SandboxedPage.fittedHeight({ data, fit: now.fit })
          if (Option.isNone(height)) return
          frame.style.height = `${height.value}px`
          rememberHeight(heightKey(frame, now.source), height.value)
        },
      })
      const draw = (next: typeof args) =>
        Effect.suspend(() => {
          now = next
          detach()
          const last = next.fit === null ? undefined : lastHeights.get(heightKey(frame, next.source))
          if (last !== undefined) frame.style.height = `${last}px`

          return Effect.tap(load(next.source), scripted => Effect.sync(() => (scripted ? undefined : next.state?.withoutScripts())))
        })
      yield* changes.pipe(
        Stream.switchMap(next => Stream.fromEffect(draw(next))),
        Stream.runDrain,
      )

      return Component.noop
    }),
)

/** Pages drawn beside each other, by the name they share: what a person scrolls in one, the others follow. */
const besideEachOther = new Map<string, Set<HTMLIFrameElement>>()

const joining = (frame: HTMLIFrameElement, together: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const frames = besideEachOther.get(together) ?? new Set()
      besideEachOther.set(together, frames.add(frame))
    }),
    () =>
      Effect.sync(() => {
        const frames = besideEachOther.get(together)
        frames?.delete(frame)
        if (frames?.size === 0) besideEachOther.delete(together)
      }),
  )

/**
 * Draws a page that follows the app: it is loaded once, and every later state (the picks, comment mode, the pins to
 * follow) is posted to it, so its scroll and its own state stay. What it says back is decoded; the app decides what it
 * means, and a page can only ever point at a spot of itself.
 */
const DrawLivePage = Mount.makeStream(
  'DrawLivePage',
  { args: { label: Schema.String, html: Schema.String, state: PageBridge.State, together: Schema.String } },
  (frame: HTMLIFrameElement, args, changes) =>
    Stream.callback<typeof PageBridge.Said.Type>(queue =>
      Effect.gen(function* () {
        let now = args
        const post = () => frame.contentWindow?.postMessage({ type: PageBridge.stateType, state: now.state }, '*')
        const load = yield* pageLoader(frame, {
          hear: ({ data }) => {
            const said = PageBridge.heard(data)
            if (Option.isNone(said)) return
            if (said.value.type === PageBridge.readyType) post()
            else if (said.value.type === 'notre.page-scroll') {
              const { path, x, y } = said.value
              for (const other of besideEachOther.get(args.together) ?? [])
                if (other !== frame) other.contentWindow?.postMessage({ type: PageBridge.scrollType, path, x, y }, '*')
            } else Queue.offerUnsafe(queue, said.value)
          },
        })
        if (args.together !== '') yield* joining(frame, args.together)
        let drawn: string | undefined
        // Loading runs beside the states, so a pick made while the page still loads is not held back behind it.
        yield* changes.pipe(
          Stream.tap(next =>
            Effect.sync(() => {
              now = next
              post()
            }),
          ),
          Stream.filter(next => next.html !== drawn),
          Stream.switchMap(next =>
            Stream.fromEffect(
              Effect.suspend(() => {
                drawn = next.html

                return load(`${policyHead}${themeStyle()}${PageBridge.script(next.state)}${next.html}`)
              }),
            ),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        )
      }),
    ),
)

/** The frame of an agent-made page, and what its tests compare with. */
export class SandboxedPage {
  /** The state script the frame adds when a port is given, without its `<script>` tag. */
  static readonly stateScript = stateScript

  /** The mount that draws `html` with the page's theme, as tall as its content when `fit` gives it bounds. */
  static readonly drawn = (options: { readonly label: string; readonly html: string; readonly fit?: Fit; readonly state?: PageStatePort }) =>
    DrawPage({ label: options.label, source: documentOf(options.html, options.state), fit: options.fit ?? null, state: options.state ?? null })

  /** The frame itself; the caller adds its own class. Without `fit` it fills the box the class gives it. */
  static readonly frame = <M>(h: Html.H<M>, options: { readonly label: string; readonly html: string; readonly fit?: Fit; readonly state?: PageStatePort }) =>
    SandboxedPage.bare(h, options.label).onMount(SandboxedPage.drawn(options))

  /** The mount of a page that follows `state` without loading again; it reports the spots a person points at (`PageBridge.Said`). */
  static readonly live = (options: {
    readonly label: string
    readonly html: string
    readonly state: typeof PageBridge.State.Type
    /** Pages with the same name scroll together. */
    readonly together?: string
  }) => DrawLivePage({ ...options, together: options.together ?? '' })

  /** The frame for `live`: the caller maps the mount's reports to its own messages. */
  static readonly liveFrame = <M>(h: Html.H<M>, label: string) => SandboxedPage.bare(h, label)

  /** The same frame for a page that is a document of its own, with none of the app's theme: a file in its own tab. */
  static readonly fileFrame = <M>(h: Html.H<M>, options: { readonly label: string; readonly source: string }) =>
    SandboxedPage.bare(h, options.label).onMount(SandboxedPage.drawnFile(options))

  static readonly drawnFile = (options: { readonly label: string; readonly source: string }) => DrawPage({ ...options, fit: null, state: null })

  /** The height a frame takes for what its page reported, kept between the frame's bounds; anything else changes nothing. */
  static readonly fittedHeight = (input: { readonly data: unknown; readonly fit: Fit | null }): Option.Option<number> => {
    const { fit } = input
    return fit === null ? Option.none() : decodeFrameHeight(input.data).pipe(Option.map(message => Math.min(fit.max, Math.max(fit.min, message.height))))
  }

  private static readonly bare = <M>(h: Html.H<M>, label: string) =>
    h.iframe.attr('aria-label', label).attr('sandbox', 'allow-scripts').attr('referrerpolicy', 'no-referrer')
}
