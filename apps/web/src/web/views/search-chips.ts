import { css } from '@notrecode/design/css'

/**
 * The one row of filter chips of Search: the categories under its tiles and the scopes of its typed results, between
 * the list and the field where the thumb is. Its hairline and the current chip's mark sit on the edge that touches the
 * list.
 */
export const searchChips = {
  row: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'stretch',
    gap: 2.5,
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '100%',
    paddingInline: 2,
    overflowX: 'auto',
    overflowY: 'hidden',
    overscrollBehaviorX: 'contain',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  chip: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '44px',
    minHeight: '44px',
    padding: 0,
    borderWidth: 0,
    borderTopWidth: '2px',
    borderTopStyle: 'solid',
    borderTopColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    touchAction: 'manipulation',
    '&:is([aria-current="true"], [aria-pressed="true"])': { color: 'fg', borderTopColor: 'fg' },
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
}
