import { css } from '@notrecode/design/css'

/** A list's search input beside its actions: it grows from 200 px, wraps under them on a narrow panel and is 44 px tall on a phone. */
export const searchField = css.class({
  boxSizing: 'border-box',
  flex: '1 1 200px',
  minWidth: 0,
  minHeight: '32px',
  paddingBlock: 0.5,
  paddingInline: 1,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'md',
  backgroundColor: 'bg-raised',
  color: 'fg',
  font: 'inherit',
  fontSize: 'md',
  _focusVisible: { borderColor: 'accent' },
  phone: { minHeight: '44px' },
})
