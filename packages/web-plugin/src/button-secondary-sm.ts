import { css } from '@notrecode/design/css'

/**
 * The small secondary button (`buttonClasses.secondarySm`) in a module of its own: a page's first load draws one button, the
 * Retry of a view whose code did not load, and importing it from `button-classes.ts` brought every other variant along.
 *
 * The extractor folds constants of the same module only, so the shared parts are written out here;
 * `test/button-secondary-sm.test.ts` fails when they drift from the other variants.
 */
export const secondarySm = css.class({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  boxSizing: 'border-box',
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border-strong',
  backgroundColor: 'bg-raised',
  borderRadius: 'md',
  fontFamily: 'sans',
  fontWeight: 'medium',
  lineHeight: 'none',
  textAlign: 'center',
  textDecoration: 'none',
  whiteSpace: 'nowrap',
  verticalAlign: 'middle',
  cursor: 'pointer',
  _disabled: { opacity: 0.5, cursor: 'not-allowed' },
  transitionProperty: 'background-color, color, border-color, opacity',
  transitionDuration: 'fast',
  transitionTimingFunction: 'out',
  phone: { minHeight: '44px', minWidth: '44px' },
  touch: { minHeight: '44px', minWidth: '44px' },
  minHeight: '28px',
  paddingInline: 1.25,
  gap: 0.5,
  fontSize: 'sm',
  boxShadow: 'control',
  color: 'fg',
  _hover: { backgroundColor: 'bg-hover' },
})
