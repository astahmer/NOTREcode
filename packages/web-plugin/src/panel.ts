import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes } from './design.ts'
import { phoneLookHooks } from './phone-look.ts'
import { buttonClasses } from './button-classes.ts'
import { documentColumnClass } from './document-column.ts'
import { gripGlyph } from './grip.ts'
import { HintActions } from './hint-actions.ts'
import { iconMasks } from './icons.ts'
import { Ui } from './parts.ts'
import { statusDot } from './status-dot.ts'

/**
 * One look for every panel (owner round 9, after DSH's AI accounts, Agent toolkit and Settings): a page inset from the
 * pane, a header (title, an optional count, one line under it, the panel's actions at the end), a toolbar of search and
 * segmented filters, the content as a bordered list of rows or as cards, and the four states (DESIGN.md, "Four
 * states"). Class strings, as `buttonClasses` are, so the shell's islands and every plugin's view draw the same parts.
 *
 * The attributes a view sets beside them (`data-panel-page`, `data-panel-header`) are what the shell and the tests find
 * a panel's parts by; the Settings dialog drops the page inset and the title (it draws its own) through them. A page that
 * draws its own edges (a sidebar laid out to the pixel) adds `data-panel-flush`, and no host insets it.
 */

const touchTarget = { minHeight: 'tap', minWidth: 'tap' } as const

/** The page's 16 px mask glyph, in the text role of where it sits. */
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

/** The empty state's glyphs: what kind of thing is missing, never decoration. */
export const panelIcons = {
  inbox: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M22 12h-6l-2 3h-4l-2-3H2'/%3E%3Cpath d='M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z'/%3E%3C/svg%3E")`,
  }),
  list: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8 6h13'/%3E%3Cpath d='M8 12h13'/%3E%3Cpath d='M8 18h13'/%3E%3Cpath d='M3 6h.01'/%3E%3Cpath d='M3 12h.01'/%3E%3Cpath d='M3 18h.01'/%3E%3C/svg%3E")`,
  }),
  clock: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M12 7v5l3 2'/%3E%3C/svg%3E")`,
  }),
  users: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'/%3E%3Ccircle cx='9' cy='7' r='4'/%3E%3Cpath d='M22 21v-2a4 4 0 0 0-3-3.87'/%3E%3Cpath d='M16 3.13a4 4 0 0 1 0 7.75'/%3E%3C/svg%3E")`,
  }),
  check: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='m8.5 12.5 2.5 2.5 5-5'/%3E%3C/svg%3E")`,
  }),
  search: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='m20 20-3.5-3.5'/%3E%3C/svg%3E")`,
  }),
  /** A refusal: the thing did not go through, so the glyph cannot read as pending. */
  xCircle: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='m15 9-6 6'/%3E%3Cpath d='m9 9 6 6'/%3E%3C/svg%3E")`,
  }),
  bolt: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M13 2 4 14h7l-1 8 9-12h-7z'/%3E%3C/svg%3E")`,
  }),
  box: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 8 12 3 3 8v8l9 5 9-5z'/%3E%3Cpath d='m3 8 9 5 9-5'/%3E%3Cpath d='M12 13v8'/%3E%3C/svg%3E")`,
  }),
}

const segment = css.class({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 0.5,
  boxSizing: 'border-box',
  minHeight: 'control-sm',
  paddingInline: 1.25,
  border: 0,
  borderRadius: 'md',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  font: 'inherit',
  fontSize: 'sm',
  fontWeight: 'medium',
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  transitionProperty: 'background-color, color',
  transitionDuration: 'fast',
  transitionTimingFunction: 'hover',
  _hover: { color: 'fg' },
  // The picked segment takes the selection fill on the page itself, as DSH's Capabilities tabs and Linear's view tabs
  // draw it: no track around the segments and no raised chip inside one (DESIGN.md principle 15).
  '&[aria-pressed="true"], &[aria-selected="true"], &[aria-checked="true"], &[aria-current="true"]': {
    backgroundColor: 'bg-active',
    color: 'fg',
  },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  phone: { ...touchTarget, paddingInline: 1.5 },
  touch: touchTarget,
})

const badgeBase = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  boxSizing: 'border-box',
  maxWidth: '100%',
  height: '20px',
  paddingInline: 0.75,
  borderRadius: 'sm',
  fontSize: 'xs',
  fontWeight: 'medium',
  lineHeight: 'none',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  fontVariantNumeric: 'tabular-nums',
} as const

const pageBase = {
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  gap: 2.5,
  width: '100%',
  maxWidth: '1200px',
  minWidth: 0,
  marginInline: 'auto',
  paddingTop: 2,
  paddingBottom: 3,
  paddingInline: 3,
  color: 'fg',
  paneNarrow: { paddingTop: 1, paddingBottom: 2, paddingInline: 1.5, gap: 2 },
  phone: { paddingTop: 1, paddingBottom: 2, paddingInline: 1.5, gap: 2 },
} as const

export const panelClasses = {
  /**
   * The page: the pane's inset (24, 12 narrow), the content centred past 1200 px, groups 20 apart. It carries
   * `documentColumnClass`, so every page gets the shell's width handle without marking itself.
   */
  page: `${documentColumnClass} ${css.class(pageBase)}`,
  /** The page of a list of rows: the 880 px lane, so a status never sits a screen away from its name. */
  pageLane: `${documentColumnClass} ${css.class(pageBase, { maxWidth: '880px' })}`,
  /** The same lane for rows with a mark in the margin (an unread dot): a narrow pane keeps room for it at its edge. */
  pageLaneMarked: `${documentColumnClass} ${css.class(pageBase, {
    maxWidth: '880px',
    paneNarrow: { paddingTop: 1, paddingBottom: 2, paddingInline: 2.5, gap: 2 },
    phone: { paddingTop: 1, paddingBottom: 2, paddingInline: 2.5, gap: 2 },
  })}`,
  /**
   * The shell's page column for a panel kind that declares one (`PanelKind.pageColumn`): the column every panel page is,
   * drawn by the shell around a view that brings no page of its own. A view that brings one keeps it: the handle paints
   * that column instead, so the shell's own stays inert (no padding, no gap of its own: the pane's inset stays the pane's).
   */
  column: css.class({ boxSizing: 'border-box', width: '100%', maxWidth: '1200px', minWidth: 0, marginInline: 'auto' }),
  /** The 880 px lane of the same. */
  columnLane: css.class({ boxSizing: 'border-box', width: '100%', maxWidth: '880px', minWidth: 0, marginInline: 'auto' }),
  /** Title block at the start, the panel's actions at the end; on a phone the actions wrap under the title. */
  // It stays at the pane's top while the content scrolls under it (owner round 13 item 10): part of the page's inset
  // above it is its own padding, so a stuck title keeps a gap to the pane's edge.
  header: classes(
    phoneLookHooks.panelHeader,
    css.class({
      position: 'sticky',
      top: 0,
      zIndex: 1,
      display: 'flex',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 2,
      flexWrap: 'wrap',
      minWidth: 0,
      paddingTop: 1,
      paddingBottom: 1,
      // The frame's actions for this view sit on this row in the main area and on a phone (`data-wb-title-room`, how many
      // buttons, set by the layout on the body): the header and its own actions end before them. 28 px buttons 2 apart,
      // 44 px on touch, and a gap.
      '[data-wb-title-room="1"] &': { maxWidth: 'calc(100% - 38px)', touch: { maxWidth: 'calc(100% - 54px)' }, phone: { maxWidth: 'calc(100% - 54px)' } },
      '[data-wb-title-room="2"] &': { maxWidth: 'calc(100% - 68px)', touch: { maxWidth: 'calc(100% - 100px)' }, phone: { maxWidth: 'calc(100% - 100px)' } },
      '[data-wb-title-room="3"] &': { maxWidth: 'calc(100% - 98px)', touch: { maxWidth: 'calc(100% - 146px)' }, phone: { maxWidth: 'calc(100% - 146px)' } },
      '[data-wb-title-room="4"] &': { maxWidth: 'calc(100% - 128px)', touch: { maxWidth: 'calc(100% - 192px)' }, phone: { maxWidth: 'calc(100% - 192px)' } },
      backgroundColor: 'bg',
      // A side dock paints the sidebar's surface, so a header stuck there wears it too.
      '[data-wb-dock] &': { backgroundColor: 'bg-sidebar' },
      // The drag grip shows under the pointer or the keyboard (PP1).
      _hover: { '& [data-grip]': { opacity: 1 } },
      '&:focus-within [data-grip]': { opacity: 1 },
    }),
  ),
  // The panel's drag handle (owner round 14, PP1; the shared icon since round 21): a 6-dot grip in the header's inset, out of the row's flow so the
  // title never moves. A pointer press on it starts the layout's tab drag; there is no drag-only action (the tab menu and
  // the page commands stay the keyboard path), so it is decoration and not focusable.
  grip: css.class({
    position: 'absolute',
    left: '-20px',
    top: '4px',
    display: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '16px',
    color: 'fg-subtle',
    cursor: 'grab',
    _active: { cursor: 'grabbing' },
    userSelect: 'none',
    touchAction: 'none',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    '[data-wb-body] &': { display: 'inline-flex' },
    paneNarrow: { left: '-10px' },
    // `!important`: the body selector above is more specific than the phone condition, and a phone draws no grip.
    phone: { display: 'none !important' },
  }),
  heading: classes(phoneLookHooks.panelHeading, css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, flex: '1 1 320px' })),
  /** The heading beside actions that fit next to it at any width (`HeaderOptions.oneRow`). */
  headingOneRow: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, flex: '1 1 100px', alignSelf: 'center' }),
  titleRow: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  /** The title's row behind a control taller than its text: both sit on one line's middle. */
  titleRowLed: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0, phone: { alignItems: 'center' } }),
  /** A control before the title, on its row (a page's way back): centred on the title, its icon on the text's edge. */
  leading: css.class({ display: 'inline-flex', flex: 'none', alignSelf: 'center', marginInlineStart: '-6px' }),
  /** The same way back where only a phone needs one: a desktop has tabs and the sidebar's Back. */
  leadingPhone: css.class({ display: 'none', flex: 'none', alignSelf: 'center', marginInlineStart: '-14px', phone: { display: 'inline-flex' } }),
  title: css.class({ margin: 0, fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug', letterSpacing: 'display', color: 'fg', overflowWrap: 'anywhere' }),
  count: css.class({ color: 'fg-subtle', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  subtitle: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', lineHeight: 'tight', maxWidth: '72ch' }),
  actions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, flex: 'none' }),
  /** Search and filters above the content, one row that wraps. */
  toolbar: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  /** A labelled filter in the toolbar: a muted word, then its segmented control. */
  filter: css.class({ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0 }),
  filterLabel: css.class({ color: 'fg-subtle', fontSize: 'sm' }),
  /** A segmented control: plain segments in a row, the picked one filled, no track around them. */
  segmented: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    // Wrapped rows keep their height in a flex column: never shrink into the field below.
    flex: 'none',
    // As wide as its segments, also as a form field's child (a column that would stretch it).
    width: 'fit-content',
    maxWidth: '100%',
    boxSizing: 'border-box',
    gap: 0.25,
    // The track that used to hold the segments made the group 32 px tall, the search field's own height; plain
    // segments keep it so the filter field and the control beside it stay one height.
    minHeight: 'control-md',
  }),
  segment,
  segmentIcon: css.class({ width: '14px', height: '14px', flex: 'none' }),
  segmentCount: css.class({ color: 'fg-muted', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  segmentLabelNarrow: css.class({ phone: { display: 'none' }, paneCompact: { display: 'none' } }),
  /** A labelled checkbox: the whole row is the target, the box is the preset's (`input[type="checkbox"]`). */
  check: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    minHeight: 'control-md',
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  search: css.class({
    boxSizing: 'border-box',
    flex: '1 1 240px',
    minWidth: 0,
    maxWidth: '420px',
    height: 'control-md',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    // GitHub Primer's field focus: the ring is drawn over the border, one crisp 2 px edge and no halo around it.
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { height: 'tap', maxWidth: 'none', fontSize: 'base' },
  }),
  /** A labelled field of a form: the muted label above its control. */
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0, fontSize: 'sm', color: 'fg-muted' }),
  /** A one-line text field, the search's box without its width rules. */
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    height: 'control-md',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { height: 'tap', fontSize: 'base' },
  }),
  /** One part of the page: its own small heading and a line, then its content. */
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  sectionHead: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }),
  sectionTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', color: 'fg' }),
  sectionNote: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', maxWidth: '72ch' }),
  /** Muted prose under a title or beside a control. */
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  /** A status line a write leaves (`role="status"`). */
  notice: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  /**
   * Rows between hairlines, with no frame around them (DESIGN.md principle 15, one container level): a hairline above the
   * first row, between two rows and under the last, as Linear's and DSH's lists draw them.
   */
  list: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderBlockWidth: '1px',
    borderBlockStyle: 'solid',
    borderBlockColor: 'border',
  }),
  row: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minWidth: 0,
    minHeight: '52px',
    paddingBlock: 1.25,
    paddingInline: 1,
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    _hover: { backgroundColor: 'bg-hover' },
    phone: { paddingInline: 1, flexWrap: 'wrap' },
  }),
  /** A row whose content stacks: a head line, then what it carries. */
  rowStack: css.class({ flexDirection: 'column', alignItems: 'stretch', gap: 1 }),
  rowHead: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, minWidth: 0, flexWrap: 'wrap' }),
  rowMain: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0' }),
  rowTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', color: 'fg', overflowWrap: 'anywhere' }),
  rowMeta: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted', overflowWrap: 'anywhere' }),
  /** The row's right side: a status, a time, a count. */
  rowAside: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  rowActions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, flex: 'none' }),
  /** Ids, times, counts: mono, tabular. */
  mono: css.class({ fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', color: 'fg-subtle' }),
  /** A grid of cards that fills the lane, one column on a phone: each row of cells hangs from one hairline. */
  cards: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))',
    rowGap: 0,
    columnGap: 3,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    phone: { gridTemplateColumns: '1fr' },
  }),
  /** A cell, not a box: a hairline above it and space around it, no frame and no fill of its own. */
  card: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    paddingBlock: 2,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    phone: { paddingBlock: 1.5 },
  }),
  /** Chips: 20 px, `xs`, one tone each; a long id truncates inside its chip. */
  chips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5, minWidth: 0 }),
  chip: css.class(badgeBase, { backgroundColor: 'bg-muted', color: 'fg-muted' }),
  chipAccent: css.class(badgeBase, { backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  chipSuccess: css.class(badgeBase, { backgroundColor: 'success-subtle', color: 'success-ink' }),
  chipWarning: css.class(badgeBase, { backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  chipDanger: css.class(badgeBase, { backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  /** The empty state: a glyph in a soft square, one line, one action, centred in the lane with no box around it. */
  empty: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 5,
    paddingInline: 3,
    textAlign: 'center',
    // In a sidebar-wide pane the side gutter goes to the line, which would otherwise wrap into a 20 ch column.
    paneNarrow: { paddingBlock: 4, paddingInline: 1.5 },
    phone: { paddingBlock: 4, paddingInline: 2 },
  }),
  emptyIcon: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '36px',
    height: '36px',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
  }),
  emptyTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', color: 'fg' }),
  // Bounded by the box too: a command to copy (`code`) then scrolls on its own line instead of leaving the lane.
  emptyText: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted', maxWidth: 'min(56ch, 100%)', overflowWrap: 'anywhere' }),
  /** A failed read: `danger-subtle`, what failed, then how to recover. */
  error: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    margin: 0,
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  errorRecovery: css.class({ margin: 0, color: 'fg' }),
  /** Not read yet: the word and its quiet mark, never a blank or a `0`. */
  unknown: css.class({ display: 'inline-flex', alignItems: 'center', gap: 1, color: 'fg-subtle', fontSize: 'sm' }),
  /** Loading: the shape of the rows that are coming, not a spinner, under the words of what is read. */
  skeleton: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25, paddingBlock: 1 }),
  /** What the wait is about: the panel's own small words, muted, never a heading. */
  skeletonLabel: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  skeletonBar: css.class({ height: '12px', borderRadius: 'xs', backgroundColor: 'bg-muted', animation: 'pulse 1.6s ease-in-out infinite' }),
  /** A command to copy: mono, scrolls on its own line. */
  code: css.class({
    display: 'inline-block',
    maxWidth: '100%',
    paddingInline: 0.5,
    borderRadius: 'xs',
    backgroundColor: 'bg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    overflowX: 'auto',
    verticalAlign: 'bottom',
  }),
}

const skeletonWidths = [css.class({ width: '72%' }), css.class({ width: '54%' }), css.class({ width: '63%' })]

/** The empty state's one action: a secondary button, so the page's primary stays the header's. */
const segmentAction = css.class({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  boxSizing: 'border-box',
  minHeight: 'control-sm',
  marginTop: 0.5,
  paddingInline: 1.25,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border-strong',
  borderRadius: 'md',
  backgroundColor: 'bg-raised',
  color: 'fg',
  font: 'inherit',
  fontSize: 'sm',
  fontWeight: 'medium',
  cursor: 'pointer',
  boxShadow: 'control',
  _hover: { backgroundColor: 'bg-hover' },
  phone: touchTarget,
  touch: touchTarget,
})

interface HeaderOptions<C extends View.Children<unknown>> {
  readonly title: string
  /** How many the panel lists; omitted while unknown, so a first read never claims a `0`. */
  readonly count?: number | undefined
  readonly subtitle?: string | undefined
  /** A control before the title, on its row: a pushed page's way back (iOS's and Raycast's back at the leading edge). */
  readonly leading?: C
  /** Draw `leading` on a phone only, where no tab strip leads back. */
  readonly leadingPhoneOnly?: boolean
  /** The panel's actions, at the end: at most one primary. */
  readonly actions?: C
  /** `h1` in a panel; `h2` where the panel is drawn under a page's own title. */
  readonly level?: 1 | 2
  /** A short title with one or two small controls: they stay on its row on a phone too, instead of taking a row of their own. */
  readonly oneRow?: boolean
}

interface EmptyOptions<M> {
  readonly icon?: string
  readonly title: string
  readonly text?: string | undefined
  /** The one action, as its label and the message it sends. */
  readonly action?: { readonly label: string; readonly onPress: M } | undefined
  /** A second way on, after the first, where one step does not fit every reader. */
  readonly other?: { readonly label: string; readonly onPress: M } | undefined
  /** The attribute tests and the shell find this empty state by. */
  readonly marker?: string
}

interface FailedReadOptions<M> {
  /** What could not be read and what is safe: `Couldn’t read the board. Your items are kept.` */
  readonly title: string
  /** Why, as the failure says it. */
  readonly reason: string
  readonly retry: M
  /** `warning` when older rows still show below; `danger` (the default) when nothing could be read. */
  readonly tone?: 'warning' | 'danger'
}

interface ErrorOptions<M> {
  readonly message: string
  readonly id?: string
  /** What to change or do next, in the person's words. */
  readonly recovery?: string | undefined
  /** The one action that recovers (Retry), as its label and the message it sends. */
  readonly action?: { readonly label: string; readonly onPress: M } | undefined
}

interface SegmentedOptions<M, V extends string> {
  readonly label: string
  readonly value: string
  /**
   * `count`: how many rows the segment holds, drawn after its label (All 47 · Plugins 38); `icon`: an icon mask drawn
   * before it; `tip`: its hover tip; `labelHidden`: the label left to the icon, always or in a phone or narrow pane,
   * and kept as the segment's accessible name.
   */
  readonly options: ReadonlyArray<{
    readonly value: V
    readonly label: string
    readonly count?: number
    readonly keyHint?: string
    readonly icon?: string
    readonly tip?: string
    readonly labelHidden?: 'always' | 'narrow'
  }>
  readonly onPick: (value: V) => M
  /** The attribute each segment carries its value in (`data-activity-since`), for tests and the URL readers. */
  readonly marker?: string
  /** The attribute the whole switch carries as a group (`data-backlog-layout-switch`), for a walkthrough step that rings it. */
  readonly containerMarker?: string
  /** A form's one-of choice (Light · Dark · System) rather than a list filter: a radiogroup whose picked segment is checked. */
  readonly choice?: boolean
}

/** A failed read (`PanelParts.failedRead`): the sign, the words, and Retry beside both. */
const failed = {
  strip: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
    '&[data-tone="warning"]': { backgroundColor: 'warning-subtle' },
    '&[data-tone="danger"]': { backgroundColor: 'danger-subtle' },
    // In a tight pane Retry goes under the words, which would otherwise wrap into a narrow column.
    paneTight: { flexWrap: 'wrap' },
  }),
  /** Level with the title's first line, also when the words wrap. */
  icon: css.class({
    display: 'inline-flex',
    alignSelf: 'flex-start',
    flex: 'none',
    paddingTop: 0.25,
    '&[data-tone="warning"]': { color: 'warning-ink' },
    '&[data-tone="danger"]': { color: 'danger-ink' },
  }),
  words: css.class({ display: 'grid', gap: 0.25, flex: 1, minWidth: 0, paneTight: { flexBasis: 'calc(100% - 32px)' } }),
  title: css.class({ margin: 0, fontWeight: 'medium', color: 'fg' }),
  reason: css.class({ margin: 0, color: 'fg-muted' }),
  retry: css.class({ flex: 'none', paneTight: { marginInlineStart: '28px' }, phone: { minHeight: 'tap', minWidth: 'tap' } }),
}

/**
 * The shared parts as view functions any component's `h` draws (`Html.H<Msg>`): the header, the segmented filter, the
 * empty, failed and loading states. Each is the classes above in one fixed shape, so two panels never differ in it.
 */
export class PanelParts {
  static readonly header = <M, C extends View.Children<M>>(h: Html.H<M>, options: HeaderOptions<C>) =>
    h.header
      .attr('data-panel-header', '')
      .class(panelClasses.header)
      .children(
        h.span.class(panelClasses.grip).attr('data-grip', 'tab').attr('aria-hidden', 'true').children(h.span.class(gripGlyph).attr('data-grip-glyph', '')),
        h.div
          .class(options.oneRow === true ? panelClasses.headingOneRow : panelClasses.heading)
          .children(
            h.div
              .class(options.leading !== undefined && options.leading.length > 0 ? panelClasses.titleRowLed : panelClasses.titleRow)
              .children(
                !(options.leading === undefined || options.leading.length === 0) &&
                  h.span.class(options.leadingPhoneOnly === true ? panelClasses.leadingPhone : panelClasses.leading).children(options.leading),
                (options.level === 2 ? h.h2 : h.h1).attr('data-panel-title', '').class(panelClasses.title).children(options.title),
                options.count !== undefined && h.span.attr('data-panel-count', String(options.count)).class(panelClasses.count).children(String(options.count)),
              ),
            !(options.subtitle === undefined || options.subtitle === '') && h.p.class(panelClasses.subtitle).children(options.subtitle),
          ),
        !(options.actions === undefined || options.actions.length === 0) && h.div.class(panelClasses.actions).children(options.actions),
      )

  static readonly empty = <M>(h: Html.H<M>, options: EmptyOptions<M>) =>
    h.div
      .attr(options.marker ?? 'data-panel-empty', '')
      .class(panelClasses.empty)
      .children(
        h.span
          .attr('aria-hidden', 'true')
          .class(panelClasses.emptyIcon)
          .children(h.span.class(options.icon ?? panelIcons.inbox)),
        h.p.class(panelClasses.emptyTitle).children(options.title),
        !(options.text === undefined || options.text === '') && h.p.class(panelClasses.emptyText).children(options.text),
        options.action !== undefined && h.button.attr('type', 'button').class(segmentAction).on('click', options.action.onPress).children(options.action.label),
        options.other !== undefined && h.button.attr('type', 'button').class(segmentAction).on('click', options.other.onPress).children(options.other.label),
      )

  /**
   * A failed read: what failed and, given one, how to recover and the one action that does (DESIGN.md, "Four states").
   * With neither a recovery nor an action it is the one line. A step its text names (`notre plugins enable runs`) is a button the page runs
   * itself (`HintActions.buttons`), so no caller wires the owner's rule on its own.
   */
  static readonly error = <M>(h: Html.H<M>, options: ErrorOptions<M>) => {
    const said = `${options.message} ${options.recovery ?? ''}`
    if (options.recovery === undefined && options.action === undefined && HintActions.of(said).length === 0)
      return h.p.attr('role', 'alert').attr('id', options.id).class(panelClasses.error).children(options.message)
    return h.div
      .attr('role', 'alert')
      .attr('id', options.id)
      .class(panelClasses.error)
      .children(
        h.p.attr('data-panel-error-message', '').class(panelClasses.emptyTitle).children(options.message),
        options.recovery !== undefined &&
          h.p
            .attr('data-panel-error-recovery', '')
            .class(panelClasses.errorRecovery)
            .children(...PanelParts.inlineCode(h, options.recovery)),
        HintActions.buttons(h, said),
        options.action !== undefined && h.button.attr('type', 'button').class(segmentAction).on('click', options.action.onPress).children(options.action.label),
      )
  }

  /**
   * A first read that failed, or a refresh that left old rows: in plain words what the person cannot see and what is safe,
   * why in quieter text, and Retry. A step the reason names is a button too, as in `error`.
   */
  static readonly failedRead = <M>(h: Html.H<M>, options: FailedReadOptions<M>) => {
    const tone = options.tone ?? 'danger'
    return h.div
      .key('failed-read')
      .attr('role', 'alert')
      .attr('data-tone', tone)
      .class(failed.strip)
      .children(
        h.span.attr('aria-hidden', 'true').attr('data-tone', tone).class(failed.icon).children(h.span.class(iconMasks.triangleAlert)),
        h.div
          .class(failed.words)
          .children(
            h.p.class(failed.title).children(options.title),
            h.p
              .class(failed.reason)
              .children(...PanelParts.inlineCode(h, `${options.reason.charAt(0).toUpperCase()}${options.reason.slice(1).replace(/\.$/u, '')}.`)),
            HintActions.buttons(h, options.reason),
          ),
        h.button.attr('type', 'button').class(buttonClasses.secondarySm, failed.retry).on('click', options.retry).children('Retry'),
      )
  }

  /** Prose whose `command` spans are code: a hint's backticks are markup, never characters a person reads. */
  static readonly inlineCode = <M>(h: Pick<Html.H<M>, 'code'>, text: string, codeClass: string = panelClasses.code) =>
    text
      .split(/(`[^`]+`)/u)
      .filter(piece => piece !== '')
      .map(piece => (piece.length > 2 && piece.startsWith('`') && piece.endsWith('`') ? h.code.class(codeClass).children(piece.slice(1, -1)) : piece))

  /** Not read yet (DESIGN.md, "Four states"): the word, its quiet mark and a Retry, so a first read never claims "none". */
  static readonly unknown = <M>(h: Html.H<M>, options: { readonly retry: M; readonly label?: string }) =>
    h.div
      .attr('data-panel-unknown', '')
      .class(panelClasses.unknown)
      .children(
        h.span.attr('aria-hidden', 'true').class(statusDot.unknown),
        h.span.children(options.label ?? 'Unknown'),
        h.button.attr('type', 'button').class(segmentAction).on('click', options.retry).children('Retry'),
      )

  /**
   * A read in flight (DESIGN.md, "Four states"): what is being read, in the panel's own words, above the shape of the rows
   * that are coming. The words are drawn, not only named to a screen reader (golden rule 21: a waiting panel says what it
   * waits for), and the same words stay its accessible name.
   */
  static readonly loading = <M>(h: Html.H<M>, options: { readonly label: string; readonly rows?: number; readonly marker?: string }) =>
    h.div
      .attr('aria-busy', 'true')
      .attr('aria-label', options.label)
      .attr('role', 'status')
      .attr(options.marker ?? 'data-panel-loading', '')
      .class(panelClasses.skeleton)
      .children(
        h.p.attr('data-panel-loading-label', '').class(panelClasses.skeletonLabel).children(options.label),
        Array.from({ length: options.rows ?? 3 }, (_, index) =>
          h.span.key(String(index)).class(`${panelClasses.skeletonBar} ${skeletonWidths[index % skeletonWidths.length] ?? ''}`),
        ),
      )

  static readonly segmented = <M, V extends string = string>(h: Html.H<M>, options: SegmentedOptions<M, V>) => {
    const group = h.div
      .attr('role', options.choice === true ? 'radiogroup' : 'group')
      .attr('aria-label', options.label)
      .class(panelClasses.segmented)
    return (options.containerMarker === undefined ? group : group.attr(options.containerMarker, '')).children(
      options.options.map(option =>
        h.button
          .key(option.value === '' ? '(all)' : option.value)
          .attr('type', 'button')
          .attr('role', options.choice === true ? 'radio' : undefined)
          .attr(options.choice === true ? 'aria-checked' : 'aria-pressed', String(option.value === options.value))
          .attr(options.marker ?? 'data-segment', option.value)
          .attr('aria-label', option.labelHidden === undefined ? undefined : option.label)
          .attr('data-tip', option.tip)
          .class(panelClasses.segment)
          .on('click', options.onPick(option.value))
          .children(
            option.icon !== undefined && h.span.class(`${option.icon} ${panelClasses.segmentIcon}`).attr('aria-hidden', 'true'),
            option.labelHidden === undefined && option.label,
            option.labelHidden === 'narrow' && h.span.class(panelClasses.segmentLabelNarrow).attr('aria-hidden', 'true').children(option.label),
            option.keyHint !== undefined && h.kbd.class(Ui.kbdKey).children(option.keyHint),
            option.count !== undefined && h.span.class(panelClasses.segmentCount).children(String(option.count)),
          ),
      ),
    )
  }
}
