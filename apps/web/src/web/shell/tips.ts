import { Mount } from '@effect/ui'
import { Effect, Stream } from 'effect'
import { css } from '@notrecode/design/css'

/**
 * DSH's tooltip on an icon button (owner round 4, r4-img4): a small dark bubble beside the control, after a short hover
 * (`TipRules.delay`) or on keyboard focus. One for the whole page: any element with `data-tip="<words>"` gets it, beside it on the side
 * `data-tip-side` names (`right`, `left`, `top`, `bottom`; `top` by default), flipped to the other side when its own has
 * no room and clamped to the window; `data-tip-align="start"` hangs it from the control's leading edge (VS Code's and
 * Chrome's tab hovercards). The bubble is a manual popover, so it sits in the top layer above every pane and is never
 * clipped by a scroll box. The control keeps its own `aria-label`; the bubble only shows it to a pointer. A long text
 * wraps, so a cut line's tip reads whole; `data-tip-when="cut"` shows it only while the element's text, or text inside
 * it, is cut (`scrollWidth > clientWidth`), else the tip of the nearest tipped element around it. A tip that changes under the
 * pointer or the focus shows its new words at once (GitHub's and DSH's copy buttons): a press on Copy reads "Copied".
 */

/**
 * macOS's and VS Code's timing (owner round 29: 300 ms flickered as the pointer crossed the page): the first hover tip
 * after a calm rest, the next one at once while the pointer moves between tipped controls (`skipWindow` after the last
 * tip hid). Focus shows a tip at once. A place whose own text already says it declares `data-tip-when="cut"`.
 */
const tipTiming = { first: 650, skipWindow: 500 }

const tipDelay = (input: { readonly now: number; readonly lastHiddenAt: number | null }) =>
  input.lastHiddenAt !== null && input.now - input.lastHiddenAt <= tipTiming.skipWindow ? 0 : tipTiming.first

/** A finger has no hover to rest on: a tap would flash the bubble over what it pressed. */
const tipHovers = (pointerType: string) => pointerType !== 'touch'

/** The gap between the control and the bubble, and to the window's edge. */
const gap = 6

const bubble = css.class({
  position: 'fixed',
  inset: 'auto',
  margin: 0,
  maxWidth: 'min(420px, calc(100vw - 12px))',
  paddingBlock: 0.5,
  paddingInline: 1,
  border: 0,
  borderRadius: 'md',
  backgroundColor: 'bg-inverse',
  color: 'fg-inverse',
  fontSize: 'sm',
  lineHeight: 'tight',
  pointerEvents: 'none',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
})

type Overflow = { readonly scrollWidth: number; readonly clientWidth: number }

/** Some box draws less than its content: a cut label. */
const anyCut = (boxes: ReadonlyArray<Overflow>) => boxes.some(box => box.scrollWidth > box.clientWidth)

/** A `data-tip-when="cut"` element whose text fits, its own and its children's: its tip would repeat what it shows. */
const fits = (target: HTMLElement) => target.dataset['tipWhen'] === 'cut' && !anyCut([target, ...target.querySelectorAll<HTMLElement>('*')])

/**
 * A control, or a tipped label inside one, whose own menu, list or dialog is open: the tip would cover what it opened,
 * and that already says what the control is for. `aria-expanded` alone is not enough: a section unfolded in the page has it.
 */
const opened = (target: Element) => target.closest('[aria-haspopup][aria-expanded="true"]') !== null

type Side = 'right' | 'left' | 'top' | 'bottom'
type Align = 'center' | 'start'
type Box = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number }
type Size = { readonly width: number; readonly height: number }
const sideOf = (value: string | undefined): Side => (value === 'right' || value === 'left' || value === 'bottom' ? value : 'top')
const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } satisfies Readonly<Record<Side, Side>>

const clamp = (input: { readonly at: number; readonly size: number; readonly room: number }) => Math.min(Math.max(gap, input.at), input.room - input.size - gap)

/** Where the bubble goes beside `anchor`: on its side, or the other one when its own has no room, kept inside the window. */
const tipPlacement = (input: { readonly anchor: Box; readonly tip: Size; readonly side: Side; readonly align: Align; readonly viewport: Size }) => {
  const { anchor, tip, viewport } = input
  const room = {
    top: anchor.top - gap - tip.height >= gap,
    bottom: anchor.bottom + gap + tip.height <= viewport.height - gap,
    left: anchor.left - gap - tip.width >= gap,
    right: anchor.right + gap + tip.width <= viewport.width - gap,
  } satisfies Readonly<Record<Side, boolean>>
  const side = room[input.side] || !room[opposite[input.side]] ? input.side : opposite[input.side]
  const across = input.align === 'start' ? anchor.left : anchor.left + anchor.width / 2 - tip.width / 2
  const down = input.align === 'start' ? anchor.top : anchor.top + anchor.height / 2 - tip.height / 2
  const at = {
    right: { left: anchor.right + gap, top: down },
    left: { left: anchor.left - gap - tip.width, top: down },
    top: { left: across, top: anchor.top - gap - tip.height },
    bottom: { left: across, top: anchor.bottom + gap },
  } satisfies Readonly<Record<Side, { readonly left: number; readonly top: number }>>
  return {
    left: clamp({ at: at[side].left, size: tip.width, room: viewport.width }),
    top: clamp({ at: at[side].top, size: tip.height, room: viewport.height }),
  }
}

/** The tip's rules as plain functions: its timing, whether a label is cut or its control's menu is open, and where the bubble goes. */
export class TipRules {
  static readonly delay = tipDelay
  static readonly hovers = tipHovers
  static readonly anyCut = anyCut
  static readonly opened = opened
  static readonly placement = tipPlacement
}

export const Tips = Mount.makeStream('ShellTips', { args: {} }, (host: Element) =>
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const tip = document.createElement('div')
        tip.className = bubble
        tip.setAttribute('popover', 'manual')
        tip.setAttribute('role', 'tooltip')
        tip.dataset['shellTip'] = ''
        host.append(tip)
        let timer: ReturnType<typeof globalThis.setTimeout> | undefined
        let shownFor: Element | null = null
        /** The tipped element under the pointer, kept across a press (which hides the bubble but not the hover). */
        let hovered: HTMLElement | null = null
        /** The tipped element a touch last pressed: it is neither hovered nor focused, yet its Copy → Copied must show. */
        let pressed: HTMLElement | null = null
        /** When the last shown tip hid: a tip asked for soon after shows at once. */
        let lastHiddenAt: number | null = null
        const hide = () => {
          globalThis.clearTimeout(timer)
          if (shownFor !== null) lastHiddenAt = globalThis.performance.now()
          shownFor = null
          if (tip.matches(':popover-open')) tip.hidePopover()
        }
        const show = (asked: HTMLElement) => {
          // A cut label that fits says nothing, and the tipped element around it (a row's own hint) speaks instead.
          let target: HTMLElement | null = asked
          while (target !== null && fits(target)) target = target.parentElement?.closest<HTMLElement>('[data-tip]') ?? null
          const words = target?.dataset['tip'] ?? ''
          if (target === null || words === '' || !target.isConnected || opened(target)) return
          shownFor = asked
          tip.textContent = words
          if (!tip.matches(':popover-open')) tip.showPopover()
          const at = tipPlacement({
            anchor: target.getBoundingClientRect(),
            tip: tip.getBoundingClientRect(),
            side: sideOf(target.dataset['tipSide']),
            align: target.dataset['tipAlign'] === 'start' ? 'start' : 'center',
            viewport: { width: globalThis.innerWidth, height: globalThis.innerHeight },
          })
          tip.style.left = `${at.left}px`
          tip.style.top = `${at.top}px`
        }
        const targetOf = (event: Event) => (event.target instanceof Element ? event.target.closest<HTMLElement>('[data-tip]') : null)
        const onOver = (event: PointerEvent) => {
          if (!tipHovers(event.pointerType)) return
          const target = targetOf(event)
          hovered = target
          // With no tip shown yet, leaving for a place without one must still end the wait of the control it left.
          if (target !== null && target === shownFor) return
          hide()
          if (target === null) return
          const delay = tipDelay({ now: globalThis.performance.now(), lastHiddenAt })
          if (delay === 0) show(target)
          else timer = globalThis.setTimeout(() => show(target), delay)
        }
        const onFocus = (event: Event) => {
          const target = targetOf(event)
          // A keyboard's focus shows the tip at once; a click's focus does not (the pointer already saw it). A touch
          // screen shows none: a sheet that hands its first row the focus on open drew a bubble over the next row.
          if (target === null || !target.matches(':focus-visible') || globalThis.matchMedia?.('(hover: none)').matches === true) return
          hide()
          // A popover that closes or opens hands the focus over inside its own show: the bubble shows once that is done.
          queueMicrotask(() => (document.activeElement === target ? show(target) : undefined))
        }
        const onPress = (event: PointerEvent) => {
          pressed = tipHovers(event.pointerType) ? null : targetOf(event)
          hide()
        }
        const onKey = (event: KeyboardEvent) => (event.key === 'Escape' ? hide() : undefined)
        // A control that answers a press by renaming itself (Copy → Copied) says so in its tip at once.
        const renamed = new MutationObserver(records => {
          for (const record of records) {
            const target = record.target
            if (!(target instanceof HTMLElement) || target.dataset['tip'] === record.oldValue) continue
            if (target === hovered || target === document.activeElement || target === pressed) {
              hide()
              show(target)
              // A touch has no pointer leaving to hide it: the answer stays long enough to read.
              if (target === pressed) timer = globalThis.setTimeout(hide, 1500)
            }
          }
        })
        renamed.observe(document.body, { subtree: true, attributes: true, attributeFilter: Array.of('data-tip'), attributeOldValue: true })
        document.addEventListener('pointerover', onOver, { passive: true })
        document.addEventListener('pointerdown', onPress, { passive: true, capture: true })
        document.addEventListener('focusin', onFocus)
        document.addEventListener('focusout', hide)
        document.addEventListener('scroll', hide, { passive: true, capture: true })
        document.addEventListener('keydown', onKey)
        return () => {
          hide()
          renamed.disconnect()
          document.removeEventListener('pointerover', onOver)
          document.removeEventListener('pointerdown', onPress, { capture: true })
          document.removeEventListener('focusin', onFocus)
          document.removeEventListener('focusout', hide)
          document.removeEventListener('scroll', hide, { capture: true })
          document.removeEventListener('keydown', onKey)
          tip.remove()
        }
      }),
      remove => Effect.sync(remove),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)
