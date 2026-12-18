import { css } from '@notrecode/design/css'

/**
 * The indicator an `@effect/ui-kit` `Checkbox` or `RadioGroup` row draws, in the design preset's native checkbox look
 * (16 px, the field's edge, the switch's "on" fill), so a kit control and a plain `<input type="checkbox">` read as one
 * control. Put it on the kit's `indicator` part, which carries `data-checked`; a radio's indicator needs `keepMounted`.
 */
export const choiceMark = {
  box: css.class({
    flex: 'none',
    display: 'inline-grid',
    placeContent: 'center',
    boxSizing: 'border-box',
    width: '16px',
    height: '16px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    transitionProperty: 'background-color, border-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    '&::before': {
      content: '""',
      width: '12px',
      height: '12px',
      backgroundColor: 'control-on-fg',
      maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")`,
      maskSize: 'contain',
      maskRepeat: 'no-repeat',
      maskPosition: 'center',
      opacity: 0,
    },
    '&[data-checked]': { backgroundColor: 'control-on', borderColor: 'control-on' },
    '&[data-checked]::before': { opacity: 1 },
    '&[data-disabled]': { opacity: 0.5 },
  }),
  radio: css.class({
    flex: 'none',
    display: 'inline-grid',
    placeContent: 'center',
    boxSizing: 'border-box',
    width: '16px',
    height: '16px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'full',
    backgroundColor: 'bg-raised',
    transitionProperty: 'background-color, border-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    '&::before': { content: '""', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'control-on-fg', opacity: 0 },
    '&[data-checked]': { backgroundColor: 'control-on', borderColor: 'control-on' },
    '&[data-checked]::before': { opacity: 1 },
    '&[data-disabled]': { opacity: 0.5 },
  }),
}
