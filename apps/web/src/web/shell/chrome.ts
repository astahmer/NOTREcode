import type { View } from '@effect/ui'
import { pagePart } from '@notrecode/web-plugin/page-part'
import { viewer } from '@notrecode/web-plugin/viewer'
import type { Html } from '@effect/ui/html'
import type { BadgeCount, DockHeads } from '@notrecode/docklayout/ui/view'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { identity, type Schema } from 'effect'
import { classes } from '@notrecode/web-plugin/design'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { css } from '@notrecode/design/css'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { themeFacts } from '../views/theme-facts.ts'
import { WebKeys } from '../ui-control/key-bindings.ts'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { ShellMessage, type ShellModel } from './shell-model.ts'
import type { KernelClient } from '../kernel-client.ts'
import type { HistoryMenuNode } from './history-menu.ts'
import { ThemeMessage } from './theme-part.ts'

/**
 * A launcher's tip with the key its command answers to (Linear's "Create issue  C"), and the chord for
 * `aria-keyshortcuts`; a command no key runs keeps its plain words.
 */
const keyed = (label: string, command: string | undefined) => {
  const binding = command === undefined ? undefined : WebKeys.keysOf(command)[0]
  const apple = WebKeys.appleKeyboard()
  return binding === undefined
    ? { tip: label, aria: undefined }
    : { tip: `${label} (${WebKeys.bindingLabel(binding, apple)})`, aria: WebKeys.ariaKeys(binding, apple) }
}

/** The shell's own controls (`main.ts`'s app controls, theme switch and drawer button) and the styles they share. */

const dotBase = { flex: 'none', width: '8px', height: '8px', marginInline: 1, borderRadius: 'round' } as const

/** The connection dot beside Settings: amber while connecting, green when connected, red once closed. */
const connectionDots = {
  connecting: css.class(dotBase, { backgroundColor: 'warning' }),
  connected: css.class(dotBase, { backgroundColor: 'success' }),
  closed: css.class(dotBase, { backgroundColor: 'danger' }),
}

const connectionDot = (status: string): string =>
  status === 'connected' ? connectionDots.connected : status === 'closed' ? connectionDots.closed : connectionDots.connecting

export const shellStyles = {
  // The main area, then the status bar under it when a plugin fills it.
  // On a phone the app starts under the status bar (viewport-fit=cover draws under it, and iOS blurs what sits there);
  // a theme's decoration, fixed behind the page, still fills it.
  app: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gridTemplateRows: 'minmax(0, 1fr)',
    gridAutoRows: 'auto',
    height: '100dvh',
    // The insets sit inside the 100dvh, never on top of it: added to it they made the whole page scroll on an iPhone.
    boxSizing: 'border-box',
    // A thread view with no thread focused: No thread is focused over Choose a thread (`unbound`), lower on a wide screen.
    // The layout's boot chunk has a size budget, so the host that adds the chooser lays it out.
    '& [data-wb-panel-unbound]': { flexDirection: 'column', gap: 1.5 },
    '& [data-wb-root]:not([data-phone]) [data-wb-panel-unbound]': { paddingTop: 2 },
    phone: {
      position: 'relative',
      $raw: {
        paddingTop: 'calc(env(safe-area-inset-top) + var(--ios-top-extra, 0px))',
        paddingBottom: 'env(safe-area-inset-bottom)',
        height: 'var(--app-height, 100dvh)',
        top: 'var(--app-top, 0px)',
      },
      // Whatever iOS leaves under the shell is the theme's background, and a theme's picture shows on a wide screen only.
      backgroundColor: 'bg',
      // iOS 26's home-screen app (measured on an iPhone 17 Pro: window 812, screen 874, insets 62/34) only paints the
      // 812-point window; the band under it, where the home indicator sits, belongs to iOS and no box reaches it (a shell
      // pinned to 100lvh was cut at 812). `theme-boot.js` marks that window short: the shell then adds no bottom inset.
      ':root[data-ios-short] &': { paddingBottom: 0 },
      // The soft keyboard covers the home indicator: no inset under the composer (`theme-boot.js` sizes the shell to the
      // visible viewport meanwhile).
      ':root[data-keyboard] &': { paddingBottom: 0 },
      // The status bar's band is one solid strip, fixed over everything but dialogs (a theme's snowfall, z 25, included).
      // iOS 26 Safari tints that band from a fixed element touching the top edge and blurs whatever moves under it when
      // that element is see-through: a theme's full-window overlay (the Christmas snow) read as a blur over the top.
      '&::before': {
        content: '""',
        // Absolute, not fixed: iOS 26 blurs the content under a fixed strip touching the top edge (a soft edge over the first row).
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 35,
        backgroundColor: 'bg',
        pointerEvents: 'none',
        $raw: { height: 'env(safe-area-inset-top)' },
      },
      // The open drawer's head starts under the band: the band takes the drawer's colour.
      '&[data-sidebar="open"]::before': { backgroundColor: 'bg-sidebar' },
      // On an open thread the folding phone bar (`phone-nav.ts`, `data-phone-bar-over`) keeps the folded strip's row and
      // draws its open 56 px 24 px over the page: the toast, in the app row above the bar, rides up with the open bar
      // and returns as it folds (transform only, as the composer does). When the bar steps aside for the keyboard, no lift.
      '&:has(#phone-nav[data-phone-bar-over]) #toast': {
        transitionProperty: 'transform',
        transitionDuration: 'slow',
        transitionTimingFunction: 'drawer',
      },
      '&:has(#phone-nav[data-phone-bar-over]:not([data-hidden])):is([data-keyboard-down] *, :not(:has(#thread-view :is(textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"]), form button):focus)):not(:has(#search-screen :is(textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"])):focus))) #toast':
        { transform: 'translateY(-24px)', transitionDuration: 'fast' },
    },
  }),
  drawerOnly: css.class({ display: 'none', phone: { display: 'inline-flex' } }),
  scrim: css.class({
    display: 'none',
    phone: { '[data-sidebar="open"] &': { position: 'fixed', inset: 0, zIndex: 10, display: 'block', backgroundColor: 'backdrop' } },
  }),
  // The phone's More sheet (the bottom bar's More): a sheet up from the bottom edge over a scrim, as iOS's and
  // Android's bottom sheets; the sidebars are docks.
  sidebar: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minHeight: 0,
    backgroundColor: 'bg-sidebar',
    phone: {
      position: 'fixed',
      // A page of its own over the whole screen, as GitHub's Home and iOS Settings are (visual council round 4): no dimmed
      // strip of the page above it, and one search field at a time.
      inset: 0,
      zIndex: 20,
      overflowY: 'auto',
      overscrollBehavior: 'contain',
      $raw: { paddingBottom: 'env(safe-area-inset-bottom, 0px)' },
      visibility: 'hidden',
      transform: 'translateY(100%)',
      // Enter on the drawer curve; visibility flips after the slide so the closed sheet leaves the tab order. 200 ms, not
      // 280: the rows are already drawn behind it, so the slide is all the wait there is (iOS sheets take about 250).
      transitionProperty: 'transform, visibility',
      transitionDuration: 'moderate',
      transitionTimingFunction: 'drawer',
      '[data-sidebar="open"] &': { visibility: 'visible', transform: 'none', boxShadow: 'popover' },
      // One row shape for the layout's rows and the app's (visual council round 1): one icon column, one inset, 48 px.
      // A plugin's island nests its button under its slot's wrappers, so the app's rows are any button of the App group.
      // 52 px rows with 16 px labels (visual council round 4), the size iOS Settings reads at.
      '& :is([role="menuitem"], [role="menuitemcheckbox"], [data-sheet-group] button)': {
        justifyContent: 'flex-start',
        gap: 1.5,
        minHeight: '52px',
        paddingInline: 1,
        fontSize: 'field',
        // No double-tap zoom wait on a row: a tap is a press at once.
        touchAction: 'manipulation',
      },
      // The connection dot is the rail foot's glance; the sheet is no place to glance at, and the page's notices say it.
      '& #connection': { display: 'none' },
      // A menu that opens over the sheet (`[popover]`, a status chip's) is no card of it: it keeps its own look.
      // Grouped cards, as iOS Settings and GitHub's Home (visual council round 2): each group on its own raised surface.
      '& :is([role="menu"]:not(:where([popover] *)), [data-sheet-group])': {
        display: 'flex',
        flexDirection: 'column',
        gap: 0,
        paddingBlock: 0.5,
        paddingInline: 0.5,
        borderRadius: 'lg',
        backgroundColor: 'bg-raised',
      },
      '& > :last-child, & :is([data-wb-phone-more-sheet], [data-wb-phone-more-views])': { gap: 2 },
      // The cards sit on the title's 16 px margin, as the thread list's rows do (visual council round 5).
      '& > :last-child': { paddingInline: 2 },
      '& [role="menu"]:not(:where([popover] *)) > p': {
        margin: 0,
        paddingInline: 1,
        paddingTop: 0.75,
        paddingBottom: 0.5,
        color: 'fg',
        fontSize: 'lg',
        fontWeight: 'semibold',
      },
      // A list's heading sits over its card, not in it, as iOS's inset groups (visual council round 8): the rows are the
      // card, rounded at its first and last row.
      '& [role="menu"]:not(:where([popover] *))': { paddingBlock: 0, paddingInline: 0, backgroundColor: 'transparent' },
      '& [role="menu"]:not(:where([popover] *)) > :not(p)': { backgroundColor: 'bg-raised', paddingInline: 0.5 },
      '& [role="menu"]:not(:where([popover] *)) > :is(:first-child, p + *):not(p)': { borderTopLeftRadius: 'xl', borderTopRightRadius: 'xl', paddingTop: 0.5 },
      '& [role="menu"]:not(:where([popover] *)) > :last-child:not(p)': { borderBottomLeftRadius: 'xl', borderBottomRightRadius: 'xl', paddingBottom: 0.5 },
      '& [role="menu"]:not(:where([popover] *)) > p:not(:first-child)': { paddingTop: 2 },
      // A hairline between a card's rows, inset to the words as iOS's (visual council round 9).
      '& [role="menu"]:not(:where([popover] *)) > button:not(:last-child)': { position: 'relative' },
      '& [role="menu"]:not(:where([popover] *)) > button:not(:last-child)::before': {
        content: '""',
        position: 'absolute',
        left: '46px',
        right: 0,
        bottom: 0,
        height: '1px',
        backgroundColor: 'border',
      },
      // The views first, then Organize rail…, then the app's own card, then the status items: Settings at the bottom.
      '& [data-wb-phone-more-views]': { order: 1 },
      '& > :last-child > [data-sheet-group]': { order: 2 },
      '& > :last-child > :last-child': { order: 3 },
      // A row that goes somewhere ends in a chevron; a row that acts in place (Theme, Copy URL, Pair) does not.
      '& :is([data-wb-rail-row], [data-wb-rail-add-kind], [data-ui-item="core:settings"] button, [data-ui-item="open-notifications"] button)::after': {
        // Empty alt text: the chevron is drawn, never read, so a row's accessible name stays its label.
        content: '"›" / ""',
        marginLeft: 'auto',
        paddingLeft: 1,
        color: 'fg-subtle',
        fontSize: 'xl',
        lineHeight: 'none',
      },
      // Destinations first, then the actions: Settings closes the destinations. The region and its items
      // draw as `display: contents`, so the order goes on whatever box the group's column lays out.
      '& [data-sheet-group] :is([data-ui-item="open-notifications"], [data-ui-item]:has([data-opens-in])) *:not(button *)': { order: -2 },
      '& [data-sheet-group] > p': { order: -3 },
      // A row with a count keeps the count by its chevron: the count's own auto margin takes the free space.
      '& [data-sheet-group] [data-ui-item="open-notifications"] button::after': { marginLeft: 0 },
      '& [data-sheet-group] #open-settings': { order: -1 },
      // The panel shown now reads as the current row, not a link.
      '& [data-wb-tab-list-item][aria-current="true"]': { color: 'fg', fontWeight: 'semibold' },
      // The bar already holds Threads and the inbox: the sheet does not list them twice (visual council round 3).
      '& :is([data-wb-rail-row][data-wb-kind="threads"], [data-wb-rail-add-kind="threads"], [data-wb-rail-add-kind="notification-inbox"], [data-ui-item="open-notifications"])':
        { display: 'none' },
      // Each row's mark on a tile, as iOS Settings draws them: the eye finds a row by its tile before its words. The
      // tiles are one neutral tone: tints cycled by position mean nothing (visual council rounds 5–7). An empty first span
      // is a folder member's indent.
      '& :is([role="menuitem"], [role="menuitemcheckbox"], [data-sheet-group] button) > span[aria-hidden="true"]:first-child:not(:empty)': {
        flex: 'none',
        display: 'grid',
        placeItems: 'center',
        width: '30px',
        height: '30px',
        borderRadius: 'md',
        backgroundColor: 'bg-muted',
        color: 'fg-muted',
      },
      // A row whose mark is the mask itself (Theme, Copy URL, Pair a phone): a mask clips its own background, so the
      // tile is the row's `::before` behind it, and the mark sits centred on it.
      '& [data-sheet-group] button:has(> span[aria-hidden="true"]:first-child:empty)': { position: 'relative' },
      '& [data-sheet-group] button:has(> span[aria-hidden="true"]:first-child:empty)::before': {
        content: '""',
        position: 'absolute',
        left: '8px',
        top: '50%',
        width: '30px',
        height: '30px',
        borderRadius: 'md',
        backgroundColor: 'bg-muted',
        transform: 'translateY(-50%)',
      },
      '& [data-sheet-group] button > span[aria-hidden="true"]:first-child:empty': { position: 'relative', marginLeft: 0.75, marginRight: 1, color: 'fg-muted' },
      // The views list repeats neither the bar's places nor the App card's Settings; an emptied list draws no card.
      '& :is([data-wb-rail-add-kind="settings"], [role="menu"]:not(:where([popover] *)):not(:has(button)))': { display: 'none' },
      // A view's tile takes its job's tint, in its job's card and in Pinned, so the tile says which job a view serves
      // (visual council round 8: one grey for every tile blended them; round 7: tints by position meant nothing).
      '& [role]:is([data-wb-view-category="agents"], [data-wb-view-category="work"]) > span[aria-hidden="true"]:not(:empty):has(> span)': {
        backgroundColor: 'accent-subtle',
        color: 'accent-ink',
      },
      '& [role][data-wb-view-category="code"] > span[aria-hidden="true"]:not(:empty):has(> span)': {
        backgroundColor: 'success-subtle',
        color: 'success-ink',
      },
      '& [role][data-wb-view-category="system"] > span[aria-hidden="true"]:not(:empty):has(> span)': {
        backgroundColor: 'warning-subtle',
        color: 'warning-ink',
      },
      '& [role][data-wb-view-category="people"] > span[aria-hidden="true"]:not(:empty):has(> span)': {
        backgroundColor: 'info-subtle',
        color: 'info-ink',
      },
    },
  }),
  /** A heading over a group of the More sheet's rows, as the layout's own headings draw. */
  sheetHeading: css.class({ margin: 0, paddingInline: 1, paddingTop: 0.75, paddingBottom: 0.5, color: 'fg', fontSize: 'lg', fontWeight: 'semibold' }),
  sidebarHead: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: '52px',
    paddingBlock: 0,
    paddingRight: 1,
    paddingLeft: 2,
    flex: 'none',
    // viewport-fit=cover draws the drawer under the phone's status bar: its head starts below it.
    phone: { $raw: { paddingTop: 'env(safe-area-inset-top)' } },
  }),
  // The More page's title, large as a page's own (visual council round 4).
  brand: css.class({ fontSize: 'md', fontWeight: 'semibold', letterSpacing: 'normal', phone: { fontSize: 'xl', letterSpacing: 'display' } }),
  settingsButton: css.class({ flex: 1, minWidth: 0, justifyContent: 'flex-start' }),
  menuList: css.class({ display: 'flex', flex: 'none', flexDirection: 'column', alignItems: 'stretch', gap: 0.5, padding: 1, paddingBottom: 0 }),
  railButton: css.class({ position: 'relative', justifyContent: 'center' }),
  // A launcher's count (DSH's Inbox pill): over the rail button's top right corner, or at the end of the menu's row.
  railButtonBadge: css.class({ position: 'absolute', top: '-2px', right: '-4px' }),
  menuButtonBadge: css.class({ marginLeft: 'auto' }),
  // DSH's rail foot (owner round 6, r6-img3): a hairline over the column of controls. Every control takes a row of its
  // own; the connection dot is the foot's last row.
  railFoot: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto',
    justifyContent: 'center',
    justifyItems: 'center',
    alignItems: 'center',
    gap: 0.5,
    columnGap: 0.75,
    padding: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // `web.sidebarLines: edge` moves the sidebar's line to its edge, as t3code draws it.
    '[data-sidebar-lines="edge"] &': { borderTopWidth: 0 },
  }),
  // Discord's server column at the rail's top (VP8, B8): the projects' tiles, then a hairline over the launchers. Many
  // projects scroll inside it, as Discord's servers do, and it never takes more than half the rail: the launchers and the
  // foot (Settings, plugins, the connection) stay in view (QA 2026-12-18: 17 projects pushed the foot off the window).
  // The inline padding and the top one keep the lit bubble's pill and a focus ring inside the scroller.
  railProjects: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.75,
    flex: '0 1 auto',
    minHeight: 0,
    maxHeight: '50%',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    scrollbarWidth: 'none',
    marginBottom: 0.75,
    marginTop: -1,
    paddingTop: 1,
    paddingBottom: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    paddingInline: 0.5,
  }),
  // The same projects as rows of the phone's menu, under its threads.
  menuProjects: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25 }),
  threadsPanel: css.class({ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }),
  settingsActions: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
  // Settings fills its tab and each of its columns scrolls on its own (DSH), never the tab around them.
  settingsTab: css.class({ display: 'flex', flexDirection: 'column', boxSizing: 'border-box', height: '100%', minHeight: 0, overflow: 'hidden' }),
  main: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    minHeight: 0,
    // Its grid row, not the viewport: the status bar takes the row under it.
    height: '100%',
    // The layout fills the main area; the pairing strip takes its own row.
    '& > *': { flex: 1, width: '100%', minWidth: 0, minHeight: 0 },
    '& > [data-webmcp-pairing]': { flex: '0 0 auto' },
  }),
  statusRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    paddingInline: 1.5,
    paddingBlock: 0.25,
    // One 20 px line along the window's bottom, never a second: an item too wide folds its own content (the AI accounts'
    // chips into a "+N" chip) instead of wrapping the bar over the work area. Its popovers live in the top layer, so
    // nothing here clips them.
    flexWrap: 'nowrap',
    minWidth: 0,
    overflowX: 'clip',
    backgroundColor: 'bg-sidebar',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
    // DSH's bar: one 20 px line of quiet items under a mouse (each item sets its own height), so the bar is 25 px tall.
    // It holds that line while its items load or draw nothing, so a thread switch never moves the work area (r21).
    minHeight: '20px',
    // A narrow bar shrinks its items: each one clips inside its own box, never drawing over its neighbour (as "Keeping
    // awake" did over "Update" on a 390 px phone). An item that draws nothing keeps its zero width.
    '& > [data-ui-region] > [data-ui-item]': { overflow: 'hidden' },
    // An item that folds its own content (the AI accounts' chips into a "+N" chip) gives its room first, so its
    // neighbours keep theirs; 40 px keep its "+N" whole.
    '& > [data-ui-region] > [data-ui-item]:has([data-gives-way])': { flexShrink: 1000, minWidth: '40px' },
    // A plugin's status control is a target like the shell's own: 44 px wherever the pointer is a finger.
    touch: { '& :is(button, a, [role="button"])': { minWidth: 'tap', minHeight: 'tap' } },
    // A phone drops whole items instead of cutting words ("Keeping awak"): the plugins' items wrap inside one 44 px line
    // whose overflow is hidden, so the last in the person's order (the lowest priority) goes first, and the menu at the
    // bar's end still lists it. VS Code's and Android's status bars hide the items that do not fit, never half of one.
    // A phone draws the bar on its More sheet: every item shows, wrapping onto as many 44 px lines as it needs.
    phone: {
      flexWrap: 'wrap',
      borderTopWidth: '1px',
      '& :is(button, a, [role="button"])': { minWidth: 'tap', minHeight: 'tap' },
      '& > [data-ui-region]': { display: 'flex', flexWrap: 'wrap', flex: '1 1 100%', minWidth: 0 },
      // An item wider than the sheet wraps its own content instead of being cut at the edge (the AI accounts' chips).
      '& > [data-ui-region] > [data-ui-item]': { flexShrink: 0, maxWidth: '100%', minHeight: 'tap' },
      // The phone keeps every item as it is, the one that folds its own content included: the sheet wraps instead.
      '& > [data-ui-region] > [data-ui-item]:has([data-gives-way])': { flexShrink: 0, minWidth: 0 },
    },
  }),
  // The status bar's items popover: a quiet 20 px icon at the bar's end.
  statusMenuButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    marginLeft: 'auto',
    // The bar's own control keeps its 20 px: a wide item gives room, never the menu at the bar's end.
    flex: 'none',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > span': { width: '12px', height: '12px' },
  }),
  sidebarSlot: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, paddingInline: 1, paddingBlock: 1 }),
  landing: css.class({ display: 'flex', flexDirection: 'column', minHeight: 0, marginBottom: 2 }),
  /** The open composer popover's island: out of the row's flow, so opening it adds no gap and moves nothing (owner round 17). */
  pickerIsland: css.class({ position: 'absolute', width: 0, height: 0 }),
  /** A view drawn on the shared panel page (`@notrecode/web-plugin/panel`) owns its inset, so the host adds none. */
  panelPadding: css.class({
    boxSizing: 'border-box',
    height: '100%',
    overflowY: 'auto',
    padding: 3,
    phone: { padding: 2 },
    '&:has([data-panel-page])': { padding: 0 },
  }),
}

type ButtonVariant = 'icon' | 'iconHeader' | 'ghost' | 'secondary'

/**
 * `Button.view` on Effect UI: the glyph, then the label; an icon button keeps its label as its accessible name only.
 * A button with an id is keyed on it: a plugin that turns on adds a sibling before it, and an unkeyed row hands the
 * focused button's node to the newcomer, so a dialog giving the focus back landed on Notifications instead of Settings.
 */
const shellButton = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string
    readonly icon?: keyof typeof iconMasks | undefined
    /** A glyph already resolved to its mask class (a plugin item's `icon`), in place of `icon`. */
    readonly mask?: string | undefined
    readonly variant: ButtonVariant
    /** What its press sends, or a handler for the click's own payload (its ⌘/Ctrl, for a second tab). */
    readonly onClick: View.Handler<M, Html.PointerPayload>
    readonly id?: string
    readonly className?: string
    /** Drawn after the label: a launcher's count pill. */
    readonly badge?: View.Content<M> | undefined
  },
) => {
  const mask = options.mask ?? (options.icon === undefined ? undefined : iconMasks[options.icon])
  return (options.id === undefined ? h.button : h.button.key(options.id))
    .attr('type', 'button')
    .attr('id', options.id)
    .attr('aria-label', options.variant === 'icon' || options.variant === 'iconHeader' ? options.label : undefined)
    .class(classes(buttonClasses[options.variant], options.className ?? ''))
    .on('click', options.onClick)
    .children(...(mask === undefined ? [] : [h.span.attr('aria-hidden', 'true').children(h.span.class(mask))]), options.label, options.badge ?? null)
}

const ThemeSwitchChild = pagePart('ThemeSwitch', () => import('../views/theme-component.ts').then(module => module.ThemeSwitch))

/** The button is the host's only child, so the rail and the menu lay it out as their own row. */
const switchHost = css.class({ display: 'contents' })
/** The rail's square (`squareHeader`, 30 px), held while the lazy switch loads, so the rail's foot does not grow under it. */
const railSwitchHost = css.class({ display: 'flex', flexDirection: 'column', alignItems: 'stretch', minHeight: '30px' })

/**
 * The theme switch (`theme-component.ts`), keyed on `compact` because its props are read at mount; the shell keeps the
 * choice and publishes what it paints on the switch's facts channel.
 */
const themeSwitch = <M>(h: Html.H<M>, model: ShellModel, options: { readonly compact: boolean; readonly wrap: (message: ShellMessage) => M }) => {
  themeFacts.publish({ mode: model.theme.shown.mode, saving: model.theme.saving, notice: model.theme.notice })
  const key = `theme-switch-island:${String(options.compact)}`
  return h.div
    .key(key)
    .class(options.compact ? railSwitchHost : switchHost)
    .children(
      ThemeSwitchChild(h, {
        key,
        props: { compact: options.compact },
        onEmit: event => options.wrap(ShellMessage.GotThemeMessage({ message: ThemeMessage.Chose({ mode: event.mode }) })),
      }),
    )
}

/** A plugin's command item, as the registry holds it (`SlotItem.command`): its words, its glyph and the command it runs. */
export interface CommandItem {
  readonly id: string
  readonly title?: string | undefined
  /** The glyph's mask class, resolved from the contribution's `icon`. */
  readonly icon?: string | undefined
  readonly command: { readonly command: string; readonly input: Readonly<Record<string, Schema.Json>> }
}

type FootH = Html.H<ShellMessage>

/**
 * One control of the rail's foot, the shell's or a plugin's command item: DSH's 30 px square (owner round 4) with its
 * tip beside the rail (`compact`), or a worded row of the phone's menu (`title` names it there). A finger still gets
 * 44 px. Its `title` is its words and its tip, unless `tip` says more; a worded row draws a tip only for more. The press runs the control's page command (golden
 * rule 12), so a click, a palette row and an agent's `page.*` tool take one path.
 */
const commandButton = (
  h: FootH,
  item: CommandItem,
  options: {
    readonly compact: boolean
    readonly tip?: string
    readonly badge?: BadgeCount | undefined
    readonly press?: (click: Html.PointerPayload) => ShellMessage
  },
) => {
  const label = item.title ?? item.id
  const plain = typeof item.command.input === 'object' && item.command.input !== null && Object.keys(item.command.input).length === 0
  const keys = keyed(options.tip ?? label, plain ? item.command.command : undefined)
  const tip = keys.tip
  const badge = options.badge
  const pressed = ShellMessage.PressedCommand({ command: { id: item.command.command, input: item.command.input } })
  const button = shellButton(h, {
    label,
    mask: item.icon,
    variant: options.compact ? 'iconHeader' : 'ghost',
    onClick: options.press === undefined ? pressed : (click: Html.PointerPayload) => options.press?.(click) ?? pressed,
    id: item.id,
    className: options.compact ? shellStyles.railButton : shellStyles.settingsButton,
    badge:
      badge === undefined
        ? undefined
        : h.span
            .class(classes(CountBadge.pill, options.compact ? shellStyles.railButtonBadge : shellStyles.menuButtonBadge))
            .attr('data-badge', item.id)
            .attr('data-tone', badge.tone)
            .children(CountBadge.text(badge.count)),
  })
  // An icon button is named by its label alone, so its name carries the count the pill shows.
  if (options.compact)
    return button
      .attr('aria-label', badge === undefined ? label : `${label}, ${badge.count} waiting`)
      .attr('aria-keyshortcuts', keys.aria)
      .attr('data-tip', tip)
      .attr('data-tip-side', 'right')
  // A worded row says its label already: only a tip that says more is drawn.
  const named = button.attr('aria-keyshortcuts', keys.aria)
  return tip === label ? named : named.attr('data-tip', tip)
}

const noInput = {}

/**
 * The shell's own items of the rail's foot (`shell.rail-foot`, `regions.ts`), by core id: Install while the browser offers
 * it, the theme switch, Settings and the connection dot. The plugins' launchers (Board, Notifications, Pair WebMCP) are
 * their own command items between them. The left rail's foot on a wide screen (`compact`), the phone's menu otherwise.
 */
const footControls = (h: FootH, model: ShellModel, options: { readonly compact: boolean }) => ({
  'core:install': () =>
    model.installable
      ? commandButton(
          h,
          { id: 'install-app', title: 'Install', icon: iconMasks.install, command: { command: 'page.app.install', input: noInput } },
          { ...options, tip: 'Install NOTREcode as an app' },
        )
      : null,
  'core:theme': () => themeSwitch(h, model, { compact: options.compact, wrap: identity }),
  'core:settings': () =>
    commandButton(
      h,
      { id: 'open-settings', title: 'Settings', icon: iconMasks.settings, command: { command: 'page.settings.open', input: noInput } },
      {
        ...options,
        // ⌘/Ctrl-click opens Settings in a tab of its own in the main area, a Settings the sidebar shows staying there.
        press: click =>
          ShellMessage.PressedCommand({ command: { id: pageCommandId(click.meta || click.ctrl ? 'settings.tab' : 'settings.open'), input: noInput } }),
      },
    )
      // Where it opens (`web.settingsOpensIn`): a dialog over the page is a popup, a tab is not.
      .attr('aria-haspopup', model.settingsOpensIn === 'overlay' ? 'dialog' : undefined)
      .attr('aria-expanded', model.settingsOpensIn === 'overlay' ? String(model.settings.isOpen) : undefined)
      // The first press loads the dialog's code before it draws: the control says it is on its way.
      .attr('aria-busy', model.settingsOpening ? 'true' : undefined)
      .attr('data-opens-in', model.settingsOpensIn),
  // The dot is the readiness hook (`#connection[data-status]`) and a glance, not an announcement: the status strip
  // under the panel header is the one place that says it in words (WW6).
  'core:connection': () =>
    h.span
      .attr('id', 'connection')
      .class(connectionDot(model.status))
      .attr('data-status', model.status)
      .attr('data-tip', `Connection ${model.status}`)
      .attr('aria-hidden', 'true'),
})

/** The shell's own controls, drawn by its view, the drawer and the Settings dialog. */
const topStyles = {
  bar: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, width: '100%' }),
  // Folded, the head's group opens the stage's strip: a row of its own, flush with the rail's right edge, then an 8 px
  // breath so the palette icon never reads as the first tab's icon (Opus r-y3).
  lead: css.class({ display: 'flex', alignItems: 'center', flex: '0 0 auto', gap: 0.25, marginRight: 1 }),
  spacer: css.class({ flex: 1 }),
  items: css.class({ display: 'contents' }),
  // The app's name right after the toggle, whatever rank its region gives it (t3code's sidebar head: toggle, then the
  // name in 14 px medium, its second half muted). The toggle stands first, the name second, the spacer then pushes the
  // group's buttons to the right.
  toggle: css.class({ order: -2 }),
  name: css.class({
    order: -1,
    display: 'inline-flex',
    alignItems: 'baseline',
    minWidth: 0,
    paddingInline: 0.5,
    fontSize: 'sm',
    fontWeight: 'medium',
    color: 'fg',
    whiteSpace: 'nowrap',
    $raw: { letterSpacing: '-0.01em' },
  }),
  nameRest: css.class({ color: 'fg-muted' }),
}

/** One of the sidebar head's icon buttons: its words are its accessible name and DSH's tip under it. */
const topButton = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string
    readonly label: string
    readonly icon: keyof typeof iconMasks
    readonly onClick: M
    readonly command?: string
    readonly extra?: string
  },
) => {
  const keys = keyed(options.label, options.command)
  return h.button
    .key(options.id)
    .attr('type', 'button')
    .attr('id', options.id)
    .attr('aria-label', options.label)
    .attr('aria-keyshortcuts', keys.aria)
    .attr('data-tip', keys.tip)
    .attr('data-tip-side', 'bottom')
    .class(options.extra === undefined ? buttonClasses.iconHeader : classes(buttonClasses.iconHeader, options.extra))
    .on('click', options.onClick)
    .children(h.span.class(iconMasks[options.icon]).attr('aria-hidden', 'true'))
}

/**
 * DSH's sidebar head (owner round 4, r4-img5): Hide or Show the sidebar at the left; Back, Forward and the history list,
 * New thread and the command palette at the right, aligned with the open column's edge. Folded, the rail keeps only
 * Show and the group opens the stage's tab strip, so the tabs start right after a compact group instead of a whole
 * sidebar's width into the page (owner r-y3). Each button is a page command (`history.back`, `history.forward`,
 * `thread.new`, `palette.open`), as a key or the palette runs it; the chevron between them opens the places the page
 * walked (`history-menu.ts`), in the order the arrows step them.
 */
const sidebarTopItems = (h: Html.H<ShellMessage>, options: { readonly historyMenu: boolean }) =>
  ({
    'core:name': () =>
      h.span.key('sidebar-name').class(topStyles.name).attr('data-sidebar-name', '').children('NOTRE', h.span.class(topStyles.nameRest).children('code')),
    'core:history': () =>
      h.span.class(topStyles.items).children(
        topButton(h, {
          id: 'history-back',
          label: 'Back',
          icon: 'arrowLeft',
          onClick: ShellMessage.PaletteCommandRan({ command: { id: 'page.history.back', input: {} } }),
        }),
        topButton(h, {
          id: 'history-forward',
          label: 'Forward',
          icon: 'arrowRight',
          onClick: ShellMessage.PaletteCommandRan({ command: { id: 'page.history.forward', input: {} } }),
        }),
        // DSH's history dropdown: the places this page showed, newest first, a press going back to one. The list is drawn
        // open (or not) by the shell, beside this row.
        topButton(h, {
          id: 'history-menu',
          label: 'Recent places',
          icon: 'chevronDown',
          onClick: ShellMessage.ToggledHistoryMenu({ open: !options.historyMenu }),
        })
          .attr('aria-haspopup', 'menu')
          .attr('aria-expanded', String(options.historyMenu)),
      ),
    'core:new-thread': () =>
      viewer.guest()
        ? null
        : topButton(h, {
            id: 'sidebar-new-thread',
            label: 'New thread',
            icon: 'compose',
            onClick: ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } }),
            command: pageCommandId('thread.new'),
          }),
    'core:palette': () =>
      topButton(h, {
        id: 'sidebar-palette',
        label: 'Command palette',
        icon: 'command',
        onClick: ShellMessage.OpenedPalette({ from: '' }),
        command: pageCommandId('palette.open'),
      }),
  }) satisfies Readonly<Record<string, () => View.Content<ShellMessage, KernelClient> | null>>

/**
 * The head itself: the toggle, then `actions`, the `shell.sidebar-top` region the shell draws from
 * `sidebarTopItems` (so a layout or a pack hides any of them), then the history list.
 */
const sidebarTop = (
  h: Html.H<ShellMessage>,
  options: {
    readonly collapsed: boolean
    readonly toggle: ShellMessage
    readonly actions: View.Content<ShellMessage, KernelClient>
    readonly menu: HistoryMenuNode
  },
): DockHeads<ShellMessage, KernelClient> => {
  const toggle = topButton(h, {
    id: 'sidebar-toggle',
    label: options.collapsed ? 'Show the sidebar' : 'Hide the sidebar',
    icon: 'sidebar',
    onClick: options.toggle,
    extra: topStyles.toggle,
  }).attr('aria-expanded', String(!options.collapsed))
  const group = [options.actions, options.menu]
  return options.collapsed
    ? {
        bar: h.div.class(topStyles.bar).attr('data-sidebar-top', '').children(toggle),
        lead: h.div
          .class(topStyles.lead)
          .attr('data-sidebar-lead', '')
          .children(...group),
      }
    : {
        bar: h.div
          .class(topStyles.bar)
          .attr('data-sidebar-top', '')
          .children(toggle, h.span.class(topStyles.spacer), ...group),
      }
}

const panelToggleStyles = { wide: css.class({ phone: { display: 'none' } }), mirrored: css.class({ transform: 'scaleX(-1)' }) }

/**
 * DSH's right-panel toggle at the end of the main view's top bar (owner round 4, r4-img8): it shows and hides the right
 * sidebar only, as VS Code's secondary side bar toggle leaves editor groups alone; a split or a floating window on the
 * right is the main area's (owner round 33 #8). With nothing docked there it is not drawn (a dead button read as
 * "split"); a panel moved there brings it back.
 */
const panelToggle = <M>(h: Html.H<M>, options: { readonly open: boolean; readonly empty: boolean; readonly toggle: M }) =>
  options.empty
    ? null
    : h.button
        .attr('type', 'button')
        .attr('id', scopedId('right-panel-toggle'))
        .attr('aria-label', options.open ? 'Hide the right sidebar' : 'Show the right sidebar')
        .attr('aria-pressed', String(options.open))
        .attr('data-tip', options.open ? 'Hide the right sidebar (Ctrl+Alt+Shift+B)' : 'Show the right sidebar (Ctrl+Alt+Shift+B)')
        .attr('data-tip-side', 'bottom')
        .class(classes(buttonClasses.iconHeader, panelToggleStyles.wide))
        .on('click', options.toggle)
        .children(h.span.class(classes(iconMasks.sidebar, panelToggleStyles.mirrored)).attr('aria-hidden', 'true'))

/** DSH's ⋯ in the thread's top bar: the thread tab's own menu (`tab-menu.ts`), hanging from this button. */
const threadMenuButton = <M>(h: Html.H<M>, options: { readonly id: string; readonly open: boolean; readonly toggle: M }) =>
  h.button
    .attr('type', 'button')
    .attr('id', options.id)
    .attr('aria-label', 'Thread actions')
    .attr('aria-haspopup', 'menu')
    .attr('aria-expanded', String(options.open))
    .attr('data-tip', 'Thread actions')
    .attr('data-tip-side', 'bottom')
    .class(buttonClasses.iconHeader)
    .on('click', options.toggle)
    .children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true'))

export class ShellChrome {
  static readonly threadMenuButton = threadMenuButton
  static readonly panelToggle = panelToggle
  static readonly sidebarTop = sidebarTop
  static readonly sidebarTopItems = sidebarTopItems
  static readonly button = shellButton
  static readonly footControls = footControls
  static readonly commandButton = commandButton
}
