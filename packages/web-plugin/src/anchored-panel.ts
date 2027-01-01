import { css } from '@notrecode/design/css'

/**
 * The anchored panel a small add-flow hangs in from the control that opened it (owner round 37 #7, the composer's MCP
 * servers popover): nothing dims a desktop page, a phone gets a bottom sheet over a scrim, a header with the title and ✕,
 * a body that scrolls in the room the positioning leaves, and a footer with the one action. Add a machine… and Clone a
 * repository… draw it with the kit's Popover. Its own module, so only the lazy popovers load it.
 */
export const anchoredPanel = {
  layer: css.class({ position: 'fixed', inset: 0, pointerEvents: 'none', phone: { backgroundColor: 'backdrop', pointerEvents: 'auto' } }),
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

/**
 * The centred placement of the kit's Popover, for a short decision the whole page waits on (the header's Commit, as the
 * Codex app draws it, and Raycast's and Linear's confirm sheets): a scrim dims every size, the card sits in the middle of
 * what the keyboard leaves, with a large title and no rules between its parts. The Popover keeps its anchor for focus
 * return and Escape; the positioner's inline `left` and `top` are overridden, so it is placed by this class alone.
 */
export const centredPanel = {
  layer: css.class({ position: 'fixed', inset: 0, zIndex: 40, backgroundColor: 'backdrop' }),
  positioner: css.class({
    zIndex: 40,
    // The kit's positioner is absolute inside a zero-size dialog, so 50% of it would be 0: fixed measures the viewport.
    $raw: {
      position: 'fixed !important',
      left: '50% !important',
      top: 'calc((var(--app-height, 100dvh) - var(--keyboard-inset, 0px)) / 2) !important',
      transform: 'translate(-50%, -50%)',
    },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    width: 'min(420px, calc(100vw - 24px))',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    $raw: { maxHeight: 'calc(var(--app-height, 100dvh) - var(--keyboard-inset, 0px) - 24px)' },
  }),
  /** The top line: the subject's icon on the left, ✕ on the right. */
  header: css.class({ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5, paddingTop: 2, paddingInline: 2 }),
  /** The subject's icon in its own square, as Codex leads its dialogs. */
  badge: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
    color: 'fg',
  }),
  title: css.class({ margin: 0, paddingTop: 1.5, paddingInline: 2, fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug', color: 'fg' }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 2, minHeight: 0, overflowY: 'auto', padding: 2, fontSize: 'base' }),
  /** The one action, the card's full width. */
  footer: css.class({ display: 'flex', paddingInline: 2, paddingBottom: 2, '& > button': { flex: 1 } }),
}
