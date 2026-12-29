import { Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Queue, Schema, Stream } from 'effect'
import { placeBeside } from './placement.ts'

/**
 * The walkthrough renderer: a ring around the current control and a small card beside it, never dimming or blocking the
 * page. Its own chunk, loaded with the first walkthrough started (`walkthrough.start`). While it is mounted the card alone
 * owns its step: Next, Back and the arrows move it and report each move as `Stepped`, and the shell's copy only follows.
 * A late echo of an older step never moves the card. This mount resolves the target inside the focused panel of the
 * walkthrough's kind (two boards keep their own controls), skips a missing or hidden control both ways, and reports
 * Done, Esc, ✕ and an empty step through events.
 * Shared with the tooltip host: `anchoredPanel` for the card, `placeBeside` for its placement, `buttonClasses`,
 * `phoneTargets` and `iconMasks` for its controls.
 */

const WalkthroughStep = Schema.Struct({
  target: Schema.String,
  title: Schema.String,
  text: Schema.String,
  phoneText: Schema.optionalKey(Schema.String),
})

const WalkthroughHostEvents = UiSchema.TaggedEnum({
  Stepped: { step: Schema.Number },
  Closed: {},
  Empty: {},
})
type WalkthroughHostEvents = typeof WalkthroughHostEvents.Type

const WalkthroughHostProps = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  panel: Schema.String,
  panelId: Schema.String,
  steps: Schema.Array(WalkthroughStep),
  step: Schema.Number,
})
type WalkthroughHostProps = typeof WalkthroughHostProps.Type
type WalkthroughStep = typeof WalkthroughStep.Type

const styles = {
  ring: css.class({
    position: 'fixed',
    zIndex: 49,
    display: 'block',
    boxSizing: 'border-box',
    pointerEvents: 'none',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'md',
  }),
  card: css.class({ outline: 'none', padding: 1.25, gap: 1 }),
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  text: css.class({ margin: 0, fontSize: 'sm', color: 'fg', lineHeight: 'tight' }),
  foot: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  count: css.class({ fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  actions: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
}

const editable = (target: EventTarget | null) =>
  target instanceof Element &&
  (target.closest('input, textarea, select, [contenteditable="true"]') !== null || (target instanceof HTMLElement && target.isContentEditable))

const escapeSelectorValue = (value: string) => value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')

const WalkthroughMount = Mount.makeStream(
  'Walkthrough',
  { args: WalkthroughHostProps },
  (host: HTMLElement, initial: WalkthroughHostProps, changes: Stream.Stream<WalkthroughHostProps>) =>
    Stream.callback<WalkthroughHostEvents>(queue => {
      let teardown: () => void = () => undefined
      return Effect.gen(function* () {
        while (!host.isConnected) yield* Effect.yieldNow
        const doc = host.ownerDocument
        const view = doc.defaultView ?? globalThis
        const emit = (event: WalkthroughHostEvents) => Queue.offerUnsafe(queue, event)

        let args = initial
        let current = initial.step
        let closed = false
        let reportedEmpty = false
        let shown = false
        let focused = false
        let savedFocus: HTMLElement | null = null
        let rootPanel: HTMLElement | null = null
        let observedRoot: HTMLElement | null = null
        let rootObserver: MutationObserver | null = null
        let frame: number | undefined
        let timer: ReturnType<typeof globalThis.setTimeout> | undefined
        let emptyFrames = 0

        const ring = doc.createElement('div')
        ring.className = styles.ring
        ring.dataset['walkthroughRing'] = ''
        ring.style.display = 'none'

        const card = doc.createElement('div')
        card.className = classes(styles.card, anchoredPanel.popup, phoneTargets)
        card.dataset['walkthroughCard'] = ''
        card.setAttribute('role', 'dialog')
        card.setAttribute('aria-modal', 'false')
        card.setAttribute('aria-labelledby', 'walkthrough-title')
        card.setAttribute('aria-describedby', 'walkthrough-text')
        card.tabIndex = -1
        card.style.zIndex = '50'
        card.style.margin = '0'
        card.style.display = 'none'

        const header = doc.createElement('div')
        header.className = styles.head
        const titleEl = doc.createElement('h2')
        titleEl.className = anchoredPanel.title
        titleEl.id = 'walkthrough-title'
        titleEl.dataset['walkthroughTitle'] = ''
        const closeButton = doc.createElement('button')
        closeButton.type = 'button'
        closeButton.className = buttonClasses.iconSm
        closeButton.setAttribute('aria-label', 'Close walkthrough')
        closeButton.dataset['walkthroughClose'] = ''
        const closeIcon = doc.createElement('span')
        closeIcon.className = iconMasks.close
        closeIcon.setAttribute('aria-hidden', 'true')
        closeButton.append(closeIcon)
        header.append(titleEl, closeButton)

        const textEl = doc.createElement('p')
        textEl.className = styles.text
        textEl.id = 'walkthrough-text'
        textEl.dataset['walkthroughText'] = ''

        const footer = doc.createElement('div')
        footer.className = styles.foot
        const countEl = doc.createElement('span')
        countEl.className = styles.count
        countEl.dataset['walkthroughCount'] = ''
        const backButton = doc.createElement('button')
        backButton.type = 'button'
        backButton.className = buttonClasses.ghostSm
        backButton.dataset['walkthroughPrev'] = ''
        backButton.textContent = 'Back'
        const nextButton = doc.createElement('button')
        nextButton.type = 'button'
        nextButton.className = buttonClasses.ghostSm
        nextButton.dataset['walkthroughNext'] = ''
        nextButton.textContent = 'Next'
        const actions = doc.createElement('div')
        actions.className = styles.actions
        actions.append(nextButton)
        footer.append(countEl, actions)

        card.append(header, textEl, footer)
        host.append(ring, card)

        const schedule = (run: () => void) => {
          if (typeof view.requestAnimationFrame === 'function') frame = view.requestAnimationFrame(run)
          else timer = globalThis.setTimeout(run, 0)
        }
        const cancelFrame = () => {
          if (frame !== undefined && typeof view.cancelAnimationFrame === 'function') view.cancelAnimationFrame(frame)
          frame = undefined
          if (timer !== undefined) {
            globalThis.clearTimeout(timer)
            timer = undefined
          }
        }

        const panelRoot = (): HTMLElement | null => {
          if (args.panelId === '') return null
          const found = doc.querySelector(`[data-wb-body="${escapeSelectorValue(args.panelId)}"]`)
          return found instanceof HTMLElement ? found : null
        }

        const visible = (element: HTMLElement): boolean => {
          if (!element.isConnected) return false
          if (element.hasAttribute('hidden') || element.closest('[hidden]') !== null) return false
          let node: HTMLElement | null = element
          while (node !== null) {
            const style = view.getComputedStyle(node)
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
            node = node.parentElement
          }
          const rect = element.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return false
          if (typeof element.checkVisibility === 'function') {
            try {
              if (!element.checkVisibility({ visibilityProperty: true })) return false
            } catch {
              // A happy-dom or older browser without checkVisibility options: the rect and styles above decide.
            }
          }
          return true
        }

        const targetIn = (root: HTMLElement, selector: string): HTMLElement | null => {
          try {
            for (const found of root.querySelectorAll(selector)) if (found instanceof HTMLElement && visible(found)) return found
          } catch {
            return null
          }
          return null
        }

        const available = (root: HTMLElement) =>
          args.steps.flatMap((step, index) => {
            const element = targetIn(root, step.target)
            return element === null ? [] : [{ index, element, step }]
          })

        const hide = () => {
          ring.style.display = 'none'
          card.style.display = 'none'
          shown = false
        }

        const scrollBy = (element: HTMLElement, delta: number) => {
          if (delta === 0) return
          let node = element.parentElement
          while (node !== null && node !== doc.body && node !== doc.documentElement) {
            const style = view.getComputedStyle(node)
            if (/(auto|scroll)/u.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
              const before = node.scrollTop
              node.scrollTop += delta
              if (node.scrollTop !== before) return
            }
            node = node.parentElement
          }
          if (typeof view.scrollBy === 'function') view.scrollBy(0, delta)
        }

        const place = (element: HTMLElement, moveIntoView: boolean) => {
          const step = args.steps[current]
          const width = view.innerWidth
          const height = view.innerHeight
          const phone = width < 768
          if (step !== undefined) {
            ring.dataset['walkthroughTarget'] = step.target
            textEl.textContent = phone ? (step.phoneText ?? step.text) : step.text
          }
          ring.dataset['walkthroughPanel'] = args.panelId
          if (moveIntoView && typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: phone ? 'center' : 'nearest', inline: 'nearest' })
          const paintRing = (rect: DOMRect) => {
            const pad = 3
            ring.style.left = `${rect.left - pad}px`
            ring.style.top = `${rect.top - pad}px`
            ring.style.width = `${rect.width + pad * 2}px`
            ring.style.height = `${rect.height + pad * 2}px`
          }
          let targetRect = element.getBoundingClientRect()
          ring.style.display = 'block'
          card.style.display = ''
          shown = true
          paintRing(targetRect)
          if (phone) {
            card.style.position = ''
            card.style.left = ''
            card.style.right = ''
            card.style.top = ''
            card.style.bottom = ''
            const cardRect = card.getBoundingClientRect()
            if (moveIntoView && cardRect.height > 0) {
              const gap = 8
              const overlap = targetRect.bottom - (cardRect.top - gap)
              if (overlap > 0) {
                scrollBy(element, overlap)
                targetRect = element.getBoundingClientRect()
                paintRing(targetRect)
              }
            }
          } else {
            card.style.position = 'fixed'
            card.style.right = ''
            card.style.bottom = ''
            const cardRect = card.getBoundingClientRect()
            const at = placeBeside({
              anchor: targetRect,
              tip: { width: cardRect.width || 320, height: cardRect.height || 140 },
              side: 'bottom',
              align: 'start',
              viewport: { width, height },
              gap: 8,
            })
            card.style.left = `${at.left}px`
            card.style.top = `${at.top}px`
          }
        }

        const focusCard = () => {
          if (focused) return
          focused = true
          const remember = () => {
            const active = doc.activeElement
            if (active instanceof HTMLElement && active !== doc.body && active !== card && !card.contains(active) && active.isConnected) savedFocus = active
          }
          remember()
          schedule(() => {
            if (!card.isConnected) return
            remember()
            card.focus({ preventScroll: true })
          })
        }

        const render = (
          items: ReadonlyArray<{ readonly index: number; readonly element: HTMLElement; readonly step: WalkthroughStep }>,
          position: number,
          moveIntoView: boolean,
        ) => {
          const item = items[position]
          if (item === undefined) return
          titleEl.textContent = item.step.title
          countEl.textContent = `${position + 1} of ${items.length}`
          nextButton.textContent = position === items.length - 1 ? 'Done' : 'Next'
          if (position === 0) {
            const hadFocus = doc.activeElement === backButton
            backButton.remove()
            if (hadFocus) nextButton.focus({ preventScroll: true })
          } else if (backButton.parentElement !== actions) {
            actions.insertBefore(backButton, nextButton)
          }
          card.dataset['walkthroughId'] = args.id
          card.dataset['walkthroughStep'] = String(current + 1)
          ring.dataset['walkthroughPanel'] = args.panelId
          ring.dataset['walkthroughTarget'] = item.step.target
          place(item.element, moveIntoView)
          focusCard()
        }

        /**
         * Shows the card's own step (`current`). A control comes into view only when its step first shows: a scroll, a
         * resize or a change in the panel moves the ring and the card, never the page.
         */
        const evaluate = (moveIntoView = false) => {
          if (closed) return
          const root = panelRoot()
          if (root === null) {
            watchRoot()
            return
          }
          rootPanel = root
          bodyObserver.disconnect()
          watchPanel(root)
          if (root.querySelector('[data-wb-body-loading]') !== null) return
          if (root.childElementCount === 0) {
            emptyFrames += 1
            if (emptyFrames < 2) {
              schedule(() => evaluate())
              return
            }
          }
          const items = available(root)
          if (items.length === 0) {
            hide()
            if (!reportedEmpty) {
              reportedEmpty = true
              emit(WalkthroughHostEvents.Empty())
            }
            return
          }
          let position = items.findIndex(item => item.index === current)
          let firstShow = moveIntoView || !shown
          if (position === -1) {
            const next = items.find(item => item.index > current) ?? items[items.length - 1]
            if (next === undefined) return
            const moved = next.index !== current
            current = next.index
            position = items.findIndex(item => item.index === current)
            if (moved) {
              firstShow = true
              emit(WalkthroughHostEvents.Stepped({ step: current }))
            }
          }
          if (!shown) emptyFrames = 0
          render(items, position, firstShow)
        }

        const reposition = () => {
          if (closed || !shown) return
          const root = panelRoot()
          if (root === null) return
          const step = args.steps[current]
          if (step === undefined) return
          const element = targetIn(root, step.target)
          if (element === null) {
            evaluate()
            return
          }
          place(element, false)
        }

        const move = (direction: -1 | 1) => {
          if (closed) return
          const root = panelRoot() ?? rootPanel
          if (root === null) return
          const items = available(root)
          if (items.length === 0) {
            close(true)
            return
          }
          let positionIndex = items.findIndex(item => item.index === current)
          if (positionIndex === -1) {
            evaluate()
            positionIndex = items.findIndex(item => item.index === current)
          }
          if (positionIndex === -1) return
          if (direction > 0 && positionIndex === items.length - 1) return
          if (direction < 0 && positionIndex === 0) return
          const next = items[positionIndex + direction]
          if (next === undefined) return
          current = next.index
          emit(WalkthroughHostEvents.Stepped({ step: current }))
          render(items, positionIndex + direction, true)
        }

        const close = (empty = false) => {
          if (closed) return
          closed = true
          hide()
          emit(empty ? WalkthroughHostEvents.Empty() : WalkthroughHostEvents.Closed())
        }

        const watchPanel = (root: HTMLElement) => {
          if (rootObserver !== null && observedRoot === root) return
          rootObserver?.disconnect()
          observedRoot = root
          rootObserver = new MutationObserver(() => {
            if (!shown) evaluate()
            else reposition()
          })
          rootObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style', 'class'] })
        }

        const bodyObserver = new MutationObserver(() => {
          if (closed) return
          if (rootPanel === null || !rootPanel.isConnected) evaluate()
        })

        const watchRoot = () => {
          if (rootObserver !== null && rootPanel !== null && rootPanel.isConnected) return
          if (rootPanel === null) bodyObserver.observe(doc.body, { childList: true, subtree: true })
        }

        const onKeyDown = (event: KeyboardEvent) => {
          if (closed || event.defaultPrevented) return
          if (event.key === 'Escape') {
            event.preventDefault()
            close()
            return
          }
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          const active = doc.activeElement
          if (active !== null && active !== doc.body && !card.contains(active)) return
          if (event.metaKey || event.ctrlKey || event.altKey || editable(event.target)) return
          event.preventDefault()
          move(event.key === 'ArrowRight' ? 1 : -1)
        }

        closeButton.addEventListener('click', () => close())
        backButton.addEventListener('click', () => move(-1))
        nextButton.addEventListener('click', () => {
          const root = panelRoot() ?? rootPanel
          if (root === null) return close()
          const items = available(root)
          const at = items.findIndex(item => item.index === current)
          if (at === -1 || at === items.length - 1) close()
          else move(1)
        })
        doc.addEventListener('keydown', onKeyDown)
        view.addEventListener('scroll', reposition, { capture: true, passive: true })
        view.addEventListener('resize', reposition, { passive: true })

        teardown = () => {
          closed = true
          cancelFrame()
          rootObserver?.disconnect()
          bodyObserver.disconnect()
          doc.removeEventListener('keydown', onKeyDown)
          view.removeEventListener('scroll', reposition, { capture: true })
          view.removeEventListener('resize', reposition)
          // Read the focus before removing the card: taking it away drops the active element to the body.
          const active = doc.activeElement
          const elsewhere = active !== null && active !== doc.body && active.isConnected && !card.contains(active)
          ring.remove()
          card.remove()
          if (elsewhere) return
          if (savedFocus !== null && savedFocus.isConnected && savedFocus !== doc.body) {
            savedFocus.focus({ preventScroll: true })
            return
          }
          // Where the focus was is gone (the menu the card was started from closed): it goes to the control the card's
          // last step pointed at, so the keyboard goes on from where the person was looking instead of the page's body.
          const lastStep = args.steps[current]
          const root = panelRoot()
          const control = root === null || lastStep === undefined ? null : targetIn(root, lastStep.target)
          control?.focus({ preventScroll: true })
        }

        watchRoot()
        evaluate(true)

        yield* changes.pipe(
          Stream.runForEach(next =>
            Effect.sync(() => {
              // The card owns its step (`current`): a new props value only refreshes the copy it draws from.
              args = next
              if (closed) return
              reposition()
            }),
          ),
          Effect.forkScoped,
        )
        return yield* Effect.never
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            teardown()
          }),
        ),
      )
    }),
)

const WalkthroughHostDef = Html.component({
  name: 'WalkthroughHost',
  props: WalkthroughHostProps,
  model: Schema.Null,
  message: WalkthroughHostEvents,
  events: WalkthroughHostEvents,
})

export const WalkthroughHost = WalkthroughHostDef.make({
  init: $ => $.set(null),
  update: {
    Stepped: ($, { step }) => $.emit(WalkthroughHostEvents.Stepped({ step })),
    Closed: $ => $.emit(WalkthroughHostEvents.Closed()),
    Empty: $ => $.emit(WalkthroughHostEvents.Empty()),
  },
  view: (h, _model) =>
    h.div.attr('data-walkthrough-host', '').onMount(
      WalkthroughMount({
        id: h.props.id,
        title: h.props.title,
        panel: h.props.panel,
        panelId: h.props.panelId,
        steps: h.props.steps,
        step: h.props.step,
      }),
    ),
})
