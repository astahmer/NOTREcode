import type { RowKind } from '@notrecode/runtime-contracts/ui'
import { Duration, Effect, Queue, Stream } from 'effect'
import type { RowObject } from '../views/row-object.ts'

/**
 * Which object a focused or pressed list row stands for, from the row kinds plugins declare (`RowKind`): the row carries
 * its id in the kind's attribute, so no view writes code for its action panel. A chunk of its own, fetched as the page
 * subscribes: the entry pays for neither the lookup nor the long press, so it imports nothing of the shell's.
 */

/** What the page passes in: the kinds plugins declare now, and its own test for a text field (whose keys are its own). */
export interface RowLookup {
  readonly kinds: () => ReadonlyArray<RowKind>
  readonly editable: (target: EventTarget | null) => boolean
}

/** A row a long press landed on, and the control it pressed (the palette gives the focus back to it). */
export interface RowPressed {
  readonly row: RowObject
  readonly from: string
}

const labelOf = (row: Element, kind: RowKind): string => {
  const element = (kind.labelPart === undefined ? null : row.querySelector(`[data-part="${kind.labelPart}"]`)) ?? row
  const text = element instanceof HTMLElement ? element.innerText : (element.textContent ?? '')
  const first = text.split('\n').find(line => line.trim() !== '') ?? ''
  return first.trim().slice(0, 80)
}

const idOf = (element: Element, kind: RowKind): string | undefined => {
  const value = element.getAttribute(kind.attribute)
  if (value === null) return undefined
  const prefix = kind.prefix ?? ''
  if (!value.startsWith(prefix) || value.length === prefix.length) return undefined
  return value.slice(prefix.length)
}

/** The innermost row around `target` that one of the kinds names; never for a text field. */
export const rowAt = (lookup: RowLookup, target: EventTarget | null): RowObject | undefined => {
  if (!(target instanceof Element) || lookup.editable(target)) return undefined
  const kinds = lookup.kinds()
  for (let at: Element | null = target; at !== null; at = at.parentElement)
    for (const kind of kinds) {
      const id = idOf(at, kind)
      if (id !== undefined) return { kind: kind.kind, id, label: labelOf(at, kind) }
    }
  return undefined
}

/** How long a finger rests on a row before its actions open, and how far it may drift: iOS's context menu timing. */
const longPressMs = 500
const longPressSlop = 10

/**
 * How long the swallowing holds after the lift when the browser sends no click for that press: a click of a press that
 * ended reaches the page within a frame or two, and a person's next press ends the swallowing by itself.
 */
const swallowGraceMs = 300
/** A press whose lift never arrives (its window lost the pointer) ends the swallowing here rather than never. */
const swallowLimitMs = 10_000

/**
 * The press a long press turned into is not also a tap: the click (and Android's menu) that follow it are dropped,
 * however long the press lasted. The next trusted `pointerdown` ends the swallowing at once, so the buttons the hold put
 * on screen answer the person's next press, and a lift with no click after it ends it a moment later. A timer from the
 * hold itself was wrong both ways: it made the next tap dead, and it was gone when a finger stayed past it, so the lift
 * pressed whatever the hold had opened under it.
 */
const swallowRelease = () => {
  // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: the timers below can end after its page closed.
  const page = document
  let done = false
  let grace: ReturnType<typeof globalThis.setTimeout> | undefined
  let limit: ReturnType<typeof globalThis.setTimeout> | undefined
  const stop = () => {
    if (done) return
    done = true
    page.removeEventListener('click', swallow, { capture: true })
    page.removeEventListener('contextmenu', swallow, { capture: true })
    page.removeEventListener('pointerdown', ended, { capture: true })
    page.removeEventListener('pointerup', lifted, { capture: true })
    page.removeEventListener('pointercancel', lifted, { capture: true })
    globalThis.clearTimeout(grace)
    globalThis.clearTimeout(limit)
  }
  // The browser's own events only: the menu a row draws itself is asked for with a `contextmenu` of the page's own.
  const swallow = (event: Event) => {
    if (!event.isTrusted) return
    event.preventDefault()
    event.stopPropagation()
  }
  // The next press is the person's own: whatever it lands on answers it.
  const ended = (event: Event) => {
    if (event.isTrusted) stop()
  }
  const lifted = (event: Event) => {
    if (!event.isTrusted || grace !== undefined) return
    grace = globalThis.setTimeout(stop, swallowGraceMs)
  }
  page.addEventListener('click', swallow, { capture: true })
  page.addEventListener('contextmenu', swallow, { capture: true })
  page.addEventListener('pointerdown', ended, { capture: true })
  page.addEventListener('pointerup', lifted, { capture: true })
  page.addEventListener('pointercancel', lifted, { capture: true })
  limit = globalThis.setTimeout(stop, swallowLimitMs)
}

/** The pointer events a press reads, on one queue in arrival order; listening starts with the stream, before any press. */
const pointerTypes = ['pointerdown', 'pointerup', 'pointercancel', 'pointermove'] as const
const pointerEvents = Stream.callback<PointerEvent>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const offer = (event: PointerEvent) => Queue.offerUnsafe(queue, event)
      for (const type of pointerTypes) document.addEventListener(type, offer)
      return offer
    }),
    offer => Effect.sync(() => pointerTypes.forEach(type => document.removeEventListener(type, offer))),
  ),
)

/** What a held finger opens a menu on: a rail view or a rail folder (the docklayout's attributes). */
export type MenuTarget = { readonly _tag: 'RailTab'; readonly panel: string } | { readonly _tag: 'RailFolder'; readonly folder: string }

const menuTargetAt = (target: EventTarget | null): MenuTarget | undefined => {
  if (!(target instanceof Element)) return undefined
  const item = target.closest('[data-wb-rail-item]')
  if (item === null) return undefined
  const folder = item.getAttribute('data-wb-rail-folder')
  if (folder !== null) return { _tag: 'RailFolder', folder }
  const railPanel = item.getAttribute('data-wb-rail-item')
  return railPanel === null ? undefined : { _tag: 'RailTab', panel: railPanel }
}

/**
 * A finger resting on what `at` names, past the hold and within the slop: a lift, a cancel or a drag past the slop before
 * then is a tap or a scroll, left to the element. The release listeners exist before the press: a lift in the same
 * moment as the touch still ends it.
 */
const heldOn = <A>(at: (target: EventTarget | null) => A | undefined): Stream.Stream<{ readonly target: A; readonly from: string }> =>
  Stream.suspend(() => {
    let start: PointerEvent | undefined
    const ends = (event: PointerEvent) => {
      if (event.type === 'pointerdown') {
        start = event
        return true
      }
      if (start === undefined) return false
      if (event.type === 'pointermove' && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) <= longPressSlop) return false
      start = undefined
      return true
    }
    return pointerEvents.pipe(
      Stream.filter(ends),
      Stream.switchMap(event => {
        const target = event.type === 'pointerdown' && event.pointerType === 'touch' ? at(event.target) : undefined
        if (target === undefined) return Stream.empty
        const from = event.target instanceof HTMLElement ? event.target.id : ''
        return Stream.fromEffect(Effect.sleep(Duration.millis(longPressMs))).pipe(
          Stream.map(() => ({ target, from })),
          Stream.tap(() => Effect.sync(swallowRelease)),
        )
      }),
    )
  })

/**
 * The hold itself, for a surface whose rows name themselves: the palette's sheet opens the actions of the result under the
 * finger with it, so a phone reaches any result and not only the one the list starts on.
 */
export class RowHold {
  static readonly on = <A>(at: (target: EventTarget | null) => A | undefined): Stream.Stream<{ readonly target: A; readonly from: string }> => heldOn(at)
}

/** A row that draws a menu of its own for a right click (`data-press-menu`): a long press opens that menu instead. */
const ownMenuAt = (target: EventTarget | null): Element | undefined =>
  target instanceof Element ? (target.closest('[data-press-menu]') ?? undefined) : undefined

/**
 * A finger resting on such a row asks it for its menu as a right click does: the thread list's row menu holds Pin, Done
 * and Snooze, which the generic sheet of the row's operations does not (visual council round 7: no ⋯ on a phone's row).
 */
export const ownMenuLongPress: Stream.Stream<never> = heldOn(ownMenuAt).pipe(
  Stream.mapEffect(pressed => Effect.sync(() => pressed.target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))),
  Stream.drain,
)

/** A finger resting on a row a plugin's `RowKind` names opens its actions as a sheet (Mod+. has no key on a phone), as iOS opens a list row's menu. */
export const longPress = (lookup: RowLookup): Stream.Stream<RowPressed> =>
  heldOn(target => (ownMenuAt(target) === undefined ? rowAt(lookup, target) : undefined)).pipe(
    Stream.map(pressed => ({ row: pressed.target, from: pressed.from })),
  )

/**
 * A finger resting on a rail item opens the menu its right click opens (Rename, Pin, Close…), as
 * iOS's and Android's tab switchers do: iOS Safari never fires `contextmenu` on a long press.
 */
export const menuLongPress: Stream.Stream<MenuTarget> = heldOn(menuTargetAt).pipe(Stream.map(pressed => pressed.target))

/**
 * How far a finger carries a row before its swipe action runs on release, as a share of the row's width (t3code's long
 * swipe runs at 58%; a phone row runs at a third, since the action takes one step back), and the drift that picks the
 * gesture: a vertical one is the list's scroll, a horizontal one the swipe.
 */
const swipeShare = 0.33
const swipeLock = 10

/**
 * A finger dragging a row (`data-swipe-row`) toward the start uncovers its swipe action (`data-swipe-action`, the row's
 * own button, which names it) and runs it past a third of the row: one gesture to settle a thread, as t3code's and Orca's
 * phone lists do (owner, 2026-12-16). The row draws the drag from `--swipe-x` and the action's words from
 * `data-swipe-label`; a long press and a tap stay the row's own.
 */
export const rowSwipe: Stream.Stream<never> = Stream.callback<never>(() =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let row: HTMLElement | null = null
      let action: HTMLElement | null = null
      let startX = 0
      let startY = 0
      let axis: 'x' | 'y' | null = null
      let armed = false
      const clear = (element: HTMLElement) => {
        element.removeAttribute('data-swiping')
        element.removeAttribute('data-swipe-armed')
        element.removeAttribute('data-swipe-label')
        element.style.removeProperty('--swipe-x')
        element.style.removeProperty('--swipe-w')
      }
      const down = (event: PointerEvent) => {
        if (event.pointerType !== 'touch' || !(event.target instanceof Element)) return
        const at = event.target.closest<HTMLElement>('[data-swipe-row]')
        const button = at?.querySelector<HTMLElement>('[data-swipe-action]') ?? null
        if (at == null || button === null) return
        row = at
        action = button
        startX = event.clientX
        startY = event.clientY
        axis = null
        armed = false
      }
      const move = (event: PointerEvent) => {
        if (row === null || action === null) return
        const dx = event.clientX - startX
        const dy = event.clientY - startY
        if (axis === null) {
          if (Math.hypot(dx, dy) < swipeLock) return
          axis = Math.abs(dx) > Math.abs(dy) && dx < 0 ? 'x' : 'y'
          if (axis === 'y') return
          row.setAttribute('data-swiping', '')
          row.setAttribute('data-swipe-label', action.getAttribute('data-swipe-action') ?? '')
        }
        if (axis !== 'x') return
        const x = Math.min(0, dx)
        row.style.setProperty('--swipe-x', `${x}px`)
        row.style.setProperty('--swipe-w', `${-x}px`)
        const past = -x >= row.getBoundingClientRect().width * swipeShare
        if (past !== armed) {
          armed = past
          row.toggleAttribute('data-swipe-armed', past)
          // Android's tick as the action arms or disarms; iOS has no vibration API on the web.
          globalThis.navigator.vibrate?.(8)
        }
      }
      const up = (event: PointerEvent) => {
        if (row === null) return
        const swiped = axis === 'x'
        const run = swiped && armed && event.type === 'pointerup' ? action : null
        clear(row)
        row = null
        action = null
        // The lift that ended a swipe is not also a tap on the row: its click is dropped.
        if (swiped) swallowRelease()
        run?.click()
      }
      document.addEventListener('pointerdown', down, { passive: true })
      document.addEventListener('pointermove', move, { passive: true })
      document.addEventListener('pointerup', up, { passive: true })
      document.addEventListener('pointercancel', up, { passive: true })
      return { down, move, up }
    }),
    ({ down, move, up }) =>
      Effect.sync(() => {
        document.removeEventListener('pointerdown', down)
        document.removeEventListener('pointermove', move)
        document.removeEventListener('pointerup', up)
        document.removeEventListener('pointercancel', up)
      }),
  ).pipe(Effect.andThen(Effect.never)),
)

/** How far a bottom sheet travels down before a lift closes it, and the speed (px/ms) that closes it from less. */
const sheetCloseDistance = 80
const sheetCloseSpeed = 0.5

/** The nearest box between `target` and `root` that scrolls vertically and is not at its top: the drag is its scroll. */
const scrolledAbove = (target: Element, root: Element): boolean => {
  for (let at: Element | null = target; at !== null && at !== root.parentElement; at = at.parentElement)
    if (at.scrollHeight > at.clientHeight && at.scrollTop > 0) return true
  return false
}

/**
 * A phone's menu or picker docked to the screen's bottom (a top-layer popover) follows a finger dragged down from its top
 * or from a list already at its top, and a lift past 80 px, or a flick, closes it as Escape does: iOS's and Orca's sheets
 * (owner, 2026-12-16). Touch events, not pointer ones: only a touch move can keep the browser from scrolling the page.
 */
export const sheetDrag: Stream.Stream<never> = Stream.callback<never>(() =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let sheet: HTMLElement | null = null
      let startY = 0
      let lastY = 0
      let lastAt = 0
      let speed = 0
      let dragging = false
      const reset = () => {
        if (sheet !== null) {
          sheet.style.removeProperty('transform')
          sheet.style.removeProperty('transition')
        }
        sheet = null
        dragging = false
      }
      const start = (event: TouchEvent) => {
        const touch = event.touches[0]
        if (event.touches.length !== 1 || touch === undefined || !(event.target instanceof Element)) return
        const open = event.target.closest<HTMLElement>(':popover-open:not([role="tooltip"])')
        if (open === null || scrolledAbove(event.target, open)) return
        // The popover is the kit's positioner, sized to nothing: the sheet is its outermost box docked to the bottom.
        let docked: HTMLElement | null = null
        let keepsOwnGesture = false
        for (
          let at: HTMLElement | null = event.target instanceof HTMLElement ? event.target : event.target.parentElement;
          at !== null && at !== open;
          at = at.parentElement
        ) {
          const box = at.getBoundingClientRect()
          if (box.height > 0 && box.bottom >= globalThis.innerHeight - 2) docked = at
          // A control with its own gesture (a drag grip's touch-action: none) is not the sheet's.
          if (getComputedStyle(at).touchAction === 'none') keepsOwnGesture = true
        }
        if (docked === null || keepsOwnGesture) return
        sheet = docked
        startY = lastY = touch.clientY
        lastAt = event.timeStamp
        speed = 0
      }
      const move = (event: TouchEvent) => {
        const touch = event.touches[0]
        if (sheet === null || touch === undefined) return
        const dy = touch.clientY - startY
        if (!dragging) {
          // An upward first move is the sheet's own scroll: the drag lets it be.
          if (dy < 0) return reset()
          if (dy < swipeLock) return
          dragging = true
        }
        event.preventDefault()
        const elapsed = event.timeStamp - lastAt
        if (elapsed > 0) speed = (touch.clientY - lastY) / elapsed
        lastY = touch.clientY
        lastAt = event.timeStamp
        sheet.style.transition = 'none'
        sheet.style.transform = `translateY(${Math.max(0, dy)}px)`
      }
      /** Short of closing, the sheet springs back instead of jumping. */
      const springBack = (element: HTMLElement) => {
        element.style.transition = 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)'
        element.style.removeProperty('transform')
        globalThis.setTimeout(() => element.style.removeProperty('transition'), 200)
      }
      const end = () => {
        // A snapshot: `sheet` is cleared before the close is dispatched, so a sheet the close re-renders starts clean.
        // oxlint-disable-next-line antislop/no-passthrough-variable
        const dragged = sheet
        if (dragged === null) return
        const closes = dragging && (lastY - startY > sheetCloseDistance || speed > sheetCloseSpeed)
        if (dragging && !closes) springBack(dragged)
        else reset()
        sheet = null
        dragging = false
        if (closes) dragged.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      }
      document.addEventListener('touchstart', start, { passive: true })
      document.addEventListener('touchmove', move, { passive: false })
      document.addEventListener('touchend', end, { passive: true })
      document.addEventListener('touchcancel', end, { passive: true })
      return { start, move, end }
    }),
    ({ start, move, end }) =>
      Effect.sync(() => {
        document.removeEventListener('touchstart', start)
        document.removeEventListener('touchmove', move)
        document.removeEventListener('touchend', end)
        document.removeEventListener('touchcancel', end)
      }),
  ).pipe(Effect.andThen(Effect.never)),
)

/** The fling toward older messages that puts the keyboard away: Paseo's 1.5 px/ms, read over at least 30 ms. */
const flickSpeed = 1.5
const flickWindow = 30

/**
 * A quick flick down the conversation while the composer holds the keyboard puts the keyboard away, as Paseo's and
 * iMessage's do: the person is reading back, not typing (owner, 2026-12-16). A slow drag only scrolls.
 */
export const keyboardFlick: Stream.Stream<never> = Stream.callback<never>(() =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let startY = 0
      let startAt = 0
      let tracking = false
      const start = (event: TouchEvent) => {
        const field = document.activeElement
        const touch = event.touches[0]
        tracking =
          touch !== undefined &&
          event.target instanceof Element &&
          field instanceof HTMLElement &&
          field.matches('textarea, [contenteditable]:not([contenteditable="false"])') &&
          !field.contains(event.target) &&
          event.target.closest('[id$="thread-scroll"]') !== null
        if (!tracking || touch === undefined) return
        startY = touch.clientY
        startAt = event.timeStamp
      }
      const end = (event: TouchEvent) => {
        const touch = event.changedTouches[0]
        if (!tracking || touch === undefined) return
        tracking = false
        const elapsed = Math.max(flickWindow, event.timeStamp - startAt)
        if ((touch.clientY - startY) / elapsed < flickSpeed) return
        const field = document.activeElement
        if (field instanceof HTMLElement) field.blur()
      }
      document.addEventListener('touchstart', start, { passive: true })
      document.addEventListener('touchend', end, { passive: true })
      return { start, end }
    }),
    ({ start, end }) =>
      Effect.sync(() => {
        document.removeEventListener('touchstart', start)
        document.removeEventListener('touchend', end)
      }),
  ).pipe(Effect.andThen(Effect.never)),
)

/**
 * A press on a control in the thread view (the composer's context ring, model chip and ⋯, a timeline row's toggle, a
 * message's link, file or picture, the button beside a panel's one-line field) leaves the caret in its field on a
 * phone, as iOS leaves it: the bottom bar steps aside for the keyboard while the field has the caret, so a blur on the
 * press would bring the bar back, lift the composer and the timeline, and land the release on whatever moved under the
 * finger. The Search screen's results sit above its field in the same way, so a press on one leaves the caret in that
 * field too.
 */
export const composerHold: Stream.Stream<never> = Stream.callback<never>(() =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const hold = (event: MouseEvent) => {
        const field = document.activeElement
        if (!(event.target instanceof Element) || !(field instanceof HTMLElement) || document.getElementById('phone-nav') === null) return
        const surface = field.closest('#thread-view, #search-screen')
        // The fields the bar steps aside for (`phone-nav.ts`).
        if (surface === null || !field.matches('textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"])'))
          return
        const control = event.target.closest('button, a, summary')
        if (control !== null && surface.contains(control)) event.preventDefault()
      }
      document.addEventListener('mousedown', hold, { capture: true })
      return hold
    }),
    hold => Effect.sync(() => document.removeEventListener('mousedown', hold, { capture: true })),
  ).pipe(Effect.andThen(Effect.never)),
)
