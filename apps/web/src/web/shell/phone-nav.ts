import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { viewer } from '@notrecode/web-plugin/viewer'
import { classes, srOnly } from '@notrecode/web-plugin/design'
import type { BadgeCount } from '@notrecode/docklayout/ui/view'
import { css } from '@notrecode/design/css'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { anglesFor, offsetsFor, quickActionItems, repeatActionOf, type QuickActionCommand } from './quick-actions.ts'
import type { KernelClient } from '../kernel-client.ts'
import type { CommandItem } from './chrome.ts'
import { ShellMessage, type ShellModel } from './shell-model.ts'

/**
 * The phone's bottom bar (research/mobile-nav-2026-12-15.md): Threads, Inbox, Search and More, the shape
 * Slack's, Linear's and GitHub's phone apps share, and New as a round button over it. Its places are the items of
 * `shell.phone-bar`: the shell's own and the command items plugins declare (Usage), each hidden or moved in Settings ›
 * Page regions, as Slack and Linear let a person choose theirs. More always ends the bar: it leads to everything a person
 * took off it. Threads, Inbox and a plugin's panel are places (`aria-current`); the rest are actions.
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
      $raw: { paddingBottom: 'env(safe-area-inset-bottom, 0px)' },
      // A home-screen window shorter than the screen already ends above the home indicator (`theme-boot.js`).
      ':root[data-ios-short] &': { paddingBottom: 0 },
      backgroundColor: 'bg-sidebar',
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
      // The software keyboard takes the bottom of the screen while a field has the caret: the bar steps aside so the
      // composer keeps its room (Slack, Linear). It stays aside while the focus moves on inside the thread (the field's
      // form's Send or Add button): a bar coming back on that blur would move the button from under the press. The
      // thread's other controls keep the caret in the draft on a press (`composerHold`), for the same reason.
      'body:has(#thread-view :is(textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"]), form button):focus) &':
        {
          display: 'none',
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
    minHeight: '56px',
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
  // 24 px marks, as iOS's and Android's bars draw them: the 16 px of a desktop row read as small at arm's length.
  icon: css.class({ position: 'relative', display: 'inline-flex', fontSize: 'xl', '& > span:first-child': { width: '24px', height: '24px' } }),
  label: css.class({ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  badge: css.class({ position: 'absolute', top: '-6px', left: '12px' }),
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
  bubble: css.class({
    position: 'absolute',
    left: '50%',
    top: '50%',
    display: 'grid',
    placeItems: 'center',
    width: '44px',
    height: '44px',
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
const kinds = { threads: 'threads', inbox: 'notification-inbox' } as const
const threadKind = 'thread'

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
 * plain button.
 */
const quick = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  shellActions: { readonly loaded: () => { readonly actions: () => ReadonlyArray<QuickActionCommand> } | undefined },
) => {
  const { bound, last, open, hovered } = model.quickActions
  const commands = shellActions.loaded()?.actions()
  const items = quickActionItems(bound, commands)
  if (items.length === 0) return null
  const count = items.length
  const more = count >= 2
  const repeated = repeatActionOf(bound, last, commands)
  // Until the commands are here a press names the remembered one anyway: the update keeps it and runs it once it is.
  const pressed = repeated ?? (commands === undefined || !model.pluginsLoaded ? last : undefined)
  const shown = items.find(item => item.id === (repeated ?? last)) ?? items.find(item => item.id === last) ?? items[0]
  if (shown === undefined) return null
  const offsets = offsetsFor(count)
  const angles = anglesFor(count)
  return h.div.style({ display: 'contents' }).children(
    more && open && h.div.key('phone-quick-scrim').class(styles.scrim).attr('aria-hidden', 'true').on('click', ShellMessage.ClosedQuickActions()),
    h.button
      .key('phone-nav-new')
      .attr('type', 'button')
      .attr('id', 'phone-nav-new')
      .attr('aria-label', more ? `${shown.label}, hold for more` : shown.label)
      .attr('aria-haspopup', more ? 'menu' : undefined)
      .attr('aria-expanded', more ? String(open) : undefined)
      .attr('aria-disabled', pressed === undefined ? 'true' : undefined)
      .attr('data-quick-count', String(count))
      .attr('data-quick-actions', bound.join(' '))
      .attr('data-quick-last', last)
      .class(styles.fab)
      .on('click', () => (open ? ShellMessage.ClosedQuickActions() : pressed === undefined ? undefined : ShellMessage.RanQuickAction({ action: pressed })))
      .on(
        'keydown',
        ({ key, shift }) =>
          more && (key === 'ArrowUp' || key === 'ContextMenu' || (key === 'F10' && shift)) ? ShellMessage.OpenedQuickActions({ from: 'key' }) : undefined,
        { preventDefault: true },
      )
      .on('contextmenu', () => undefined, { preventDefault: 'always' })
      .children(
        open
          ? h.span.attr('aria-hidden', 'true').class(classes(styles.fabClose, iconMasks.close))
          : shown.icon !== undefined
            ? h.span.attr('aria-hidden', 'true').class(iconMasks[shown.icon])
            : h.span.attr('aria-hidden', 'true').class(styles.monogram).children(shown.monogram),
      ),
    more &&
      h.div
        .key('phone-quick-menu')
        .attr('id', 'phone-quick-menu')
        .attr('role', 'menu')
        .attr('aria-label', 'Quick actions')
        .attr('data-open', String(open))
        .attr('data-hovering', String(hovered >= 0))
        .class(styles.menu)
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
        ),
  )
}

const item = (
  h: Html.H<ShellMessage>,
  options: {
    readonly id: string
    readonly label: string
    /** The glyph's mask class (`iconMasks`), as a plugin's command item carries it. */
    readonly icon: string | undefined
    readonly onClick: ShellMessage
    readonly current?: boolean
    readonly badge?: BadgeCount | undefined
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
          badge !== undefined && h.span.class(CountBadge.pill, styles.badge).attr('data-tone', badge.tone).children(CountBadge.text(badge.count)),
        ),
      h.span.class(styles.label).children(options.label),
    )
}

interface BarOptions {
  readonly known: (kind: string) => boolean
  readonly badge: (kind: string) => BadgeCount | undefined
  /** The kind of the panel on screen, which the shell reads from its layout. */
  readonly active: string | undefined
}

/** The kind marked as the place you are on: More stands for the sheet while it is open, so nothing under it is marked too. */
const shownKind = (model: ShellModel, options: BarOptions) => (model.sidebarOpen ? undefined : options.active)

/** The shell's own places, by core item id (`coreRegionItems`): one that has nothing to open here draws nothing. */
const places = (h: Html.H<ShellMessage>, model: ShellModel, options: BarOptions) => {
  const shown = shownKind(model, options)
  return {
    'core:threads': () =>
      options.known(kinds.threads)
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
      !viewer.guest() && options.known(kinds.inbox)
        ? item(h, {
            id: 'phone-nav-inbox',
            label: 'Inbox',
            icon: iconMasks.bell,
            onClick: openPanel(kinds.inbox),
            current: shown === kinds.inbox,
            badge: options.badge(kinds.inbox),
          })
        : null,
    'core:search': () => item(h, { id: 'phone-nav-search', label: 'Search', icon: iconMasks.search, onClick: ShellMessage.OpenedPalette({ from: '' }) }),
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

const view = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  options: {
    /** The bar's places, drawn through their slot (`shell.phone-bar`). */
    readonly places: View.Content<ShellMessage, KernelClient>
    /** The kind of the panel on screen, which the shell reads from its layout. */
    readonly active: string | undefined
    /** The shell actions' chunk: a `page.<name>` quick action resolves against the actions it holds. */
    readonly shellActions: { readonly loaded: () => { readonly actions: () => ReadonlyArray<QuickActionCommand> } | undefined }
  },
) =>
  h.nav
    .attr('id', 'phone-nav')
    .class(styles.bar)
    .attr('aria-label', 'App')
    .children(
      options.places,
      // A thread's page has its own composer: New floats over the lists and views only.
      !viewer.guest() && options.active !== threadKind && quick(h, model, options.shellActions),
      // `open-sidebar`: the control the sheet gives the focus back to when it closes (`ClosedSidebar`).
      item(h, { id: 'open-sidebar', label: 'More', icon: iconMasks.dots, onClick: ShellMessage.ToggledSidebar() })
        .attr('aria-haspopup', 'dialog')
        .attr('aria-expanded', String(model.sidebarOpen))
        .attr('aria-controls', 'sidebar'),
    )

export class PhoneNav {
  static readonly view = view
  static readonly places = places
  static readonly command = command
  static readonly kinds = kinds
}
