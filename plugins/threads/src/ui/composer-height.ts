import { Component, Mount } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Effect, Schema, Stream } from 'effect'

/**
 * How tall the composer's field is, as the person dragged its top edge (owner 2026-12-17: a long prompt hid the
 * conversation and nothing made the field shorter). The dragged height is the least the field keeps, and it still grows
 * with a longer draft up to its usual ceiling (owner 2026-12-24: one drag had stopped the growing for good). A drag that
 * cuts a long draft off is a ceiling for that draft only: kept, it would hold every later draft on a line or two. Kept
 * per browser, as the context column's width is, and applied to every composer of the page through CSS variables.
 * Double-click (or Home) goes back to the field that only follows its draft.
 */

/** The least height the field's `minHeight` and `maxHeight` read; unset, one line. */
const leastVariable = '--notre-composer-height'
/** The ceiling of a drag in progress, and of a draft it cut off; unset, the field's usual one. */
const ceilingVariable = '--notre-composer-ceiling'

const store = deviceStore('notrecode.composer.height', Schema.NullOr(Schema.Number), null)

/**
 * One line of the field is the least it keeps; half of the chat view (the conversation and the composer under the
 * thread's header) the most, so the conversation keeps as much room as the field (owner 2026-12-18).
 */
const clamp = (input: { readonly height: number; readonly view: number }): number =>
  Math.round(Math.min(Math.max(44, input.height), Math.max(44, input.view * 0.5)))

/** A step of the keyboard's arrows: about a line and a half. */
const keyStep = 24

const apply = (variable: string, height: number | null) => {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (height === null) root.style.removeProperty(variable)
  else root.style.setProperty(variable, `${String(height)}px`)
}

const cutsOff = (field: HTMLElement) => field.scrollHeight > field.clientHeight

/**
 * The handle on the composer card's top edge, where its focus ring is: it applies the kept height as it mounts, then follows a drag on the window until
 * the pointer is released, the arrow keys and Home.
 */
const ResizeComposer = Mount.makeStream('ResizeComposer', { args: {} }, (handle: HTMLElement) =>
  Stream.callback<never>(() =>
    Effect.gen(function* () {
      const field = () => handle.parentElement?.querySelector<HTMLElement>('[data-part="composer-editor"]') ?? null
      const view = () => handle.closest<HTMLElement>('[data-part="thread-stage"]')?.getBoundingClientRect().height ?? globalThis.innerHeight
      const kept = store.read()
      apply(leastVariable, kept === null ? null : clamp({ height: kept, view: view() }))
      // The draft fits again (sent, emptied, cut down): the next one grows as usual.
      const fits = new ResizeObserver(() => {
        const shown = field()
        if (shown === null || cutsOff(shown)) return
        fits.disconnect()
        apply(ceilingVariable, null)
      })
      const set = (height: number | null) => {
        const next = height === null ? null : clamp({ height, view: view() })
        fits.disconnect()
        apply(leastVariable, next)
        apply(ceilingVariable, next)
        handle.setAttribute('aria-valuenow', String(next ?? Math.round(field()?.getBoundingClientRect().height ?? 0)))
        return next
      }
      /** The height is chosen: a draft it cuts off keeps it as its ceiling, any other as the least height from now on. */
      const settle = (height: number | null) => {
        const shown = field()
        const cut = height !== null && shown !== null && cutsOff(shown)
        const least = cut ? null : height
        apply(leastVariable, least)
        if (cut) fits.observe(shown)
        else apply(ceilingVariable, null)
        store.write(least)
      }
      const onDown = (down: PointerEvent) => {
        const start = field()?.getBoundingClientRect().height
        if (start === undefined) return
        down.preventDefault()
        let last: number | null = null
        const onMove = (move: PointerEvent) => {
          last = set(start + (down.clientY - move.clientY))
        }
        const onUp = () => {
          globalThis.removeEventListener('pointermove', onMove)
          globalThis.removeEventListener('pointerup', onUp)
          if (last !== null) settle(last)
        }
        globalThis.addEventListener('pointermove', onMove)
        globalThis.addEventListener('pointerup', onUp)
      }
      const onReset = () => settle(set(null))
      const onKey = (key: KeyboardEvent) => {
        if (key.key === 'Home') {
          key.preventDefault()
          onReset()
          return
        }
        if (key.key !== 'ArrowUp' && key.key !== 'ArrowDown') return
        const now = field()?.getBoundingClientRect().height
        if (now === undefined) return
        key.preventDefault()
        settle(set(now + (key.key === 'ArrowUp' ? keyStep : -keyStep)))
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          handle.addEventListener('pointerdown', onDown)
          handle.addEventListener('dblclick', onReset)
          handle.addEventListener('keydown', onKey)
          handle.setAttribute('data-drag', 'ready')
        }),
        () =>
          Effect.sync(() => {
            fits.disconnect()
            apply(ceilingVariable, null)
            handle.removeEventListener('pointerdown', onDown)
            handle.removeEventListener('dblclick', onReset)
            handle.removeEventListener('keydown', onKey)
          }),
      )
      return yield* Effect.never
    }),
  ),
)

// The card's top border, a few px each side of it (VS Code's panel sash); the card is its positioned parent.
const handleClass = css.class({
  position: 'absolute',
  top: '-4px',
  left: 0,
  right: 0,
  zIndex: 1,
  height: '8px',
  cursor: 'ns-resize',
  touchAction: 'none',
  _focusVisible: { outline: 'none' },
  '&::after': {
    content: '""',
    position: 'absolute',
    left: '50%',
    top: '2px',
    width: '24px',
    height: '3px',
    transform: 'translateX(-50%)',
    borderRadius: 'full',
    backgroundColor: 'border',
  },
  '&:focus-visible::after': { width: '40px', backgroundColor: 'accent' },
  hoverable: { '&:hover::after': { width: '40px', backgroundColor: 'border-strong' } },
  phone: { display: 'none' },
})

/** The handle itself, drawn as the composer card's child: the field it resizes is a descendant of that card. */
const drawHandle = <M>(h: Html.H<M>) =>
  h.div
    .key('composer-resize')
    .class(handleClass)
    .attr('data-part', 'composer-resize')
    .attr('role', 'separator')
    .attr('aria-orientation', 'horizontal')
    .attr('aria-label', 'Composer height')
    .attr('data-tip', 'Drag to change the composer height; double-click to reset it')
    .attr('tabindex', '0')
    .onMount(ResizeComposer({}).pipe(Mount.map(() => Component.noop)))

export class ComposerHeight {
  static readonly clamp = clamp
  static readonly resize = ResizeComposer
  static readonly handle = drawHandle
}
