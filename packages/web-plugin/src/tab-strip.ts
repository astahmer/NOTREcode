import { css } from '@notrecode/design/css'

/**
 * A view's own tab row (Usage's Overview/Quota/Requests, Memory's views): words on a hairline, the selected tab
 * underlined in the accent. `list` goes on the `role=tablist`, `tab` on each `role=tab` with `aria-selected`, `count` on
 * the number a tab may carry after its label (Unread 4).
 */
export const tabStrip = {
  list: css.class({
    display: 'flex',
    gap: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    overflowX: 'auto',
  }),
  tab: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '36px',
    paddingInline: 1.25,
    // The selected tab's underline sits on the row's hairline, not under it.
    $raw: { marginBottom: '-1px' },
    borderWidth: 0,
    borderBottomWidth: '2px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-selected="true"]': { borderBottomColor: 'accent', color: 'fg' },
    phone: { minHeight: '44px' },
  }),
  count: css.class({ color: 'fg-muted', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
}
