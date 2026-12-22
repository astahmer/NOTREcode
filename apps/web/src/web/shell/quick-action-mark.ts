import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'

/**
 * One mark per action, shared by the replace sheet and the Settings list (council round D1): a fixed 24 px slot holds
 * either the action's 16 px icon bare (no chip behind it, in either theme) or its letter on a 20 px outline tile, so
 * every label starts at the same x and no letter outweighs the icons beside it.
 */
const styles = {
  slot: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
  }),
  chip: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    width: '20px',
    height: '20px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-muted',
    fontSize: '3xs',
    fontWeight: 'semibold',
    lineHeight: 'none',
  }),
}

/** The action's mark: its icon mask when it names one, else its monogram in the shared outline tile, inside the 24 px slot. */
export const quickActionMark = <Msg>(h: Html.H<Msg>, icon: string | undefined, monogram: string) => {
  const mask = icon !== undefined && isMask(icon) ? iconMasks[icon] : undefined
  return h.span
    .class(styles.slot)
    .attr('aria-hidden', 'true')
    .children(mask === undefined ? h.span.class(styles.chip).children(monogram === '' ? '?' : monogram) : h.span.class(mask))
}
