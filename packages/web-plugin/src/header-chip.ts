import { css } from '@notrecode/design/css'

/**
 * DSH's top-bar chip (owner round 5, r5-img6), as YumCSS class strings: the thread header's quiet 28 px control, an icon
 * and a few muted words, a hover fill, a chevron when it opens a list. The plugins that fill `thread.header.lead` and
 * `thread.header.actions` (plan progress, ports, diff stat, workspace) share it, so their chips read as one bar.
 *
 * An icon is the chip's `icon` box joined with the plugin's own class that sets only `maskImage`.
 */
const chipBase = {
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  gap: 0.75,
  boxSizing: 'border-box',
  height: '28px',
  paddingInline: 1,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderRadius: 'md',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  fontFamily: 'sans',
  fontSize: 'sm',
  fontWeight: 'normal',
  lineHeight: 'none',
  textDecoration: 'none',
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  touch: { height: '44px' },
  phone: { height: '44px', minWidth: '44px', justifyContent: 'center' },
} as const

const mask = {
  display: 'inline-flex',
  flex: 'none',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

const phoneWords = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
  '[data-tab-menu-chips] &': { position: 'static', width: 'auto', height: 'auto', overflow: 'visible', clipPath: 'none' },
} as const

export const headerChip = {
  /** A quiet chip: no border until hovered. */
  chip: css.class(chipBase, { borderColor: 'transparent' }),
  /**
   * A quiet chip whose words are a name that may be long: an icon, then the name (`name`), which shortens with `…` as the
   * bar gets narrow and then leaves the icon alone: its tip and its `aria-label` say the whole name.
   */
  named: css.class(chipBase, {
    borderColor: 'transparent',
    display: 'inline-grid',
    flex: '0 1 auto',
    gridAutoFlow: 'column',
    gridTemplateColumns: '14px minmax(0, max-content)',
    minWidth: 'min-content',
    phone: { height: '44px', minWidth: '44px', justifyContent: 'center', gridTemplateColumns: '14px' },
  }),
  /** A chip that names a thing (the diff, the workspace): DSH draws these outlined. */
  outlined: css.class(chipBase, { borderColor: 'border' }),
  /**
   * A split control's box (the thread header's Open button): one chip around both halves, its border, radius and height
   * drawn once here. It clips its halves, so a half's hover fill follows the chip's rounded corner.
   */
  split: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'stretch',
    boxSizing: 'border-box',
    height: '28px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    overflow: 'hidden',
    phone: { display: 'none' },
  }),
  /** The first half of a split control: the chip's box with no border or radius of its own, filling its height. */
  splitStart: css.class(chipBase, {
    height: '100%',
    borderWidth: 0,
    borderRadius: 0,
    // Inset, so the ring stays inside the box the group clips.
    _focusVisible: { outlineOffset: '-2px' },
    touch: { height: '100%' },
  }),
  /** The last half: the hairline between the halves is its left border, in the chip's own colour. */
  splitEnd: css.class(chipBase, {
    height: '100%',
    paddingInline: 0.5,
    borderWidth: 0,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    borderRadius: 0,
    _focusVisible: { outlineOffset: '-2px' },
    touch: { height: '100%' },
  }),
  /** The icon box, 14 px, painted with the text colour. */
  icon: css.class(mask, { width: '14px', height: '14px' }),
  /** DSH's chevron after a chip that opens a list. */
  chevron: css.class(mask, {
    width: '12px',
    height: '12px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`,
  }),
  /**
   * The words of a chip a phone keeps in its one-line bar (a pinned item): the icon is drawn alone there, as Docs' and
   * Linear's phone bars draw Share, so the title keeps its room. The chip's `aria-label` names it.
   * A chip that did not fit folds into the thread's ⋯ (`data-tab-menu-chips`), which has the room: its words come back
   * there, or Share and the reach chip read as two identical people icons.
   */
  label: css.class({ phone: phoneWords }),
  /**
   * The box of a `named` chip's name, around its `nameText`. A name with no room for about four characters and the `…` is
   * not drawn at all: a cut `5re3` would read as the id `5`. It wraps to a second line, which the box hides.
   */
  name: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    minWidth: 0,
    maxWidth: '160px',
    height: '1lh',
    lineHeight: 'snug',
    overflow: 'hidden',
    // The first line is never empty, or the name would stay on it however narrow it is.
    '&::before': { content: '""', width: 0, height: '1lh' },
    phone: phoneWords,
  }),
  nameText: css.class({
    flex: '1 1 6ch',
    minWidth: 0,
    maxWidth: 'max-content',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  }),
  /** The words that carry the chip's state, a step brighter than the rest. */
  strong: css.class({ color: 'fg' }),
  muted: css.class({ color: 'fg-muted' }),
  /** The list a chip opens: a menu's positioner and its card. */
  positioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '240px',
    maxWidth: 'min(360px, calc(100vw - 16px))',
    maxHeight: '60vh',
    overflowY: 'auto',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  /** The card's heading: what the list is, and its one-line summary under it. */
  head: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, paddingInline: 1.25, paddingBlock: 0.75, fontSize: 'sm' }),
  title: css.class({ fontWeight: 'medium', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  separator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  /** One row of the card: an entry a person picks, highlighted as the keyboard reaches it. */
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    color: 'fg',
    fontSize: 'sm',
    textDecoration: 'none',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
} as const
