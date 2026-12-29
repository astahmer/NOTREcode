import { css } from '@notrecode/design/css'

export const reviewCardClasses = {
  card: css.class({
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
  }),
  dashedCard: css.class({
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
  }),
  markedCard: css.class({
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'accent-subtle',
    $raw: { boxShadow: 'inset 3px 0 0 var(--notre-color-accent)' },
    overflow: 'hidden',
  }),
  markedDashedCard: css.class({
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'accent-subtle',
    $raw: { boxShadow: 'inset 3px 0 0 var(--notre-color-accent)' },
    overflow: 'hidden',
  }),
  markable: css.class({
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: 'slow',
    transitionTimingFunction: 'out',
    '@media (prefers-reduced-motion: reduce)': { transitionProperty: 'none' },
  }),
  marked: css.class({
    backgroundColor: 'accent-subtle',
    $raw: { boxShadow: 'inset 3px 0 0 var(--notre-color-accent)' },
  }),
}
