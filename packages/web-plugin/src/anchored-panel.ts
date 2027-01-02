import { css } from '@notrecode/design/css'

/**
 * The anchored panel a small add-flow hangs in from the control that opened it (owner round 37 #7, the composer's MCP
 * servers popover): nothing dims a desktop page, a phone gets a bottom sheet over a scrim, a header with the title and ✕,
 * a body that scrolls in the room the positioning leaves, and a footer with the one action. Add a machine… and Clone a
 * repository… draw it with the kit's Popover. Its own module, so only the lazy popovers load it.
 */
export const anchoredPanel = {
  layer: css.class({ position: 'fixed', inset: 0, pointerEvents: 'none', phone: { backgroundColor: 'backdrop', pointerEvents: 'auto' } }),
  /** Top-layer scrim behind a phone bottom sheet (`Combobox` / `Menu` backdrop): absorbs outside taps so nothing underneath activates. */
  backdrop: css.class({
    display: 'none',
    phone: {
      '&[data-open]': {
        display: 'block',
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        margin: 0,
        padding: 0,
        border: 0,
        backgroundColor: 'backdrop',
      },
    },
  }),
  /** Phone bottom sheet with a search input: sits on the iOS keyboard (`--keyboard-inset`), and pins to the visible viewport top while `data-keyboard` is up (`theme-boot.js`). */
  searchSheet: css.class({
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      width: 'auto',
      $raw: { bottom: 'var(--keyboard-inset, 0px)', maxHeight: 'min(80dvh, calc(var(--app-height, 100dvh) - 24px))' },
      ':root[data-keyboard] &': {
        bottom: 'auto',
        borderRadius: 0,
        $raw: { top: 'var(--app-top, 0px)', maxHeight: 'var(--app-height, 80dvh)' },
      },
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      paddingBottom: 1.5,
    },
  }),
  /**
   * The popup floats in the top layer; until the kit has placed it (`--anchor-width` written) it sits at the viewport's
   * corner, so it stays see-through and lets presses pass until then (as `select-field.ts` and `tab-menu-view.ts` do).
   * On a phone the popup is a fixed bottom sheet that never depends on the positioner's coordinates.
   */
  positioner: css.class({
    '&:not([style*="--anchor-width"])': {
      opacity: 0,
      pointerEvents: 'none',
      phone: { opacity: 1, pointerEvents: 'auto' },
    },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    width: 'min(420px, calc(100vw - 24px))',
    maxHeight: 'min(70vh, 36rem, var(--available-height, 36rem))',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    // iPhone Safari keeps the layout viewport under its keyboard: the sheet sits on the keyboard (`theme-boot.js`).
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      width: 'auto',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      $raw: {
        bottom: 'var(--keyboard-inset, 0px)',
        maxHeight: 'min(85dvh, calc(var(--app-height, 100dvh) - 24px))',
        paddingBottom: 'env(safe-area-inset-bottom)',
      },
    },
  }),
  /** The bar on top of a phone's sheet, for a panel tall enough to be pushed away; a wide page draws none. */
  handle: css.class({
    display: 'none',
    phone: {
      display: 'block',
      flex: 'none',
      alignSelf: 'center',
      width: '36px',
      height: '4px',
      marginTop: 1,
      borderRadius: 'full',
      backgroundColor: 'border-strong',
    },
  }),
  header: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1.5,
    paddingBlock: 1,
    paddingLeft: 2,
    paddingRight: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  title: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'semibold', color: 'fg' }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 2, minHeight: 0, overflowY: 'auto', padding: 2 }),
  footer: css.class({
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 1,
    padding: 1.25,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    phone: { '& > button': { width: '100%' } },
  }),
}
