import { css } from '@notrecode/design/css'
import { cardTones } from './card-tones.ts'

/**
 * The presentational primitives (DESIGN.md, "Components") as class strings a view puts on its own elements; behavior
 * (dialogs, tabs, buttons, menus) comes from `@effect/ui-kit`.
 */

const kbdStyle = css.class({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: '20px',
  height: '20px',
  paddingInline: 0.5,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border-strong',
  borderBottomWidth: '2px',
  borderRadius: 'xs',
  backgroundColor: 'bg-muted',
  color: 'fg-muted',
  fontFamily: 'mono',
  fontSize: 'xs',
  lineHeight: 'none',
  boxSizing: 'border-box',
})

const kbdRow = css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25 })

const badgeBase = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  height: '20px',
  paddingInline: 0.75,
  borderRadius: 'sm',
  fontSize: 'xs',
  fontWeight: 'medium',
  lineHeight: 'none',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
} as const

const badgeTones = {
  neutral: css.class(badgeBase, { backgroundColor: 'bg-muted', color: 'fg-muted' }),
  accent: css.class(badgeBase, { backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  success: css.class(badgeBase, { backgroundColor: 'success-subtle', color: 'success-ink' }),
  warning: css.class(badgeBase, { backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  danger: css.class(badgeBase, { backgroundColor: 'danger-subtle', color: 'danger-ink' }),
}

const card = css.class({
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  gap: 1.5,
  padding: 2,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'lg',
  backgroundColor: 'bg-raised',
  boxShadow: 'raised',
  phone: { padding: 1.5 },
})

/** A card that asks for something carries its status as a 2 px inner stripe at the start. */

const cardTitle = css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', lineHeight: 'snug', color: 'fg' })
const cardMeta = css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted' })
const cardActions = css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 1 })

const controlBase = {
  boxSizing: 'border-box',
  width: '100%',
  minHeight: '32px',
  paddingBlock: 0.75,
  paddingInline: 1.25,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border-strong',
  borderRadius: 'md',
  backgroundColor: 'bg-raised',
  color: 'fg',
  font: 'inherit',
  fontSize: 'md',
  lineHeight: 'tight',
  transitionProperty: 'border-color, background-color',
  transitionDuration: 'fast',
  transitionTimingFunction: 'hover',
  _placeholder: { color: 'fg-subtle' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '0', borderColor: 'accent' },
  _disabled: { opacity: 0.5, cursor: 'not-allowed' },
  '&[aria-invalid="true"]': { borderColor: 'danger' },
  phone: { minHeight: '44px' },
} as const

const input = css.class(controlBase)
const textarea = css.class(controlBase, { minHeight: '72px', resize: 'vertical', fontFamily: 'mono', fontSize: 'sm' })

const fieldStyle = css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 })
const labelStyle = css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg' })
const fieldError = css.class({ margin: 0, fontSize: 'sm', color: 'danger-ink' })

const listRow = css.class({
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  minHeight: '32px',
  paddingInline: 1,
  borderRadius: 'md',
  color: 'fg-muted',
  fontSize: 'md',
  textDecoration: 'none',
  cursor: 'pointer',
  transitionProperty: 'background-color, color',
  transitionDuration: 'fast',
  transitionTimingFunction: 'hover',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  '&[aria-current="true"], &[aria-selected="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  _focusVisible: { outlineOffset: '-2px' },
  phone: { minHeight: '44px' },
})

const stateBox = css.class({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  gap: 1,
  paddingBlock: 3,
  paddingInline: 2,
  borderWidth: '1px',
  borderStyle: 'dashed',
  borderColor: 'border-strong',
  borderRadius: 'lg',
})
const stateTitle = css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', color: 'fg' })
const stateText = css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted', maxWidth: '60ch' })

const errorBox = css.class({
  display: 'flex',
  flexDirection: 'column',
  gap: 0.5,
  paddingBlock: 1.25,
  paddingInline: 1.5,
  borderRadius: 'md',
  backgroundColor: 'danger-subtle',
  color: 'danger-ink',
  fontSize: 'sm',
})
const errorRecovery = css.class({ margin: 0, color: 'fg' })

const skeletonBar = css.class({
  height: '12px',
  borderRadius: 'xs',
  backgroundColor: 'bg-muted',
  animation: 'pulse 1.6s ease-in-out infinite',
})
const skeletonWidths = [css.class({ width: '72%' }), css.class({ width: '54%' }), css.class({ width: '63%' })]
const skeletonStack = css.class({ display: 'flex', flexDirection: 'column', gap: 1, paddingBlock: 1 })

const sectionTitle = css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg-muted' })
const viewTitle = css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'snug', color: 'fg' })
const meta = css.class({ color: 'fg-subtle', fontSize: 'xs', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' })

/** The primitives as one namespace: `Ui.card`, `Ui.cardTones.warning`. */
export const Ui = {
  kbdRow,
  kbdKey: kbdStyle,
  fieldBox: fieldStyle,
  fieldLabel: labelStyle,
  fieldError,
  stateBox,
  stateTitle,
  stateText,
  errorBox,
  errorRecovery,
  skeletonStack,
  skeletonBar,
  skeletonWidths,
  badgeTones,
  card,
  cardTones,
  cardTitle,
  cardMeta,
  cardActions,
  input,
  textarea,
  listRow,
  sectionTitle,
  viewTitle,
  meta,
}
