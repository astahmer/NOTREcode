import { Effect } from 'effect'

/**
 * An opened view's first field: what a desktop focuses once the view has drawn. Loaded with the first open that asks for
 * it, so the shell's boot bundle carries none of it.
 */

const firstFieldSelector = '[data-autofocus], input[type="search"], [role="searchbox"]'
const firstFieldWaitMs = 3000

const firstFieldIn = (panel: string): HTMLElement | undefined =>
  [...document.querySelectorAll(`[data-wb-body="${panel}"] :is(${firstFieldSelector})`)].find(
    (field): field is HTMLElement =>
      field instanceof HTMLElement && !field.matches(':disabled') && field.closest('[hidden], [inert]') === null && field.getClientRects().length > 0,
  )

/**
 * An opened view's first field takes the keys once drawn (its search, or what it marks `data-autofocus`), while the
 * focus is still on its tab: an island draws a frame or more later, and a click elsewhere meanwhile wins.
 */
export const focusFirstField = (options: { readonly panel: string; readonly tab: HTMLElement }) =>
  Effect.callback<void>(resume => {
    const deadline = performance.now() + firstFieldWaitMs
    let frame = 0
    const look = () => {
      const active = document.activeElement
      if (active !== options.tab && active !== document.body && active !== null) return resume(Effect.void)
      const field = firstFieldIn(options.panel)
      if (field !== undefined) {
        field.focus({ preventScroll: true })
        return resume(Effect.void)
      }
      if (performance.now() > deadline) return resume(Effect.void)
      frame = requestAnimationFrame(look)
    }
    look()
    return Effect.sync(() => cancelAnimationFrame(frame))
  })
