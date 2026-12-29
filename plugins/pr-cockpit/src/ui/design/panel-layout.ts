import { css } from '@notrecode/design/css'

const GROW_RIGHT_WITHIN_PANE_INSET_PX = 24
const GROW_RIGHT_WIDTH = 'calc(50cqi + 50% - 24px)'
const GROW_RIGHT_PHONE_WIDTH = 'calc(50cqi + 50% - 12px)'

export const growRightWidthWithinPane = (containerWidth: number, parentWidth: number): number =>
  Math.max(0, 0.5 * containerWidth + 0.5 * parentWidth - GROW_RIGHT_WITHIN_PANE_INSET_PX)

export const growRightWithinPane = css.class({
  '@container (inline-size >= 42rem)': {
    width: GROW_RIGHT_WIDTH,
    maxWidth: 'none',
  },
  phone: {
    '&[class]': {
      width: GROW_RIGHT_PHONE_WIDTH,
    },
  },
})
