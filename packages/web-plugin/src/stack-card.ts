import { css } from '@notrecode/design/css'

/**
 * DSH's stack above the composer (owner rounds 5 and 6, r6-img4/5), as YumCSS class strings: the thin bordered card each
 * row of the stack is, and the parts of a live row — the fold, the word that says what it is, a mono line cut to one
 * line, its duration, an open link — with what it unfolds into (an output tail, a foot of actions). The Working
 * row of the turn (`apps/web`), the goal and the queue draw the card; the processes and delegation plugins draw their
 * rows of the stack with the same parts, so the stack reads as one.
 *
 * Every folded row draws the subagents block's quiet frame (owner 2026-12-19): one border, the medium radius, no fill,
 * no inset, and the `>` fold on the left. In the thread's open Status box the box is the one frame and the bands are one
 * list (owner 2026-12-24): a row keeps only a hairline over it (the first one's falls under the box's edge), and every
 * title starts on the same x after two narrow columns, the fold's and the mark's (owner 2026-12-25: the `>` is on the
 * left there too, and the whole line presses it, `row-fold.ts`). A row's button sits at the right end.
 */
export const stackCard = css.class({
  boxSizing: 'border-box',
  minWidth: 0,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'md',
  // Above the composer (`thread-status`), when `web.stackUnwrap` is `upward`, a foldable parent stays at the foot of
  // its card and unwraps upward so the pointer remains on the parent row and a quick second click folds it back in place.
  ':root[data-stack-unwrap="upward"] [data-part="thread-status"] &': {
    '&:has(> [data-row-fold])': {
      display: 'flex',
      flexDirection: 'column',
    },
    '&:has(> [data-row-fold]) > [data-row-fold]': {
      order: 1,
    },
  },
  '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
    borderInlineWidth: 0,
    borderBottomWidth: 0,
    borderRadius: 0,
  },
})

/**
 * The columns of the fold and of the mark at the left of the Status box's rows, and the height of a row: its inset plus the words' 28 px
 * line fill it, so a text that unfolds further lines keeps its first one where it was. A phone's 44 px line fills it alone.
 */
const listed = { position: 'relative', minHeight: '36px', paddingBlock: 0.5, paddingInlineStart: '40px', touch: { paddingBlock: 0 } } as const
const listedPhone = { minHeight: 'tap', paddingBlock: 0 } as const
/** The fold's 44 px target on a phone or a touch screen: over the mark's column too, its glyph where a pointer has it. */
const listedFoldTouch = {
  insetInlineStart: 0,
  top: 0,
  width: 'tap',
  height: 'tap',
  justifyContent: 'flex-start',
  paddingInlineStart: '8px',
} as const
/** A line with a fold is pressed anywhere (`row-fold.ts`), and says so. */
const pressed = {
  '&:has(> button[aria-expanded])': { cursor: 'pointer' },
  // The fold leads its line. `:has(…) > span` here made each node put in a thread restyle the whole page.
  '& > button[aria-expanded] ~ span': { cursor: 'pointer' },
  hoverable: { '&:has(> button[aria-expanded]):hover': { backgroundColor: 'bg-hover' } },
} as const

/** The same hairline for a row of the Status box that draws no card of its own (the plan's step). */
export const stackDivided = css.class({
  '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  },
})

/** The page's 16 px mask glyph: these few load with the stack's lazy rows, not with the page. */
const maskBase = {
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

/** The stack's own glyphs (DSH's queue, goal, Working, process and subagent rows). */
export const stackIcons = {
  chevron: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 6l6 6-6 6'/%3E%3C/svg%3E")`,
  }),
  chevronUp: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M18 15l-6-6-6 6'/%3E%3C/svg%3E")`,
  }),
  trash: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 6h18'/%3E%3Cpath d='M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6'/%3E%3Cpath d='M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'/%3E%3Cpath d='M10 11v6'/%3E%3Cpath d='M14 11v6'/%3E%3C/svg%3E")`,
  }),
  goal: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Ccircle cx='12' cy='12' r='5'/%3E%3Ccircle cx='12' cy='12' r='1'/%3E%3C/svg%3E")`,
  }),
  forward: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 17l5-5-5-5'/%3E%3Cpath d='M4 18v-2a4 4 0 0 1 4-4h12'/%3E%3C/svg%3E")`,
  }),
  external: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10'/%3E%3Cpath d='M7 17L17 7'/%3E%3C/svg%3E")`,
  }),
  pencil: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z'/%3E%3C/svg%3E")`,
  }),
  check: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5L20 7'/%3E%3C/svg%3E")`,
  }),
  pause: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 6v12'/%3E%3Cpath d='M15 6v12'/%3E%3C/svg%3E")`,
  }),
  play: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8 5l11 7-11 7z'/%3E%3C/svg%3E")`,
  }),
  paperPlane: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14.54 21.69a.5.5 0 0 0 .94-.03l6.5-19a.5.5 0 0 0-.64-.63l-19 6.5a.5.5 0 0 0-.02.93l7.93 3.18a2 2 0 0 1 1.11 1.11z'/%3E%3Cpath d='M21.85 2.15L10.91 13.09'/%3E%3C/svg%3E")`,
  }),
}

/**
 * What a cut text unfolds into: the whole of it, in the column it already holds, its first line where it was and the
 * further lines under it, up to 8, then it scrolls inside itself. A text that fits stays one line, so it costs the row
 * nothing.
 */
const unfolded = {
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  overflowY: 'auto',
  maxHeight: 'calc(8 * 1lh)',
} as const

/**
 * A row's text cut to one line that still reads in full without editing (owner round 10): a pointer resting on it gets
 * the page's tip with the whole text, but only while the line is cut (`data-tip-when="cut"`); a keyboard's focus or a
 * finger's tap unfolds the row in place, until focus leaves. A pointer's press focuses the text too, and moves nothing:
 * the unfold answers `:focus-visible` and, where a finger is the only pointer (`hover: none`), a focus. Join it with the
 * face the row draws the text in (`stackRow.detail`, `stackRow.title`, the goal's objective) and spread
 * `stackReadable(text)` on the same element.
 */
export const stackText = css.class({
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  borderRadius: 'sm',
  cursor: 'default',
  _focusVisible: { ...unfolded, outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  touch: { _focus: unfolded },
})

/** How much of a cut text its tip holds: a heredoc filled the window (owner 2026-12-11); focus reads it whole. */
const tipLimit = { lines: 3, chars: 240 }

/** The first lines of `text`, cut to `tipLimit`, with `…` when anything was left out. */
const tipOf = (text: string) => {
  const lines = text.split('\n')
  const head = lines.slice(0, tipLimit.lines).join('\n')
  const cut = head.length > tipLimit.chars ? head.slice(0, tipLimit.chars).trimEnd() : head
  return cut.length < text.length ? `${cut}…` : text
}

/** The attributes that make a `stackText` element readable in full: focusable (a keyboard's focus or a tap unfolds it), its first lines as its tip. */
export const stackReadable = (text: string) => ({ tabindex: '0', 'data-tip': tipOf(text), 'data-tip-when': 'cut' })

/** A quiet text control of a live row: Open in …, Stop, Open beside. */
const quietControl = {
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  gap: 0.5,
  minHeight: 'control-sm',
  paddingInline: 0.75,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  font: 'inherit',
  fontSize: 'xs',
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  touch: { minHeight: 'tap', minWidth: 'tap', justifyContent: 'center' },
  phone: { minHeight: 'tap', minWidth: 'tap', justifyContent: 'center' },
} as const

/** The parts of one live row of the stack (DSH's Working, process and subagent rows). */
export const stackRow = {
  /** A row's card that unfolds: its line, then what it opens into. */
  card: css.class({ display: 'flex', flexDirection: 'column' }),
  /**
   * The one line a row is folded: on a phone too, so the stack never pushes the composer off the screen. Its words share
   * one baseline (owner round 38 item 10: centred boxes of three sizes and two faces sat at four heights). Each word's
   * line box is as tall as the row's controls, so the words aligned on their baselines fill the line the controls centre
   * in; a wrapping line is a flex line of its own size, so `alignContent` centres it in the row's height. The line fills
   * the row (its inset plus the controls' 28 px is the row's 32 px), so what holds it sits where a centred one sat and a
   * text that unfolds further lines grows the row under its own first line alone (owner 2026-12-22).
   */
  line: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    alignContent: 'center',
    boxSizing: 'border-box',
    gap: 1,
    minWidth: 0,
    minHeight: 'control-md',
    paddingBlock: 0.25,
    paddingInline: 0.5,
    paddingRight: 1,
    fontSize: 'sm',
    // 28 px at the row's 13 px: the height of its controls (44 px on a phone or a touch screen).
    lineHeight: 2.154,
    color: 'fg',
    whiteSpace: 'nowrap',
    touch: { lineHeight: 3.385, paddingBlock: 0 },
    phone: { minHeight: 'tap', gap: 0.75, lineHeight: 3.385, paddingBlock: 0 },
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': listed,
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': listedPhone,
    ...pressed,
  }),
  /** The fold: a small quiet `>` that turns down when the row is open, held at the line's top so a text unfolding beside it leaves it there. */
  toggle: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'flex-start',
    width: '28px',
    height: 'control-sm',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '& > span': { width: '14px', height: '14px', transitionProperty: 'transform', transitionDuration: 'fast' },
    '&[aria-expanded="true"] > span': { transform: 'rotate(90deg)' },
    touch: { width: 'tap', height: 'tap' },
    phone: { width: 'tap', height: 'tap' },
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
      position: 'absolute',
      insetInlineStart: '4px',
      top: '4px',
      width: '22px',
      height: 'control-sm',
      touch: listedFoldTouch,
    },
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': listedFoldTouch,
  }),
  /** The word that says what the row is: Working. */
  word: css.class({ flex: 'none', fontWeight: 'semibold' }),
  /** What it does, in the code face (join `truncate` to cut it to one line): a command line, a tool call. */
  detail: css.class({ minWidth: 0, flex: 1, fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted' }),
  /** What it is, in the text face (join `truncate`): a subagent's task. */
  title: css.class({ minWidth: 0, flex: 1, fontWeight: 'medium' }),
  duration: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  /** A link-like control on the row's line, its words hidden on a phone where the arrow stays. */
  open: css.class(quietControl, { border: 0, alignSelf: 'baseline', touch: { alignSelf: 'center' }, phone: { alignSelf: 'center' } }),
  /** A phone keeps the arrow: the words stay for screen readers. */
  openWords: css.class({ phone: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' } }),
  /** What an open row shows under its line. */
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingTop: 1,
    paddingBottom: 1,
    paddingInline: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    fontSize: 'xs',
    color: 'fg-muted',
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { paddingInlineStart: '40px' },
    ':root[data-stack-unwrap="upward"] [data-part="thread-status"] :has(> [data-row-fold]) > &': {
      borderTopWidth: 0,
      borderBottomWidth: '1px',
      borderBottomStyle: 'solid',
      borderBottomColor: 'border',
    },
  }),
  /** An output tail: a few lines in the code face, the newest last. */
  tail: css.class({
    margin: 0,
    maxHeight: '160px',
    overflow: 'auto',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    color: 'fg',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  /** One line of prose in an open row: a latest message, a count. */
  note: css.class({ margin: 0, minWidth: 0, color: 'fg', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  /** The row's foot: what it says on the left, its actions on the right. */
  foot: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  footStart: css.class({ flex: 1, minWidth: 0 }),
  /** An action of the foot: a quiet button, outlined. */
  action: css.class(quietControl, { borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', color: 'fg' }),
  /** The model a row runs on: its maker's mark and its id, quiet. */
  badge: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignSelf: 'center',
    alignItems: 'center',
    gap: 0.5,
    maxWidth: '40%',
    color: 'fg-muted',
    fontSize: 'xs',
    phone: { display: 'none' },
  }),
}

/**
 * One folded banner above the composer, modelled on the Automations banner (owner 2026-12-21): a quiet card whose
 * folded line is the fold, a bold label, a count or summary and the right-side meta, and whose expanded body is rows of
 * the same height with an icon, an ellipsis title, right-aligned meta and actions. Working, Goal, Automations, Workstream
 * and Since you left share these parts, so their border, padding, row height and gap stay one style.
 */
export const stackBanner = {
  /** The banner's card: the stack card around a column of line and rows. */
  card: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  /** The button that folds and unfolds: its chevron turns down while open. */
  fold: css.class({
    display: 'flex',
    flex: 1,
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    phone: { gap: 0.75 },
    '&[aria-expanded="true"] [data-banner-chevron]': { transform: 'rotate(90deg)' },
  }),
  /** The mark of a fold that is the whole line: in the Status box it stands in the fold's column, under the others'. */
  chevron: css.class({
    color: 'fg-muted',
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
      position: 'absolute',
      insetInlineStart: '7px',
      top: '10px',
      touch: { top: '14px' },
    },
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { top: '14px' },
  }),
  count: css.class({ flex: 'none', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  rows: css.class({
    display: 'flex',
    flexDirection: 'column',
    paddingBottom: 0.5,
    ':root[data-stack-unwrap="upward"] [data-part="thread-status"] :has(> [data-row-fold]) > &': { paddingTop: 0.5, paddingBottom: 0 },
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: 'control-md',
    paddingInline: 1.5,
    color: 'fg-muted',
    fontSize: 'sm',
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { paddingInlineStart: '40px' },
  }),
  /** A row's title: one line, cut to an ellipsis by `stackText` or `truncate`. */
  title: css.class({ minWidth: 0, flex: 1, color: 'fg' }),
  /** A row's right-aligned fact: a time, a count, a state word. */
  meta: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  /** A quiet text action at a row's end (Run now, Cancel, Open in Runs). */
  action: css.class({
    flex: 'none',
    alignSelf: 'center',
    minHeight: 'control-sm',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  /**
   * What a person does with a row, on its line: Stop, Resume, Show, Turn on. A soft grey fill without a border (owner
   * 2026-12-26: the hollow box looked odd), the same on every banner. A finger gets 44 px around the drawn shape.
   */
  button: css.class({
    position: 'relative',
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    alignSelf: 'center',
    height: '26px',
    paddingInline: 1.25,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontFamily: 'inherit',
    fontWeight: 'medium',
    fontSize: 'xs',
    lineHeight: 'none',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'border-strong' },
    _disabled: { opacity: 0.4, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { '&::after': { content: '""', position: 'absolute', inset: 'min(0px, calc((100% - 44px) / 2))' } },
    phone: { height: '30px', '&::after': { content: '""', position: 'absolute', inset: 'min(0px, calc((100% - 44px) / 2))' } },
  }),
  /** A row's mark (a dot of `status-dot.ts`), in the Status box's column of marks. */
  mark: css.class({
    alignSelf: 'center',
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
      position: 'absolute',
      insetInlineStart: '26px',
      top: '14px',
      pointerEvents: 'none',
    },
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { top: '18px' },
  }),
  /** A banner that is not folded (Since you left): the same padding, height and gap as a folded line. */
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '34px',
    paddingBlock: 0.5,
    paddingInline: 0.5,
    paddingRight: 1,
    fontSize: 'sm',
    color: 'fg-muted',
    phone: { minHeight: '46px', gap: 0.75 },
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': listed,
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': listedPhone,
  }),
  /** A banner without a fold keeps the fold's column for its glyph, so its text starts on the same x as the others. */
  lead: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    color: 'fg-subtle',
    '& > span': { width: '14px', height: '14px' },
    touch: { width: 'tap' },
    phone: { width: 'tap' },
    // The rows' own inset is those columns in the Status box.
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { display: 'none' },
  }),
}
