import { Component, Mount, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { viewer } from '@notrecode/web-plugin/viewer'
import { classes, srOnly } from '@notrecode/web-plugin/design'
import type { BadgeCount } from '@notrecode/docklayout/ui/view'
import { css } from '@notrecode/design/css'
import { Effect, Option, Schema, Stream } from 'effect'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { anglesFor, offsetsFor, quickActionItems, repeatActionOf, type QuickActionCommand } from './quick-actions.ts'
import type { KernelClient } from '../kernel-client.ts'
import type { CommandItem } from './chrome.ts'
import { PhonePlaces, resolvePhonePlaces, type PhonePlaceView } from './phone-places.ts'
import { ShellMessage, type ShellModel } from './shell-model.ts'

/**
 * The phone's bottom bar (research/mobile-nav-2026-12-15.md): Threads, Inbox, Search and More, the shape
 * Slack's, Linear's and GitHub's phone apps share, and New as a round button over it. Its places are the items of
 * `shell.phone-bar`: the shell's own and the command items plugins declare (PRs), each hidden or moved in Settings ›
 * Page regions, as Slack and Linear let a person choose theirs. More always ends the bar: it leads to everything a person
 * took off it. Threads, Inbox and a plugin's panel are places (`aria-current`); the rest are actions.
 *
 * `web.phoneBar` replaces that bar as a whole (zen mode does): the places it names, in its order, each drawn by its panel
 * kind's own title, icon and badge, with New as an ordinary item when it names it. Its `hides` works on both.
 */
const styles = {
  bar: css.class({
    display: 'none',
    phone: {
      position: 'relative',
      display: 'grid',
      gridAutoFlow: 'column',
      gridAutoColumns: 'minmax(0, 1fr)',
      alignItems: 'stretch',
      // The bar reaches the screen's edge through the shell's own bottom inset, and keeps of it only what clears the home
      // indicator (its top is 13 px up): the whole inset under the labels read as an empty band.
      $raw: {
        marginBottom: 'calc(-1 * env(safe-area-inset-bottom, 0px))',
        paddingBottom: 'max(0px, calc(env(safe-area-inset-bottom, 0px) - 18px))',
        // Named for what floats over the page: follow mode's tag stands on the bar, not over its places (`follow-frame.ts`).
        anchorName: '--notre-phone-nav',
      },
      // A home-screen window shorter than the screen already ends above the home indicator (`theme-boot.js`).
      ':root[data-ios-short] &': { marginBottom: 0, paddingBottom: 0 },
      // Over the keyboard, on a new page, there is no home indicator to clear.
      ':root[data-keyboard] &': { marginBottom: 0, paddingBottom: 0 },
      backgroundColor: 'bg-sidebar',
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
      gridTemplateRows: '56px',
      transitionProperty: 'grid-template-rows',
      // It returns at once and leaves slowly: the state it goes to sets the time.
      transitionDuration: 'fast',
      transitionTimingFunction: 'drawer',
      '& > *': { transitionProperty: 'opacity, visibility', transitionDuration: 'fast', transitionTimingFunction: 'drawer' },
      // `hides: 'scroll'` (`PhoneBarScroll`): the bar folds to a strip that holds its handle, and the page takes the room.
      // The places leave the tab order with it; the handle is the one stop left.
      '&[data-hidden]': { gridTemplateRows: '32px', transitionDuration: 'slow', '& > *': { transitionDuration: 'slow' } },
      '&[data-hidden] > :not([data-phone-bar-show])': { opacity: 0, visibility: 'hidden', overflow: 'clip' },
      '&[data-hidden] > [data-phone-bar-show]': { opacity: 1, visibility: 'visible' },
      // On an open thread with `hides: 'scroll'` (`data-phone-bar-over`): the layout row is the folded 32 px bar in
      // both states, so the thread's scroller never resizes. The open bar draws its 56 px 24 px over the page, and a
      // fold clips that top 24 px away (its hairline rides down on the same timing) instead of shrinking the row.
      '&[data-phone-bar-over]': {
        height: '32px',
        alignContent: 'end',
        transitionProperty: 'none',
        backgroundColor: 'transparent',
        borderTopColor: 'transparent',
      },
      // The surface is the open bar's 56 px (plus its hairline) drawn 24 px above the folded 32 px box.
      '&[data-phone-bar-over]::before': {
        content: '""',
        position: 'absolute',
        top: '-25px',
        right: 0,
        bottom: 0,
        left: 0,
        backgroundColor: 'bg-sidebar',
        clipPath: 'inset(0 0 0 0)',
        transitionProperty: 'clip-path',
        transitionDuration: 'fast',
        transitionTimingFunction: 'drawer',
        pointerEvents: 'none',
      },
      '&[data-phone-bar-over]::after': {
        content: '""',
        position: 'absolute',
        top: '-25px',
        right: 0,
        left: 0,
        height: '1px',
        backgroundColor: 'border',
        transform: 'translateY(0)',
        transitionProperty: 'transform',
        transitionDuration: 'fast',
        transitionTimingFunction: 'drawer',
        pointerEvents: 'none',
      },
      '&[data-phone-bar-over][data-hidden]': { gridTemplateRows: '56px' },
      '&[data-phone-bar-over][data-hidden]::before': { clipPath: 'inset(24px 0 0 0)', transitionDuration: 'slow' },
      '&[data-phone-bar-over][data-hidden]::after': { transform: 'translateY(24px)', transitionDuration: 'slow' },
      '@media (prefers-reduced-motion: reduce)': {
        transitionProperty: 'none',
        '& > *': { transitionProperty: 'none' },
        '&::before, &::after': { transitionProperty: 'none' },
      },
      // The software keyboard takes the bottom of the screen while a field has the caret: the bar steps aside so the
      // composer keeps its room (Slack, Linear). It stays aside while the focus moves on inside the thread (the field's
      // form's Send or Add button): a bar coming back on that blur would move the button from under the press. The
      // thread's other controls keep the caret in the draft on a press (`composerHold`), for the same reason.
      // A focused field without a keyboard (`data-keyboard-down`, `theme-boot.js`) takes no room: New focuses its composer and
      // a phone often raises no keyboard for it (or closes it with the caret left), so a bar gone on the focus alone stayed
      // away until a reload.
      // A new page keeps a bar that holds New: its composer starts with the caret, so the bar would never be seen there.
      ':root:not([data-keyboard-down]) body:not(:has(#phone-nav[data-new-page])):has(#thread-view :is(textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"]), form button):focus) &':
        {
          display: 'none',
        },
      // The Search screen's field takes the same room from the keyboard: the bar steps aside for it too.
      ':root:not([data-keyboard-down]) body:has(#search-screen :is(textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"])):focus) &':
        {
          display: 'none',
        },
      // A panel that brings its own bar along the bottom (`data-panel-bottom-bar`, as a `nav`) covers the phone's bar
      // while `web.phoneBar` is set: the app's bar steps aside while its keys show, and returns when the panel closes.
      // Only a bar that has content counts, so a panel whose own phone bar setting is empty keeps the configured bar.
      'body:has(nav[data-panel-bottom-bar]:not(:empty)) &': {
        '&[data-phone-bar-set]': { display: 'none' },
      },
    },
  }),
  item: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 0.25,
    minWidth: 0,
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    cursor: 'pointer',
    touchAction: 'manipulation',
    userSelect: 'none',
    // The place you are on reads at a glance: the accent and a heavier label, as GitHub's and Slack's bars mark it.
    '&[aria-current="page"], &[aria-expanded="true"]': { color: 'accent', fontWeight: 'semibold' },
    '&:active': { backgroundColor: 'bg-active' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  // The folded bar's handle, a sheet's grabber: the whole strip is its target, and the composer's margin over it makes 44 px.
  handle: css.class({
    position: 'absolute',
    top: '-12px',
    right: 0,
    bottom: 0,
    left: 0,
    minHeight: 'tap',
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    cursor: 'pointer',
    touchAction: 'manipulation',
    opacity: 0,
    visibility: 'hidden',
    '&::before': {
      content: '""',
      position: 'absolute',
      top: '26px',
      left: '50%',
      width: '40px',
      height: '4px',
      borderRadius: 'full',
      backgroundColor: 'fg-muted',
      transform: 'translateX(-50%)',
    },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  // 24 px marks, as iOS's and Android's bars draw them: the 16 px of a desktop row read as small at arm's length.
  icon: css.class({ position: 'relative', display: 'inline-flex', fontSize: 'xl', '& > span:first-child': { width: '24px', height: '24px' } }),
  label: css.class({ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  badge: css.class({ position: 'absolute', top: '-8px', left: '15px' }),
  // New floats over the page's bottom right, above the bar, as Gmail's and Slack's compose buttons do (visual council
  // round 4): the bar keeps its four places and the thumb finds New where it rests.
  fab: css.class({
    position: 'absolute',
    right: '16px',
    bottom: '100%',
    marginBottom: 2,
    zIndex: 11,
    // The hold-and-slide fan owns the finger: no pan and no text selection while it is held.
    touchAction: 'none',
    userSelect: 'none',
    display: 'grid',
    placeItems: 'center',
    width: '56px',
    height: '56px',
    padding: 0,
    border: 'none',
    borderRadius: 'full',
    backgroundColor: 'accent',
    color: 'bg',
    boxShadow: 'popover',
    cursor: 'pointer',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    '& > span:first-child': { width: '24px', height: '24px' },
    '&:active': { transform: 'scale(0.94)' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    // A panel with its own bar along the bottom (`data-panel-bottom-bar`: the code viewer's keys) owns that corner:
    // New would cover its last keys, and the bar's Threads place still opens one.
    'body:has([data-panel-bottom-bar]) &': { display: 'none' },
  }),
  monogram: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 'md',
    fontWeight: 'semibold',
    lineHeight: 1,
  }),
  scrim: css.class({ position: 'fixed', inset: 0, zIndex: 10, backgroundColor: 'backdrop' }),
  // A bar item holding New: its fan hangs from the item's own centre rather than the corner.
  newItem: css.class({ position: 'relative', display: 'flex', minWidth: 0, '& > button': { flex: 1, minWidth: 0 } }),
  menu: css.class({
    position: 'absolute',
    right: '16px',
    bottom: '100%',
    marginBottom: 2,
    zIndex: 11,
    width: '56px',
    height: '56px',
    padding: 0,
    listStyle: 'none',
    visibility: 'hidden',
    pointerEvents: 'none',
    transition: 'visibility 0s linear 120ms',
    '&[data-open="true"]': { visibility: 'visible', pointerEvents: 'auto', transition: 'visibility 0s linear 0s' },
  }),
  menuItem: css.class({ top: '50%', left: '50%', right: 'auto', bottom: 'auto', marginBottom: 0, transform: 'translate(-50%, -50%)' }),
  bubble: css.class({
    position: 'absolute',
    left: '50%',
    top: '50%',
    display: 'grid',
    placeItems: 'center',
    width: 'tap',
    height: 'tap',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'full',
    backgroundColor: 'bg-muted',
    color: 'fg',
    boxShadow: 'popover',
    cursor: 'pointer',
    touchAction: 'manipulation',
    opacity: 0,
    pointerEvents: 'none',
    transform: 'translate(-50%, -50%) scale(0.6)',
    transition: 'transform 120ms var(--notre-ease-out), opacity 120ms var(--notre-ease-out)',
    '& > span:first-child': { width: 'var(--qi, 20px)', height: 'var(--qi, 20px)' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '&[data-hovered="true"]': { backgroundColor: 'accent', borderColor: 'accent', color: 'accent-fg' },
    '&[aria-disabled="true"]': { cursor: 'default' },
    '[data-open="true"] &': {
      opacity: 'var(--qo, 1)',
      pointerEvents: 'auto',
      transform: 'translate(calc(-50% + var(--qx, 0px)), calc(-50% + var(--qy, 0px))) scale(var(--qs, 1))',
      transition: 'transform 150ms var(--notre-ease-out) var(--qd, 0ms), opacity 150ms var(--notre-ease-out) var(--qd, 0ms)',
    },
    // Once the finger moves over the fan, the open stagger is over: the hovered bubble grows at once.
    '[data-open="true"][data-hovering="true"] &': {
      opacity: 'var(--qo, 1)',
      transition: 'transform 100ms var(--notre-ease-out), opacity 100ms var(--notre-ease-out)',
    },
    '@media (prefers-reduced-motion: reduce)': {
      transform: 'translate(calc(-50% + var(--qx, 0px)), calc(-50% + var(--qy, 0px))) scale(var(--qs, 1))',
      transition: 'opacity 120ms var(--notre-ease-out)',
    },
  }),
  bubbleLabel: css.class({
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    paddingInline: 1.25,
    paddingBlock: 0.75,
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    fontSize: 'xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    pointerEvents: 'none',
    '[data-label-side="left"] &': { right: 'calc(100% + 8px)', top: '50%', transform: 'translateY(-50%)' },
    '[data-label-side="top"] &': { bottom: 'calc(100% + 8px)', left: '50%', transform: 'translateX(-50%)' },
    '[data-hovered="true"] > &, button:focus-visible > &': { width: 'auto', height: 'auto', overflow: 'visible', clipPath: 'none' },
  }),
  fabClose: css.class({
    animation: 'unturn 150ms var(--notre-ease-out)',
    '@media (prefers-reduced-motion: reduce)': { animation: 'none', transform: 'none' },
  }),
  edit: css.class({
    left: '50%',
    bottom: '100%',
    transform: 'translateX(-50%)',
    marginBottom: 1,
    paddingInline: 1,
    paddingBlock: 0.5,
    border: 'none',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    '&:focus': {
      width: 'auto',
      height: 'auto',
      overflow: 'visible',
      clipPath: 'none',
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: 'focus',
      outlineOffset: '2px',
    },
  }),
}

/** The kinds the bar's two places open: the threads plugin's list and the inbox plugin's panel. */
const kinds = { threads: 'threads', inbox: PhonePlaces.pendingInbox } as const
const threadKind = 'thread'
/** Settings, as a tab or over the page, is a form: the floating New would cover its fields and buttons, as Gmail's compose leaves its settings. */
const settingsKinds: ReadonlySet<string | undefined> = new Set(['settings', 'settings-section'])

/**
 * Whether the bar draws a place. Threads and Inbox come from plugins, and on the first frame their kinds are not
 * registered yet: both places are drawn from that frame on, and `known` decides once the plugins' UI loaded
 * (`rail-organize.ts` reads a kind's absence the same way). Their room is not reserved with a variable instead: a gap
 * where the button belongs would read as a broken bar, and the bar going from two places to four moved the page 0.0186.
 */
const showsPlace =
  (loaded: boolean, known: (kind: string) => boolean) =>
  (kind: string): boolean =>
    !loaded || known(kind)

const openPanel = (kind: string) => ShellMessage.PressedCommand({ command: { id: pageCommandId('panel.open'), input: { kind } } })

/** The arrows walk the fan's items (its bubbles, then the Edit item), and Escape closes it. */
const menuKeys =
  (index: number) =>
  ({ key }: Html.KeyPayload): ShellMessage | undefined => {
    if (key === 'ArrowRight' || key === 'ArrowDown') return ShellMessage.MovedQuickFocus({ index: index + 1 })
    if (key === 'ArrowLeft' || key === 'ArrowUp') return ShellMessage.MovedQuickFocus({ index: index - 1 })
    if (key === 'Escape') return ShellMessage.ClosedQuickActions()
    return undefined
  }

/**
 * The corner button: the action this device picked last, a press-and-hold fan of the bound actions (up to four, west
 * to north), and the keyboard menu that opens it (`ArrowUp`, the menu key, Shift+F10). With one bound action it is a
 * plain button. `surface: 'item'` draws the same control as an ordinary bar item (when `web.phoneBar` holds `new`).
 */
const quick = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  shellActions: { readonly loaded: () => { readonly actions: () => ReadonlyArray<QuickActionCommand> } | undefined },
  inbox: string | undefined,
  surface: 'fab' | 'item' = 'fab',
  current = false,
  iconName?: string | undefined,
) => {
  const { bound, last, open, hovered } = model.quickActions
  const commands = shellActions.loaded()?.actions()
  const items = quickActionItems(bound, commands, inbox !== undefined)
  if (items.length === 0) return null
  const count = items.length
  const more = count >= 2
  const repeated = repeatActionOf(bound, last, commands, inbox !== undefined)
  // Until the commands are here a press names the remembered one anyway: the update keeps it and runs it once it is.
  const pressed = repeated ?? (commands === undefined || !model.pluginsLoaded ? last : undefined)
  const shown = items.find(item => item.id === (repeated ?? last)) ?? items.find(item => item.id === last) ?? items[0]
  if (shown === undefined) return null
  const offsets = offsetsFor(count)
  const angles = anglesFor(count)
  const label = more ? `${shown.label}, hold for more` : shown.label
  const toggle = () =>
    open ? ShellMessage.ClosedQuickActions() : pressed === undefined ? undefined : ShellMessage.RanQuickAction({ action: pressed, repeat: true })
  const key = ({ key, shift }: Html.KeyPayload) =>
    more && (key === 'ArrowUp' || key === 'ContextMenu' || (key === 'F10' && shift)) ? ShellMessage.OpenedQuickActions({ from: 'key' }) : undefined
  const override = iconName !== undefined && isMask(iconName) ? iconMasks[iconName] : undefined
  const iconClass = override ?? (shown.icon === undefined ? styles.monogram : iconMasks[shown.icon])
  const monogram = override === undefined && shown.icon === undefined
  const icon = open
    ? h.span.attr('aria-hidden', 'true').class(classes(styles.fabClose, iconMasks.close))
    : monogram
      ? h.span.attr('aria-hidden', 'true').class(iconClass).children(shown.monogram)
      : h.span.attr('aria-hidden', 'true').class(iconClass)
  const button =
    surface === 'fab'
      ? h.button
          .key('phone-nav-new')
          .attr('type', 'button')
          .attr('id', 'phone-nav-new')
          .attr('aria-label', label)
          .attr('aria-haspopup', more ? 'menu' : undefined)
          .attr('aria-expanded', more ? String(open) : undefined)
          .attr('aria-disabled', pressed === undefined ? 'true' : undefined)
          .attr('data-quick-count', String(count))
          .attr('data-quick-actions', bound.join(' '))
          .attr('data-quick-last', last)
          .class(styles.fab)
          .on('click', toggle)
          .on('keydown', key, { preventDefault: true })
          .on('contextmenu', () => undefined, { preventDefault: 'always' })
          .children(icon)
      : h.button
          .key('phone-nav-new')
          .attr('type', 'button')
          .attr('id', 'phone-nav-new')
          .attr('data-phone-nav-item', 'phone-nav-new')
          .attr('aria-label', label)
          .attr('aria-current', current ? 'page' : undefined)
          .attr('aria-haspopup', more ? 'menu' : undefined)
          .attr('aria-expanded', more ? String(open) : undefined)
          .attr('aria-disabled', pressed === undefined ? 'true' : undefined)
          .attr('data-quick-count', String(count))
          .attr('data-quick-actions', bound.join(' '))
          .attr('data-quick-last', last)
          .class(styles.item)
          .on('click', toggle)
          .on('keydown', key, { preventDefault: true })
          .on('contextmenu', () => undefined, { preventDefault: 'always' })
          .children(h.span.class(styles.icon).attr('aria-hidden', 'true').children(icon), h.span.class(styles.label).children('New'))
  const menu =
    more &&
    h.div
      .key('phone-quick-menu')
      .attr('id', 'phone-quick-menu')
      .attr('role', 'menu')
      .attr('aria-label', 'Quick actions')
      .attr('data-open', String(open))
      .attr('data-hovering', String(hovered >= 0))
      .class(surface === 'fab' ? styles.menu : classes(styles.menu, styles.menuItem))
      .children(
        ...items.map((item, index) => {
          const offset = offsets[index] ?? { x: 0, y: 0 }
          const side = (angles[index] ?? 90) >= 135 ? 'left' : 'top'
          const disabled = !item.enabled
          const hot = hovered === index && !disabled
          return h.button
            .key(`phone-quick-${item.id}`)
            .attr('type', 'button')
            .attr('id', `phone-quick-${item.id}`)
            .attr('role', 'menuitem')
            .attr('data-quick-action', item.id)
            .attr('data-quick-index', String(index))
            .attr('data-hovered', String(hot))
            .attr('data-label-side', side)
            .attr('aria-disabled', disabled ? 'true' : undefined)
            .class(styles.bubble)
            .style({
              '--qx': `${offset.x}px`,
              '--qy': `${offset.y}px`,
              '--qd': `${index * 15}ms`,
              '--qs': hot ? '1.18' : '1',
              '--qi': hot ? '22px' : '20px',
              '--qo': disabled ? '0.4' : hovered >= 0 && hovered !== index ? '0.6' : '1',
            })
            .on('click', () => (disabled ? undefined : ShellMessage.RanQuickAction({ action: item.id })))
            .on('keydown', menuKeys(index), { preventDefault: true })
            .children(
              item.icon !== undefined
                ? h.span.class(iconMasks[item.icon]).attr('aria-hidden', 'true')
                : h.span.class(styles.monogram).attr('aria-hidden', 'true').children(item.monogram),
              h.span.class(classes(srOnly, styles.bubbleLabel)).children(item.label),
            )
        }),
        h.button
          .key('phone-quick-edit')
          .attr('type', 'button')
          .attr('role', 'menuitem')
          .attr('data-quick-index', String(count))
          .class(classes(srOnly, styles.edit))
          .on('click', ShellMessage.OpenedSettings())
          .on('keydown', menuKeys(count), { preventDefault: true })
          .children('Edit quick actions…'),
      )
  const scrim = more && open && h.div.key('phone-quick-scrim').class(styles.scrim).attr('aria-hidden', 'true').on('click', ShellMessage.ClosedQuickActions())
  return surface === 'fab'
    ? h.div.attr('data-phone-new', '').style({ display: 'contents' }).children(scrim, button, menu)
    : h.div.class(styles.newItem).children(scrim, button, menu)
}

const item = (
  h: Html.H<ShellMessage>,
  options: {
    readonly id: string
    readonly label: string
    /** The glyph's mask class (`iconMasks`), as a panel kind or a plugin's command item carries it. */
    readonly icon: string | undefined
    readonly onClick: ShellMessage
    readonly current?: boolean
    readonly badge?: BadgeCount | undefined
    /** The tone the place's declared badge draws instead of its read tone. */
    readonly tone?: string | undefined
  },
) => {
  const badge = options.badge !== undefined && options.badge.count > 0 ? options.badge : undefined
  return h.button
    .key(options.id)
    .attr('type', 'button')
    .attr('id', options.id)
    .class(styles.item)
    .attr('data-phone-nav-item', options.id)
    .attr('aria-current', options.current === true ? 'page' : undefined)
    .attr('aria-label', badge === undefined ? undefined : `${options.label}, ${badge.count} waiting`)
    .on('click', options.onClick)
    .children(
      h.span
        .class(styles.icon)
        .attr('aria-hidden', 'true')
        .children(
          h.span.class(options.icon),
          badge !== undefined &&
            h.span
              .class(CountBadge.pill, styles.badge)
              .attr('data-tone', options.tone ?? badge.tone)
              .children(CountBadge.text(badge.count)),
        ),
      h.span.class(styles.label).children(options.label),
    )
}

interface BarOptions {
  readonly inbox: string | undefined
  readonly known: (kind: string) => boolean
  readonly badge: (kind: string) => BadgeCount | undefined
  /** The kind of the panel on screen, which the shell reads from its layout. */
  readonly active: string | undefined
}

/** The kind marked as the place you are on: More stands for the sheet and Search for its screen while open, so nothing under them is marked too. */
const shownKind = (model: ShellModel, options: BarOptions) => (model.sidebarOpen || model.palette.open ? undefined : options.active)

/** The shell's own places, by core item id (`coreRegionItems`): one that has nothing to open here draws nothing. */
const places = (h: Html.H<ShellMessage>, model: ShellModel, options: BarOptions) => {
  const shown = shownKind(model, options)
  const place = showsPlace(model.pluginsLoaded, options.known)
  return {
    'core:threads': () =>
      place(kinds.threads)
        ? item(h, {
            id: 'phone-nav-threads',
            label: 'Threads',
            icon: iconMasks.threads,
            onClick: openPanel(kinds.threads),
            current: shown === kinds.threads,
          })
        : null,
    // The bell's place on a phone (M68), so only for a person who may read notifications: a guest's `@guest` ceiling
    // holds no `inbox.*` read, and its panel would only answer a refusal, as its rail draws no bell.
    'core:inbox': () =>
      !viewer.guest() && options.inbox !== undefined && place(options.inbox)
        ? item(h, {
            id: 'phone-nav-inbox',
            label: 'Inbox',
            icon: iconMasks.bell,
            onClick: openPanel(options.inbox),
            current: shown === options.inbox,
            badge: options.badge(options.inbox),
          })
        : null,
    // The Search screen leaves the bar pressable (`web.searchOpensIn: 'screen'`): a second press closes it.
    'core:search': () =>
      item(h, {
        id: 'phone-nav-search',
        label: 'Search',
        icon: iconMasks.search,
        onClick: model.palette.open ? ShellMessage.ClosedPalette() : ShellMessage.OpenedPalette({ from: '' }),
        current: model.palette.open && !model.sidebarOpen,
      }),
    'core:settings': () =>
      item(h, {
        id: 'phone-nav-settings',
        label: 'Settings',
        icon: iconMasks.settings,
        onClick: ShellMessage.PressedCommand({ command: { id: pageCommandId('settings.open'), input: {} } }),
      }),
  }
}

/** A plugin's place: its title under its glyph; a press runs its page command, and one that opens a panel is marked while it shows. */
const command = (h: Html.H<ShellMessage>, model: ShellModel, options: BarOptions & { readonly item: CommandItem; readonly kind: string | undefined }) => {
  const { kind } = options
  return item(h, {
    id: `phone-nav-${options.item.id}`,
    label: options.item.title ?? options.item.id,
    icon: options.item.icon,
    onClick: ShellMessage.PressedCommand({ command: { id: options.item.command.command, input: options.item.command.input } }),
    current: kind !== undefined && kind === shownKind(model, options),
    badge: kind === undefined ? undefined : options.badge(kind),
  })
}

/** `hides: 'scroll'` (`phone-bar-scroll.ts`), loaded once a bar that folds is drawn. */
const barScroll = pageCode(() => import('./phone-bar-scroll.ts'))
const PhoneBarScroll = Mount.makeStream('PhoneBarScroll', { args: { active: Schema.String } }, (nav: Element, _args, changes) =>
  Stream.callback<Component.Noop>(() => barScroll.pipe(Effect.flatMap(module => module.PhoneBarScroll.follow(nav, changes)))),
)

const view = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  options: {
    /** The declared bar's places, drawn through their slot (`shell.phone-bar`). */
    readonly places: View.Content<ShellMessage, KernelClient>
    readonly inbox: string | undefined
    readonly known: (kind: string) => boolean
    /** A registered kind as the registry draws it: the person's name for it and its icon mask. */
    readonly kind: (kind: string) => { readonly title: string; readonly icon?: string | undefined } | undefined
    readonly badge: (kind: string) => BadgeCount | undefined
    /** The kind of the panel on screen, which the shell reads from its layout. */
    readonly active: string | undefined
    /** The panel on screen is a new page: a thread nothing was sent in yet. */
    readonly newPage: boolean
    /** The shell actions' chunk: a `page.<name>` quick action resolves against the actions it holds. */
    readonly shellActions: { readonly loaded: () => { readonly actions: () => ReadonlyArray<QuickActionCommand> } | undefined }
  },
) => {
  const bar = Option.getOrUndefined(model.phoneBar)
  const guest = viewer.guest()
  const chosen = resolvePhonePlaces(bar, { known: options.known, inbox: options.inbox, guest })
  const holdsNew = chosen.some(place => place.type === 'new')
  // Only a bar with New among its items has a place for the page; the corner button draws none on a thread.
  const onNewPage = options.newPage && holdsNew
  const hidesScroll = bar?.hides === 'scroll'
  // The floating phone look draws the declared bar as a dock; a bar set by `web.phoneBar`, or one that folds, keeps its shape.
  const docked = model.phoneLook && chosen.length === 0 && !hidesScroll
  // A folding bar on an open thread keeps the folded strip's place in the layout and draws over the page while open
  // (`styles.bar`, `data-phone-bar-over`): a new page keeps the bar it had, as does every other view.
  const overPage = hidesScroll && options.active === threadKind && !options.newPage
  // More stands for the sheet and Search for its screen while they are open, so the place under them is not marked too.
  const shown = model.sidebarOpen || model.palette.open ? undefined : options.active
  const isCurrent = (place: PhonePlaceView): boolean => {
    if (model.sidebarOpen) return false
    if (place.type === 'search') return model.palette.open
    if (place.type === 'new') return onNewPage && !model.palette.open
    if (place.panel === undefined || onNewPage) return false
    return shown === place.panel || (shown !== undefined && place.current.includes(shown))
  }
  const badgeOfPlace = (place: PhonePlaceView) => (place.badge === undefined ? undefined : options.badge(place.badge))
  /** The icon a place draws: its `icons[place]` name when the set knows it, else the place's own icon. */
  const maskOfPlace = (place: PhonePlaceView, fallback: string) => (place.icon !== undefined && isMask(place.icon) ? iconMasks[place.icon] : fallback)
  // `open-sidebar`: the control the sheet gives the focus back to when it closes (`ClosedSidebar`).
  const more = (drawn: { readonly icon: string; readonly badge?: BadgeCount | undefined; readonly tone?: string | undefined }) =>
    item(h, { id: 'open-sidebar', label: 'More', onClick: ShellMessage.ToggledSidebar(), ...drawn })
      .attr('aria-haspopup', 'dialog')
      .attr('aria-expanded', String(model.sidebarOpen))
      .attr('aria-controls', 'sidebar')
  const draw = (place: PhonePlaceView) => {
    switch (place.type) {
      case 'new':
        return quick(h, model, options.shellActions, options.inbox, 'item', isCurrent(place), place.icon)
      case 'inbox':
        return item(h, {
          id: place.id,
          label: 'Inbox',
          icon: maskOfPlace(place, iconMasks.bell),
          onClick: openPanel(place.panel ?? kinds.inbox),
          current: isCurrent(place),
          badge: badgeOfPlace(place),
          tone: place.tone,
        })
      case 'search':
        return item(h, {
          id: place.id,
          label: 'Search',
          icon: maskOfPlace(place, iconMasks.search),
          onClick: model.palette.open ? ShellMessage.ClosedPalette() : ShellMessage.OpenedPalette({ from: place.id }),
          current: isCurrent(place),
          badge: badgeOfPlace(place),
          tone: place.tone,
        })
      case 'more':
        return more({ icon: maskOfPlace(place, iconMasks.dots), badge: badgeOfPlace(place), tone: place.tone })
      case 'panel': {
        const kindId = place.panel ?? place.place
        const kind = options.kind(kindId)
        return item(h, {
          id: place.id,
          label: kind?.title ?? kindId,
          icon: maskOfPlace(place, kind?.icon ?? iconMasks.tab),
          onClick: openPanel(kindId),
          current: isCurrent(place),
          badge: badgeOfPlace(place),
          tone: place.tone,
        })
      }
    }
  }
  const nav = h.nav
    .attr('id', 'phone-nav')
    .class(styles.bar)
    .attr('aria-label', 'App')
    .attr('data-phone-dock', docked ? '' : undefined)
    .attr('data-phone-bar-set', chosen.length === 0 ? undefined : '')
    .attr('data-phone-bar-hides', hidesScroll ? 'scroll' : undefined)
    .attr('data-phone-bar-over', overPage ? '' : undefined)
    .attr('data-new-page', onNewPage ? '' : undefined)
    .children(
      ...(docked
        ? [h.div.attr('data-phone-dock-places', '').children(options.places, more({ icon: iconMasks.dots }))]
        : chosen.length === 0
          ? [options.places]
          : chosen.map(place => draw(place))),
      // A thread's page has its own composer and Settings is a form: the floating New draws over the lists and views
      // only. A bar that holds New itself draws it as an ordinary item and no corner button.
      !guest &&
        options.active !== threadKind &&
        !settingsKinds.has(options.active) &&
        !model.settings.isOpen &&
        !holdsNew &&
        quick(h, model, options.shellActions, options.inbox, 'fab', false, bar?.icons?.new),
      chosen.length === 0 && !docked && more({ icon: iconMasks.dots }),
      hidesScroll &&
        h.button
          .key('phone-nav-show')
          .attr('type', 'button')
          .attr('id', 'phone-nav-show')
          .attr('data-phone-bar-show', '')
          .attr('aria-label', 'Show the bar')
          .class(styles.handle),
    )
  return hidesScroll ? nav.onMount(PhoneBarScroll({ active: options.active ?? '' })) : nav
}

export class PhoneNav {
  static readonly view = view
  static readonly places = places
  static readonly command = command
  static readonly kinds = kinds
  static readonly showsPlace = showsPlace
}
