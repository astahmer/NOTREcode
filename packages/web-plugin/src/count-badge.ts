import { css } from '@notrecode/design/css'

/**
 * DSH's Inbox pill (owner round 9, r9-img12): how many things wait in a view, on its rail item, its tab, its launcher row
 * and the rail foot's launcher. Accent, white tabular digits, `99+` past 99; `data-tone="danger"` paints it red. A
 * placement joins this class with its own that sets only where the pill sits (position, offsets, margins), so the two
 * never set one property twice.
 */
const pill = css.class({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flex: '0 0 auto',
  boxSizing: 'border-box',
  minWidth: '16px',
  height: '16px',
  paddingInline: 0.5,
  borderRadius: 'full',
  backgroundColor: 'accent',
  color: 'accent-fg',
  fontSize: '3xs',
  fontWeight: 'semibold',
  lineHeight: 'none',
  fontVariantNumeric: 'tabular-nums',
  pointerEvents: 'none',
  '&[data-tone="danger"]': { backgroundColor: 'danger' },
  '&[data-tone="success"]': { backgroundColor: 'success' },
  // Several views counting at once (a rail folder): a neutral pill, their tones as the stacked dots before the total.
  '&[data-mixed]': { gap: 0.25, backgroundColor: 'fg', color: 'bg' },
})

/** One counting view's tone inside a mixed pill: overlapping dots (macOS's stacked tags), ringed in the pill's text colour. */
const dot = css.class({
  flex: 'none',
  width: '6px',
  height: '6px',
  marginInlineEnd: '-3px',
  borderRadius: 'full',
  backgroundColor: 'accent',
  outlineWidth: '1px',
  outlineStyle: 'solid',
  outlineColor: 'currentColor',
  '&:last-of-type': { marginInlineEnd: 0 },
  '&[data-wb-badge-dot="danger"]': { backgroundColor: 'danger' },
  '&[data-wb-badge-dot="success"]': { backgroundColor: 'success' },
})

/** The dots and the total a mixed pill holds; three dots at most, so the pill stays inside a 60 px rail item. */
const dotsShown = 3

/** A pill's text: the count, `99+` past 99. */
const text = (count: number): string => (count > 99 ? '99+' : String(count))

export class CountBadge {
  static readonly pill = pill
  static readonly text = text
  static readonly dot = dot
  static readonly dotsShown = dotsShown
}
