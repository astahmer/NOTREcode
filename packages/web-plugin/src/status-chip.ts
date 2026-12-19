import { css } from '@notrecode/design/css'

/**
 * DSH's quiet status-bar segment, as YumCSS class strings: 20 px, `xs` muted words (`data-tone` tints them), a hover fill on a button or link only; the status row
 * gives a finger its 44 px target. Every chip a plugin puts in the status bar (Update · N, Upstream · N, the fleet's host
 * count, clients, portals, keep awake, a declared status item) draws this one box, so the bar reads as one line.
 *
 * An icon is the chip's `icon` box joined with the plugin's own class that sets only `maskImage`.
 */
const mask = {
  display: 'inline-flex',
  flex: 'none',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

export const statusChip = {
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    boxSizing: 'border-box',
    height: '20px',
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    lineHeight: 'snug',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    '&[data-tone="accent"]': { color: 'accent-ink' },
    '&[data-tone="warning"]': { color: 'warning-ink' },
    '&[data-tone="danger"]': { color: 'danger-ink' },
    '&:is(button, a)': { cursor: 'pointer', _hover: { color: 'fg', backgroundColor: 'bg-hover' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  /** The 12 px icon box, painted with the text colour. */
  icon: css.class(mask, { width: '12px', height: '12px' }),
  /** The top-layer `dialog` and positioner of the list a chip opens: they draw nothing, the list is the surface. */
  floating: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible' }),
} as const
