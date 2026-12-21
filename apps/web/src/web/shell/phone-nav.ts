import type { Html } from '@effect/ui/html'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { viewer } from '@notrecode/web-plugin/viewer'
import type { BadgeCount } from '@notrecode/docklayout/ui/view'
import { css } from '@notrecode/design/css'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { ShellMessage, type ShellModel } from './shell-model.ts'

/**
 * The phone's bottom bar (research/mobile-nav-2026-12-15.md): Threads, Inbox, Search and More, the shape
 * Slack's, Linear's and GitHub's phone apps share, and New as a round button over it. Fixed slots whatever the plugins
 * add: their views live in More, never in the bar. Threads and Inbox are places (`aria-current`); the rest are actions.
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
    touchAction: 'manipulation',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    '& > span': { width: '24px', height: '24px' },
    '&:active': { transform: 'scale(0.94)' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    // A panel with its own bar of keys along the bottom (`data-panel-bottom-bar`, the code viewer's) owns that corner:
    // New would cover its last keys (visual council, code viewer round 1), and the bar's Threads place still opens one.
    'body:has([data-panel-bottom-bar]) &': { display: 'none' },
  }),
}

/** The kinds the bar's two places open: the threads plugin's list and the inbox plugin's panel. */
const kinds = { threads: 'threads', inbox: 'notification-inbox' } as const
const threadKind = 'thread'

const openPanel = (kind: string) => ShellMessage.PressedCommand({ command: { id: pageCommandId('panel.open'), input: { kind } } })

const item = (
  h: Html.H<ShellMessage>,
  options: {
    readonly id: string
    readonly label: string
    readonly icon: keyof typeof iconMasks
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
          h.span.class(iconMasks[options.icon]),
          badge !== undefined && h.span.class(CountBadge.pill, styles.badge).attr('data-tone', badge.tone).children(CountBadge.text(badge.count)),
        ),
      h.span.class(styles.label).children(options.label),
    )
}

const view = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  options: {
    readonly known: (kind: string) => boolean
    readonly badge: (kind: string) => BadgeCount | undefined
    /** The kind of the panel on screen, which the shell reads from its layout. */
    readonly active: string | undefined
  },
) => {
  // More stands for the sheet while it is open, so the place under it is not marked too.
  const shown = model.sidebarOpen ? undefined : options.active
  return h.nav
    .attr('id', 'phone-nav')
    .class(styles.bar)
    .attr('aria-label', 'App')
    .children(
      options.known(kinds.threads) &&
        item(h, { id: 'phone-nav-threads', label: 'Threads', icon: 'threads', onClick: openPanel(kinds.threads), current: shown === kinds.threads }),
      // The bell's place on a phone (M68), so only for a person who may read notifications: a guest's `@guest` ceiling
      // holds no `inbox.*` read, and its panel would only answer a refusal, as its rail draws no bell.
      !viewer.guest() &&
        options.known(kinds.inbox) &&
        item(h, {
          id: 'phone-nav-inbox',
          label: 'Inbox',
          icon: 'bell',
          onClick: openPanel(kinds.inbox),
          current: shown === kinds.inbox,
          badge: options.badge(kinds.inbox),
        }),
      // A thread's page has its own composer: New floats over the lists and views only.
      !viewer.guest() &&
        options.active !== threadKind &&
        h.button
          .key('phone-nav-new')
          .attr('type', 'button')
          .attr('id', 'phone-nav-new')
          .attr('aria-label', 'New thread')
          .attr('data-tip', 'New thread')
          .class(styles.fab)
          .on('click', ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } }))
          .children(h.span.class(iconMasks.compose).attr('aria-hidden', 'true')),
      item(h, { id: 'phone-nav-search', label: 'Search', icon: 'search', onClick: ShellMessage.OpenedPalette({ from: '' }) }),
      // `open-sidebar`: the control the sheet gives the focus back to when it closes (`ClosedSidebar`).
      item(h, { id: 'open-sidebar', label: 'More', icon: 'dots', onClick: ShellMessage.ToggledSidebar() })
        .attr('aria-haspopup', 'dialog')
        .attr('aria-expanded', String(model.sidebarOpen))
        .attr('aria-controls', 'sidebar'),
    )
}

export class PhoneNav {
  static readonly view = view
  static readonly kinds = kinds
}
