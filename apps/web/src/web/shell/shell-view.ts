import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { type Panel, Layouts, Rails } from '@notrecode/runtime-contracts/layout'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { pagePart } from '@notrecode/web-plugin/page-part'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { SettingsGroups } from '@notrecode/web-plugin/settings-groups'
import { railTileCategories, type LayoutH, type makeLayoutView } from '@notrecode/docklayout/ui/view'
import { ModelChanges } from '@notrecode/threads/model-changes'
import { contextPlace } from '@notrecode/threads/header-measures'
import { Match, Option, Schema } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { classes, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { css } from '@notrecode/design/css'
import { shellChannel } from '@notrecode/web-plugin/shell-channel'
import { composerSeat } from '@notrecode/web-plugin/composer-route'
import { EmptyActions } from '../empty-actions.ts'
import { scopedId, withIdScope } from '@notrecode/web-plugin/id-scope'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { KernelClient } from '../kernel-client.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { viewer } from '@notrecode/web-plugin/viewer'
import { maxPending } from '@notrecode/threads/web/attachments'
import { connectionNotice } from '../views/connection-notice.ts'
import type { PaletteContext } from '../views/palette.ts'
import { ConfigChild, ShortcutsChild, SideChatBarChild, SyncInspectorChild } from './children.ts'
import { type CommandItem, ShellChrome, shellStyles } from './chrome.ts'
import { IslandHostMessage, SettingsDialogMessage, ShortcutsMessage } from './chrome-parts.ts'
import { PanelBadgeCounts } from './panel-badges.ts'
import { RailOrganize } from './rail-organize.ts'
import { RailFolderIcons } from './rail-folder-icons.ts'
import { paletteFrame } from './palette-frame.ts'
import { makeRegion, type RegionOptions, Regions, ShellRegions } from './regions.ts'
import { PanelPage } from './panel-page.ts'
import { SettingsSectionsPart } from '@notrecode/web-plugin/settings-sections-part'
import { StatusItems } from './status-items.ts'
import { UnboundPanelChild } from './unbound-panel-part.ts'
import { TabMenu } from './tab-menu.ts'
import { type OpenSideChat, SideChatColumnStore, SideChatKey, sideChatLabel, sideChatPlugin, sideChatWidth } from './side-chat-state.ts'
import { type ShellBodyRequirements, ShellLayout, type ShellRegistry, shellKinds, shellSlots, slotBudget } from './shell-layout.ts'
import { HistoryMenu } from './history-menu.ts'
import { LayoutMessage, ShellMessage, type ShellModel } from './shell-model.ts'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { threadLaunchers } from '@notrecode/web-plugin/thread-launchers'
import { PanelActions } from './panel-actions.ts'
import { ShellRead } from './shell-read.ts'
import { PhoneNav } from './phone-nav.ts'
import { PhonePlaces, resolvePhonePlaces } from './phone-places.ts'
import { quickActionItems } from './quick-actions.ts'
import type { ShellActions } from './shell-update.ts'
import { toastView } from './shell-toast.ts'
import { sidebarView } from './sidebar.ts'
import { ThemeMessage } from './theme-part.ts'
import { type ThreadPanelModel, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import {
  composerPopoverSlot,
  threadControls,
  threadRegionExtra,
  type ThreadRegionName,
  ThreadRegions,
  threadScope,
} from '@notrecode/threads/web/thread-regions'
import { ThreadAccess } from '@notrecode/threads/web/thread-rights'
import { ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/** The thread header's panel icons: a quiet group before the ⋯; a phone's header folds them (the palette opens each). */
const launcherStyles = { strip: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, phone: { display: 'none' } }) }

/**
 * A thread tab: the thread, and its side chat in a column at its end while one is open. Where both would be cramped the
 * side chat takes the whole tab, and the thread under it is hidden from the keyboard and from screen readers too.
 */
const splitStyles = {
  split: css.class({ position: 'relative', display: 'flex', width: '100%', height: '100%', minWidth: 0, minHeight: 0, containerType: 'inline-size' }),
  main: css.class({ flex: '1 1 0px', minWidth: 0, minHeight: 0, height: '100%' }),
  covered: css.class({ '@container (inline-size < 768px)': { visibility: 'hidden' } }),
  side: css.class({
    position: 'relative',
    flex: 'none',
    minWidth: 0,
    minHeight: 0,
    height: '100%',
    width: 'var(--side-chat-width)',
    maxWidth: 'calc(100% - 28rem)',
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    backgroundColor: 'bg',
    '@container (inline-size < 768px)': { position: 'absolute', inset: 0, width: '100%', maxWidth: '100%', borderLeftWidth: 0 },
  }),
  edge: css.class({
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    width: '12px',
    zIndex: 2,
    overflow: 'hidden',
    // The handle's line belongs on the column's own border.
    '& [data-part="column-line"]': { left: 0 },
    '@container (inline-size < 768px)': { display: 'none' },
  }),
  shared: css.class({
    display: 'flex',
    flexDirection: 'column',
    // It stays in sight over the shared messages, however far down they are read: the way to hide them is here.
    position: 'sticky',
    top: 0,
    zIndex: 1,
    paddingTop: 1,
    paddingBottom: 1.5,
    backgroundColor: 'bg',
    fontSize: 'xs',
    color: 'fg-muted',
  }),
  sharedRow: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', columnGap: 1.5 }),
  /** The line that makes the row an edge, as the one where the side chat starts is. */
  sharedRule: css.class({ flex: '1 1 12px', height: '1px', backgroundColor: 'border' }),
  back: css.class({ width: '16px', height: '16px' }),
  link: css.class({
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    font: 'inherit',
    fontSize: 'xs',
    color: 'accent',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: 'tap' },
  }),
}

/** The time of day a side chat was made, with its date once that is another day. */
const clockOf = (at: number): string => {
  const made = new Date(at)
  const time = TextKit.time({ at })
  return made.toDateString() === new Date(WallClock.currentTimeMillis()).toDateString()
    ? time
    : `${made.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`
}

/** A launcher's icon: the mask class the registry resolved from its view's icon, else the generic tab mask. */
const launcherIcon = (mask: string | undefined) => mask ?? iconMasks.tab

/**
 * The Effect UI shell root's view (`main.ts`'s `view`): the phone's drawer, the WebMCP strip, the layout with the
 * shell's own panel kinds, Settings, the board, the picker, the palette and the `?` sheet. A shell-owned view is a child
 * here, with the props and events its host passed.
 */

type H = Html.H<ShellMessage>
type Content = View.Content<ShellMessage, KernelClient>

/** The WebMCP strip (`@notrecode/webmcp/web/pairing-strip`): its own chunk, loaded with the pairing that draws it. */
const WebMcpStripChild = pagePart('WebMcpStrip', () => import('@notrecode/webmcp/web/pairing-strip').then(module => module.WebMcpStrip))

/**
 * The Settings dialog's frame (`settings-dialog.ts`): its own chunk, loaded with the first open. The sections stay the
 * shell's content (the `sections` slot), so the frame can move out of the page without them.
 */
const PageDialogChild = pagePart('PageDialog', () => import('./page-dialog-view.ts').then(module => module.PageDialogView))
const QuickActionsReplaceChild = pagePart('QuickActionsReplace', () => import('./quick-actions-replace-view.ts').then(module => module.QuickActionsReplaceView))
const TipsHostChild = pagePart('TipsHost', () => import('./tips-host.ts').then(module => module.TipsHost))
/** The walkthrough's ring and card (`walkthrough-host.ts`): its own chunk, loaded with the first walkthrough started. */
const WalkthroughHostChild = pagePart('WalkthroughHost', () => import('./walkthrough-host.ts').then(module => module.WalkthroughHost))
import { contextCardsRegion } from '../views/context-arrangement.ts'
const ContextColumnChild = pagePart('ContextColumn', () => import('../views/context-column-component.ts').then(module => module.ContextColumn))
/** The hot reload item (`hot-indicator.ts`): its own chunk, because only a page of `notre serve --hot` draws it. */
const HotIndicatorChild = pagePart('HotIndicator', () => import('./hot-indicator.ts').then(module => module.HotIndicator))
const PartMenu = pagePart('PartMenu', () => import('./part-menu.ts').then(module => module.PartMenu))
const RailUndo = pagePart('RailUndo', () => import('../views/rail-undo-toast.ts').then(module => module.RailUndo))
const FollowFrame = pagePart('FollowFrame', () => import('@notrecode/presence/web/follow-frame').then(module => module.FollowFrame))
/** The folded tag's status-bar chip, from the same chunk: a follow that is tucked away loads one module, not two. */
const FollowTagChip = pagePart('FollowTagChip', () => import('@notrecode/presence/web/follow-frame').then(module => module.FollowTagChip))
const SettingsDialogChild = pagePart('SettingsDialog', () => import('./settings-dialog.ts').then(module => module.SettingsDialog))
/** A panel's width handle, keyed by the panel: two unkeyed handles would share one instance once a panel is copied. */
const ColumnHandle = pagePart('ColumnHandle', () => import('@notrecode/web-plugin/column-handle').then(module => module.ColumnHandle))
const DocumentColumnChild = pagePart('DocumentColumn', () => import('../views/column-handle-component.ts').then(module => module.DocumentColumn))

/** Whether the right side area holds a panel and shows it: DSH's top bar toggle says Hide then. */
const rightDockOpen = (model: ShellModel) => {
  const right = Layouts.docksOf(model.panels.layout).right
  return right.group !== null && !right.collapsed
}

const toPanels = (message: Parameters<typeof ShellMessage.GotPanelsMessage>[0]['message']) => ShellMessage.GotPanelsMessage({ message })

const decodeIslandEvent = Schema.decodeUnknownOption(IslandEvents)

/** An island's `OpenPanel` event, read from what its slot emitted; anything else is `undefined`. */
const openRequest = (event: Schema.Json) => {
  const decoded = Option.getOrUndefined(decodeIslandEvent(event))
  return decoded?._tag === 'OpenPanel' ? decoded : undefined
}

const styles = {
  seat: css.class({ display: 'contents' }),
  /**
   * What `shellStyles.main` puts on the work area's own children. Those are now a region's items, and a region and its
   * items are `display: contents` wrappers, so the rule follows both wrappers down to the boxes it still styles.
   */
  mainRegions: css.class({
    '& > [data-ui-region] > [data-ui-item] > *': { flex: 1, width: '100%', minWidth: 0, minHeight: 0 },
    '& > [data-ui-region] > [data-ui-item] > [data-webmcp-pairing]': { flex: '0 0 auto' },
    // The phone's lead (the project chip) keeps its own height over the shown panel.
    '& > [data-ui-region="shell.phone-lead"] > [data-ui-item] > *': { flex: '0 0 auto' },
    // The connection card floats in the corner: it keeps its own width, and the work area keeps its place.
    '& > [data-ui-region] > [data-ui-item] > #connection-notice': { flex: 'none', width: 'auto' },
    // The page's toast is fixed to the window's corner on a desktop and sits in the work area's flow on a phone: either
    // way it keeps its own height, never the rest of the page.
    '& > [data-ui-region] > [data-ui-item] > #toast': { flex: 'none' },
  }),
}

export interface ShellViewOptions {
  readonly registry: ShellRegistry
  readonly layoutView: ReturnType<typeof makeLayoutView<ShellBodyRequirements>>
  /** The shell actions' chunk: the phone's fan resolves its `page.<name>` quick actions against it. */
  readonly shellActions: ShellActions
}

export const makeShellView = (options: ShellViewOptions) => {
  const { registry, layoutView } = options

  /**
   * The phone's Search screen (`web.searchOpensIn: 'screen'`): its own chunk, loaded on the first open as the palette
   * body is, made over the shell's own layout view so its tiles are docklayout's own.
   */
  const SearchScreenChild = pagePart('SearchScreen', () => import('./search-screen.ts').then(module => module.makeSearchScreen({ layoutView })))

  /** A slot's items, drawn by the layout (`contributeUi`); a slot nothing fills draws nothing. */
  const filled = (name: string) => registry.slotItems(name).length > 0
  /**
   * Whether the status bar's slot draws anything: a plugin's declared item, or the shell's own hot item, which is a core
   * item of the same slot (`regions.ts`) and is there only while this server live-updates.
   */
  const statusbarDrawn = (model: ShellModel) => filled(shellSlots.statusbar) || model.hot !== null
  const slot = (
    h: H,
    model: ShellModel,
    input: {
      readonly name: string
      readonly input: Panel['params']
      /** What the items' `when` reads beside `input` (`context`), never their params: a change keeps them mounted. */
      readonly when?: Panel['params']
      readonly key?: string
      readonly item?: string
      readonly loading?: string
      readonly part?: 'shown' | 'folded'
      /** How many pinned items a phone's bar has room for (`ThreadPanelModel.headerFit`); `null` keeps them all. */
      readonly pinnedShown?: number | null
    },
    wrap: (message: LayoutMessage) => ShellMessage = toPanels,
  ) => {
    const budget = slotBudget(input.name)
    const pinnedShown = input.pinnedShown ?? undefined
    const fold = budget === undefined || input.part === undefined ? undefined : { ...budget, part: input.part, pinnedShown }
    return layoutView(h, model.panels, { wrap, slot: { ...input, fold } })
  }

  /** The kind id a `page.panel.open` command item opens, if it names one. */
  const openedKind = (item: CommandItem) => {
    const kind = item.command.command === 'page.panel.open' ? item.command.input['kind'] : undefined
    return typeof kind === 'string' ? kind : undefined
  }

  /** The phone bar's own declared badge by its `phone:<place>` key, while the bar is drawn on this window. */
  const phoneBadgeKind = (model: ShellModel, id: string) => {
    if (!model.panels.phone) return undefined
    const bar = Option.getOrUndefined(model.phoneBar)
    if (bar === undefined) return undefined
    const places = resolvePhonePlaces(bar, {
      inbox: PhonePlaces.inbox(registry.kinds(), model.pluginsLoaded),
      known: kind => registry.kind(kind) !== undefined,
      guest: viewer.guest(),
    })
    const found = PhonePlaces.badgeSources(bar, places).find(source => source.kind === id)
    return found === undefined ? undefined : { id: found.kind, badge: found.badge }
  }

  /** A kind's or the phone bar's declared pill, from its live count or, until the plugins' kinds register, the one this device last saw. */
  const badgeOf = (model: ShellModel, id: string | undefined) =>
    PanelBadgeCounts.badgeOf({
      counts: model.badges,
      id,
      kind: id === undefined ? undefined : (registry.kind(id) ?? phoneBadgeKind(model, id)),
      registered: model.pluginsLoaded,
    })

  /** One of the shell's regions (`regions.ts`): the slot's items, the shell's own among them as core items. */
  const { region } = makeRegion({ registry })

  /**
   * The rail foot's slot (`shell.rail-foot`): one item per control, the shell's and the plugins' in rank order. The left
   * rail's foot draws them as 30 px squares (`compact`); a phone, which draws no rail, lists the same items as its menu's rows.
   */
  const railFoot = (h: H, model: ShellModel, options: { readonly compact: boolean; readonly pick?: RegionOptions['pick']; readonly key?: string }) =>
    region(h, model, {
      name: ShellRegions.railFoot,
      // A plugin's island here draws the rail's square or the menu's row by this (the inbox's bell).
      input: { compact: String(options.compact) },
      key: options.key ?? (options.compact ? 'rail-foot' : 'menu-foot'),
      // On the rail a launcher drags between its foot and its top (owner round 31); the phone's menu lists them all.
      drag: options.compact ? Rails.launcherDrag : undefined,
      pick: options.pick,
      core: ShellChrome.footControls(h, model, options),
      // A command launcher that opens a panel wears that panel kind's declared pill (`PanelKind.badge`); an island
      // launcher (the inbox's bell) draws its own from the same declared count.
      command: item => ShellChrome.commandButton(h, item, { ...options, badge: badgeOf(model, openedKind(item)) }),
    })

  /** The places of the phone's bottom bar (`shell.phone-bar`): the shell's own and the plugins' command items, in rank order. */
  const phoneBar = (h: H, model: ShellModel) => {
    const bar = {
      inbox: PhonePlaces.inbox(registry.kinds(), model.pluginsLoaded),
      known: (kind: string) => registry.kind(kind) !== undefined,
      badge: (kind: string) => badgeOf(model, kind),
      active: Layouts.activePanel(model.panels.layout)?.kind,
    }
    return region(h, model, {
      name: ShellRegions.phoneBar,
      input: {},
      key: 'phone-bar',
      remembered: model.knownPhoneBar.places,
      core: PhoneNav.places(h, model, bar),
      command: item => PhoneNav.command(h, model, { ...bar, item, kind: openedKind(item) }),
    })
  }

  /** A pick in a project region opens what it names through the page command, so the phone's menu makes way for it (`PressedCommand`). */
  const openThroughCommand = (_item: string, event: Schema.Json) => {
    const open = openRequest(event)
    return open === undefined
      ? undefined
      : ShellMessage.PressedCommand({ command: { id: pageCommandId('panel.open'), input: { kind: open.kind, params: open.params } } })
  }

  /** Whether a plugin fills a region now (an item not hidden by `web.regions`): a region nothing fills is not drawn. */
  const fills = (model: ShellModel, name: ShellRegions[keyof ShellRegions]) => Regions.fills(registry, model, name)

  /**
   * The projects at the rail's top (`shell.rail-projects`, Discord's server column, VP8): the slot's items, then a hairline
   * over the launchers. A phone draws them in its menu (`compact: false`). A slot nothing fills (or every item hidden)
   * draws no line.
   */
  const railProjects = (h: H, model: ShellModel, options: { readonly compact: boolean }) =>
    !fills(model, ShellRegions.railProjects)
      ? null
      : h.div
          .class(options.compact ? shellStyles.railProjects : shellStyles.menuProjects)
          .attr('data-rail-projects', options.compact ? 'rail' : 'menu')
          .children(
            region(h, model, {
              name: ShellRegions.railProjects,
              input: { compact: String(options.compact) },
              key: options.compact ? 'rail-projects' : 'menu-projects',
              core: {},
              onItemEvent: openThroughCommand,
            }),
          )

  /**
   * The project's apps (`shell.rail-project-apps`, VP8): beside the rail, the second column a plugin draws. A desktop part
   * only: a phone draws no second column, not even in its More sheet (VP20). The region adds no box of its own, so an
   * item that draws nothing (project scope off) takes no room beside the rail.
   */
  const railProjectApps = (h: H, model: ShellModel) =>
    model.panels.phone || !fills(model, ShellRegions.railProjectApps)
      ? null
      : region(h, model, {
          name: ShellRegions.railProjectApps,
          input: {},
          key: 'rail-project-apps',
          core: {},
          onItemEvent: openThroughCommand,
        })

  /**
   * The phone's lead over the shown panel (`shell.phone-lead`, VP11): the plugins' phone items, such as the scoped
   * project's chip. A phone has no switcher bar since the bottom bar replaced it, so the work area draws the region
   * itself; a wide page and a slot nothing fills draw none, and an item that draws nothing (no project scoped) takes no room.
   */
  const phoneLead = (h: H, model: ShellModel) =>
    !model.panels.phone || !fills(model, ShellRegions.phoneLead)
      ? null
      : region(h, model, { name: ShellRegions.phoneLead, input: {}, key: 'phone-lead', core: {} })

  /**
   * A phone's new-thread page draws the thread list above its composer: agent workbenches on a phone open on the
   * running and recent work beside a way to start new (plans/09-decisions.md, Phone landing).
   */
  const landingThreads = (h: H, model: ShellModel) =>
    model.panels.phone && model.threadTitles.length > 0
      ? h.div
          .class(classes(shellStyles.landing, phoneTargets))
          .attr('data-landing-threads', '')
          .children(
            region(h, model, {
              name: ShellRegions.phoneLanding,
              input: {},
              key: 'phone-landing',
              core: {},
            }),
          )
      : null

  /** The first-run card: the slot's island reads the checklist, and the shell keeps the page's own gating. */
  const onboardingCard = (h: H, model: ShellModel, panel: string) => {
    const compact = model.threadTitles.length > 0
    const input = { compact: String(compact), remote: 'false', dismissed: String(model.firstRun.dismissed) }
    const key = `${panel}:onboarding:${compact ? 'line' : 'card'}`
    return h.div
      .key(key)
      .attr('id', 'onboarding-island')
      .children(slot(h, model, { name: shellSlots.firstRun, input, key }))
  }

  /** The header chips past their budget, drawn at the top of the thread's ⋯ menu: the start group's, then the end group's. */
  const headerChips = (h: H, model: ShellModel, options: { readonly panel: string; readonly threadId: string }): Content => {
    const key = `${options.panel}:${options.threadId}`
    const item = model.threads[options.panel]
    const input = { threadId: options.threadId }
    const when = { context: contextPlace({ shown: item?.contextShown ?? true, open: model.contextColumn.open }) }
    return h.div
      .style({ display: 'contents' })
      .children(
        slot(h, model, { name: shellSlots.threadHeaderLead, input, when, key, part: 'folded' }),
        slot(h, model, { name: shellSlots.threadHeader, input, when, key, part: 'folded', pinnedShown: item?.headerFit ?? null }),
      )
  }

  /** What the shell draws into one thread panel: its chrome and the plugin slots; the rest is the panel's own. */
  const threadInputs = (h: H, model: ShellModel, item: ThreadPanelModel, panel: string) => {
    const threadView = item.threadView
    const threadId = threadView.threadId
    // A picked model wins; otherwise the model the thread last answered on, so the chip never hides what runs.
    const running = ModelChanges.currentOf(threadView.messages)
    const runningLabel = running === null ? '' : ModelChanges.label(running)
    const installationRoute = threadId === '' && !threadView.agentPicked && !threadView.role ? model.installationRoute : null
    const shownModel = installationRoute?.model ?? (threadView.agent.model !== '' ? threadView.agent.model : runningLabel)
    const shownRuntime = installationRoute === null ? threadView.agent.id : (installationRoute.model.split('/')[0] ?? '')
    const accountLabel = installationRoute?.account ?? threadView.accountName
    // What the composer runs with, for the model seat a plugin draws in `thread.composer.end` (`composerSeat.shown`).
    const pick = threadView.runningPick
    const active =
      threadView.busy && threadView.runId !== ''
        ? (ModelChanges.currentOf(threadView.messages, threadView.runId) ??
          (pick?.runId === threadView.runId ? { model: pick.model, provider: pick.provider, effort: null } : null))
        : null
    const seatRoute = {
      ...(active === null ? {} : { running: active }),
      agent: shownRuntime,
      model: shownModel,
      effort: installationRoute?.effort ?? threadView.effort,
      account: installationRoute?.account ?? threadView.route?.account ?? '',
      accountName: accountLabel,
    }
    const isCurrent = model.currentPanel === '' || model.threads[model.currentPanel] === item
    // Where the context column stands (one home per fact): the header and the dock draw what it shows only where it does not.
    const context = contextPlace({ shown: item.contextShown, open: model.contextColumn.open })
    // The plan's step line gives way to the column's Plan card while it is on screen: its `when` reads `context`, which
    // stays out of the items' params, so folding the column mounts none of them again.
    // An open thread's settings leave the card's row for the meter line on a wide page (`threadControls`).
    const controls = model.panels.phone ? undefined : { [threadControls.param]: threadControls.meter }
    const regionWhen = (name: ThreadRegionName) => {
      if (name === ThreadRegions.composerDock) return { context }
      return name === ThreadRegions.composerStart || name === ThreadRegions.composerMeter ? controls : undefined
    }
    // The first-run card belongs to the machine that runs the installation: its steps are that machine's own shell work.
    const gate = { threadId, remote: viewer.remote }
    const setup = EmptyActions.setupPrompt(gate)
    return {
      panel,
      phone: model.panels.phone,
      // The bar names the thread the list shows (`threads.watch`), so a rename (the bar's field, the ⋯'s Edit title) reaches it.
      title: threadId === '' ? '' : (model.threadTitles.find(thread => thread.threadId === threadId)?.title ?? threadView.title),
      label: null,
      shared: (): Content | null => null,
      wrap: (message: Parameters<typeof ShellMessage.GotThreadsMessage>[0]['message']) => ShellMessage.GotThreadsMessage({ key: panel, message }),
      // DSH's top bar ends with the right panel's toggle; a phone has no right panel beside the thread.
      trail: (): Content =>
        h.span.style({ display: 'contents' }).children(
          // DSH's ⋯: the thread tab's menu (pin, rename, status, copy, mention, close, layout) under this button.
          ShellChrome.threadMenuButton(h, {
            id: scopedId('thread-menu'),
            open: model.panels.menu === TabMenu.keyFor(panel, scopedId('thread-menu')),
            toggle: toPanels(LayoutMessage.ToggledMenu({ menu: TabMenu.keyFor(panel, scopedId('thread-menu')) })),
          }),
          ShellChrome.panelToggle(h, {
            open: rightDockOpen(model),
            empty: Layouts.docksOf(model.panels.layout).right.group === null,
            toggle: toPanels(LayoutMessage.ToggledDock({ side: 'right' })),
          }),
        ),
      // The thread's own panels at the header's end (owner 2026-12-07, VS Code's editor title actions): one icon per view a
      // plugin declares `threadLauncher`, opening it on this thread as `page.panel.open` does; lit while it is open.
      launchers: (): Content | null => {
        const launchers = threadLaunchers({
          kinds: registry.kinds(),
          panels: model.panels.layout.panels,
          threadId,
          focusedThreadId: ShellRead.tabThreadId(model),
        })
        const sideChats = threadId !== '' && (!model.pluginsLoaded || model.enabledPlugins.includes(sideChatPlugin))
        return launchers.length === 0 && !sideChats
          ? null
          : h.span
              .class(launcherStyles.strip)
              .attr('data-part', 'thread-launchers')
              .children(
                sideChats &&
                  h.button
                    .attr('type', 'button')
                    .attr('data-side-chat-toggle', '')
                    .attr('aria-label', 'Side chat')
                    .attr('aria-pressed', String(ShellRead.sideOf(model, panel) !== undefined))
                    .attr('data-tip', 'Side chat')
                    .attr('data-tip-side', 'bottom')
                    .class(buttonClasses.iconHeader)
                    .on('click', ShellMessage.PressedCommand({ command: { id: pageCommandId('thread.side.toggle'), input: { threadId } } }))
                    .children(h.span.class(iconMasks.chat).attr('aria-hidden', 'true')),
                ...launchers.map(launcher =>
                  h.button
                    .attr('type', 'button')
                    .attr('data-thread-launcher', launcher.kind)
                    .attr('aria-label', `Open ${launcher.title} for this thread`)
                    .attr('aria-pressed', String(launcher.open))
                    .attr('data-tip', launcher.title)
                    .attr('data-tip-side', 'bottom')
                    .class(buttonClasses.iconHeader)
                    .on('click', ShellMessage.PressedCommand({ command: launcher.command }))
                    .children(h.span.class(launcherIcon(launcher.icon)).attr('aria-hidden', 'true')),
                ),
              )
      },

      // DSH's `conversation.input.overlay`: the one plugin item `page.composer.popover` named, on the focused tab's card.
      // The item places itself against the card (`anchor`, the kit's Popover in the top layer), so its host takes no room.
      popover: (): Content | null =>
        !isCurrent || model.composerPopover === ''
          ? null
          : h.div
              .key(`composer-popover:${model.composerPopover}`)
              .class(shellStyles.pickerIsland)
              .attr('data-part', 'composer-popover')
              .children(
                region(h, model, {
                  name: composerPopoverSlot,
                  input: { threadId, popover: model.composerPopover, anchor: scopedId('composer-card') },
                  key: `${panel}:${threadId}:popover`,
                  core: {},
                }),
              ),
      // Plugin header actions (`thread.header.actions`), ordered by their before/after; slot keys name the panel too.
      // What passes their budget folds into the thread's ⋯ (`headerChips`); a phone's header folds them all.
      headerSlot: (): Content | null =>
        threadId === ''
          ? null
          : slot(h, model, {
              name: shellSlots.threadHeader,
              input: { threadId },
              when: { context },
              key: `${panel}:${threadId}`,
              part: 'shown',
              pinnedShown: item.headerFit,
            }),
      headerLead: (): Content | null =>
        threadId === ''
          ? null
          : slot(h, model, { name: shellSlots.threadHeaderLead, input: { threadId }, when: { context }, key: `${panel}:${threadId}`, part: 'shown' }),
      // The column's place, from this device's fold and before any card answers: the panel draws its box (320 px, or the
      // 40 px toggle) on the first paint, so the cards' read never moves the conversation beside it.
      contextColumn: ShellRead.contextColumnPlace(model.contextColumn),
      contextWidth: ShellRead.contextColumnWidth(model.contextColumn),
      // The context column and its phone strip: what a card asks (its fold, a row's command) runs as the palette runs it.
      context: (part: 'column' | 'strip'): Content | null =>
        threadId === ''
          ? null
          : ContextColumnChild(h, {
              key: `context:${part}:${panel}:${threadId}`,
              props: {
                panel,
                part,
                threadId,
                since: threadView.seen.thread === threadId ? threadView.seen.at : null,
                open: model.contextColumn.open,
                folds: model.contextColumn.cards,
                width: ShellRead.contextColumnWidth(model.contextColumn),
                phone: model.panels.phone,
                answering: threadView.answerWait,
                arrangement: {
                  order: model.regionLayout[contextCardsRegion]?.order ?? [],
                  hidden: model.regionLayout[contextCardsRegion]?.hidden ?? [],
                },
              },
              onEmit: event => ShellMessage.PressedCommand({ command: { id: pageCommandId(event.command), input: event.input } }),
            }),
      // The first-run checklist sits on the empty page of the current New thread tab only; another machine's browser
      // gets the one line naming the command only the host can run, and only while the installation has work left.
      onboarding: (): Content | null => {
        if (setup === 'none') return null
        if (setup === 'host')
          return slot(h, model, { name: shellSlots.firstRun, input: { compact: 'false', remote: 'true', dismissed: 'false' }, key: `${panel}:onboarding-host` })
        return isCurrent ? onboardingCard(h, model, panel) : h.p.class(settingsNote).children('Type below to start this thread.')
      },
      landing: (): Content | null => (threadId === '' && isCurrent ? landingThreads(h, model) : null),
      // The panel's three regions: settled by `resolveSlot` over the panel's own items, keyed by tab and thread so two
      // tabs keep their own plugin items' state. The composer's own node is keyed by its mount instead: a new thread's
      // first send gives the thread an id, and the field the person types in must stay (`ThreadPanelModel.composerMount`).
      region: (
        name: ThreadRegionName,
        core: Readonly<Record<string, () => Content | null>>,
        onItemEvent?: (item: string, event: Schema.Json) => ShellMessage | undefined,
        folds?: boolean,
      ): Content => {
        // The model seat finds its card (`anchor`, the same for the panel's life) and what it shows on it through the
        // channel, so a pick never mounts it again.
        const anchor = name === ThreadRegions.composerEnd ? scopedId('composer-card') : ''
        if (anchor !== '') composerSeat.shown.publish({ ...composerSeat.shown.current(), [anchor]: seatRoute })
        const seat = anchor === '' ? {} : { anchor }
        return region(h, model, {
          name,
          folds,
          // `agent`: the agent profile (role) the thread runs, apart from its model route (`roleOf`; `''` lets an item read
          // the thread's own), so an item names who answers next. `reader`: who sits in the composer's place, so a
          // plugin's item can stand in for the reader's line (`readerOf`). The Working line's items also read the turn they
          // count from `runId`, and it, the dock and the meter line take their `panel` (`threadRegionExtra`): the meter
          // lists the turns of that panel's own rail, so two tabs on one thread each list their own.
          input:
            threadId === ''
              ? {
                  threadId,
                  agent: ThreadViewPart.roleOf(threadView),
                  // The folder picked for the new thread: what a suggestion above the composer, or a card beside it, is about.
                  ...(name === ThreadRegions.composer || name === ThreadRegions.composerStart || name === ThreadRegions.context
                    ? { project: threadView.project }
                    : {}),
                  ...seat,
                }
              : {
                  threadId,
                  agent: ThreadViewPart.roleOf(threadView),
                  reader: ThreadAccess.readerOf(threadView.rights),
                  ...seat,
                  ...threadRegionExtra({ name, runId: threadView.runId, panel }),
                },
          // The first-run card is the empty page's one prompt: while it is on screen the starter tasks wait (VISION §2.13),
          // and on a page from another machine (every phone) they wait for the host's missing step, which that line reports too.
          // `phone` and `host` (the paired server the thread will run on) are for `when` too: neither mounts an item anew.
          // A new thread is a draft until its first send: what only a thread with turns draws stays out (`threadScope`).
          when:
            threadId === ''
              ? {
                  firstRun: model.firstRun.open ? 'open' : 'done',
                  phone: String(model.panels.phone),
                  host: threadView.start.host,
                  ...(threadView.sending === null ? { [threadScope.param]: threadScope.draft } : {}),
                }
              : regionWhen(name),
          key: `${panel}:${threadId}`,
          frame: name === ThreadRegions.composer ? `${panel}:${item.composerMount}` : undefined,
          core,
          onItemEvent,
        })
      },
    }
  }

  /**
   * Settings' settings form: one plugin's, or every plugin's under the search and the Modified filter. Keyed by its
   * panel too: two Settings panels (the sidebar's and a tab of the main area) draw two of these.
   */
  const settingsForm = (
    h: H,
    panel: string,
    input: { readonly plugin: string; readonly query: string; readonly modified: boolean; readonly omit?: ReadonlyArray<string> },
  ) =>
    h.div
      .key(`config:${panel}:${input.plugin}`)
      .attr('id', input.plugin === '' ? 'config-island' : `config-island-${input.plugin}`)
      // The search results are a form of their own: they read the settings again as they open, so Modified lists what
      // changed since Settings opened (another page, the CLI or an agent wrote it).
      .children(
        ConfigChild(h, {
          key: `config:${panel}:${input.plugin}:${input.query !== '' || input.modified ? 'search' : 'all'}`,
          props: { plugin: input.plugin, query: input.query, modifiedOnly: input.modified, omit: [...(input.omit ?? [])] },
          onEmit: event => {
            if (event._tag === 'OpenedPanel') {
              if (panel === '') return ShellMessage.PickedSettingsRow({ message: LayoutMessage.OpenedPanel({ kind: event.kind, params: event.params }) })
              return ShellMessage.GotIslandHostMessage({
                message: IslandHostMessage.OpenPanel({ kind: event.kind, params: event.params }),
              })
            }
            const { _tag, ...choice } = event
            return ShellMessage.GotThemeMessage({ message: ThemeMessage.Chose(choice) })
          },
        }),
      )

  /** One Settings section's panel: the General form or a plugin's section (`plugin:<id>`). */
  const settingsSectionPanel = (h: H, model: ShellModel, panel: string, value: string): Content => {
    if (value === 'general') return settingsForm(h, panel, { plugin: '', query: '', modified: false })
    const id = value.slice(7)
    return h.div
      .key(`${panel}:${value}`)
      .class(settingsPanel)
      .attr('data-settings-section', id)
      .children(
        slot(
          h,
          model,
          { name: shellSlots.settings, input: {}, key: `settings:${panel}`, item: id, loading: 'Loading…' },
          panel === '' ? message => ShellMessage.PickedSettingsRow({ message }) : toPanels,
        ),
      )
  }

  /** Settings' sections: the same in the dialog and in the Settings panel (only one of them is ever drawn). */
  const settingsSections = (h: H, model: ShellModel, panel: string) =>
    SettingsSectionsPart.view(h, model.settingsSections, {
      selected: model.settingsTab,
      phone: model.panels.phone,
      registry,
      index: model.settingsIndex,
      panel,
      enabled: model.pluginsLoaded ? model.enabledPlugins : undefined,
      listReady: model.pluginsLoaded || model.status !== 'connected',
      draw: value => settingsSectionPanel(h, model, panel, value),
      form: input => settingsForm(h, panel, input),
      rail: SettingsGroups.rail(model.panels.layout),
      wrap: message => ShellMessage.GotSettingsSectionsMessage({ message }),
      run: command => ShellMessage.PressedCommand({ command }),
      layout: message => ShellMessage.PickedSettingsRow({ message }),
      pluginTitle: plugin => model.settingsIndex.plugins.find(each => each.id === plugin)?.title,
      chrome: model.settingsLook.chrome,
      nav: model.settingsLook.nav,
      close:
        panel === ''
          ? ShellMessage.GotSettingsMessage({ message: SettingsDialogMessage.RequestedClose() })
          : ShellMessage.GotPanelsMessage({ message: LayoutMessage.ClosedTab({ panel }) }),
    })

  /** The line above a side chat's messages: up to when it knows its thread, the shared messages, and how far the thread went on. */
  const sharedLine = (h: H, side: OpenSideChat, main: ThreadPanelModel, own: ThreadPanelModel): Content => {
    const hidden = own.threadView.after !== 0
    const newer = ThreadPanelPart.newerWords(main, side.after)
    const link = (label: string, command: string, input: Schema.JsonObject) =>
      h.button
        .attr('type', 'button')
        .class(splitStyles.link)
        .on('click', ShellMessage.PressedCommand({ command: { id: pageCommandId(command), input: { threadId: side.main, ...input } } }))
        .children(label)

    return h.div
      .class(splitStyles.shared)
      .attr('data-part', 'side-chat-shared')
      .children(
        h.div
          .class(splitStyles.sharedRow)
          .children(
            h.span
              .attr('data-tip', 'Files are read as they are now')
              .children(`Knows the main thread up to ${clockOf(side.at)}${side.leftOut ? ', without the step that was running' : ''}`),
            h.span.class(splitStyles.sharedRule).attr('aria-hidden', 'true'),
            side.after !== 0 && link(hidden ? 'Show history' : 'Hide history', 'thread.side.history', { shown: hidden }),
          ),
        newer !== '' &&
          h.div
            .class(splitStyles.sharedRow)
            .attr('data-part', 'side-chat-ahead')
            .children(h.span.children(`${newer} in the main thread`), link('Start a new one from here', 'thread.side.open', { new: true, keepDraft: true })),
      )
  }

  /** The side chat beside its thread: the thread's own view, with a bar that names it and without what belongs to a tab. */
  const sideView = (
    h: H,
    model: ShellModel,
    options: { readonly side: OpenSideChat; readonly main: ThreadPanelModel; readonly own: ThreadPanelModel; readonly key: string },
  ): Content => {
    const { side, main, own, key } = options
    const current = model.currentPanel === key
    const width = SideChatColumnStore.widthOf(model.sideChats)
    const title = ShellRead.sideTitle(model, side)
    const nothing = (): Content | null => null
    const { phone } = model.panels
    const mainTitle = model.threadTitles.find(thread => thread.threadId === side.main)?.title ?? main.threadView.title
    // Its bar says what it is and of which thread. Its own title is there only when the messages do not show it already.
    const named = title !== sideChatLabel && ThreadPanelPart.titleAdds(own, { title, after: side.after })
    const label = mainTitle === '' ? '' : `${named ? 'Side chat of' : 'Main thread:'} ${mainTitle}`
    const back = (): Content =>
      h.button
        .attrs({ type: 'button', 'aria-label': 'Back to the thread' })
        .class(buttonClasses.iconHeader)
        .on('click', ShellMessage.PressedCommand({ command: { id: pageCommandId('thread.side.close'), input: { threadId: side.main } } }))
        .children(h.span.class(classes(iconMasks.arrowLeft, splitStyles.back)).attr('aria-hidden', 'true'))
    const column = h.aside
      .key(`side:${key}`)
      .class(splitStyles.side)
      .style({ '--side-chat-width': `${String(width)}px` })
      .attr('aria-label', 'Side chat')
      .attr('data-wb-body', key)
      .attr('data-part', 'side-chat')

    return (current ? column : column.on('focusin', ShellMessage.FocusedThreadView({ key }))).children(
      h.div
        .key('edge')
        .class(splitStyles.edge)
        .children(
          ColumnHandle(h, {
            key: `side-width:${key}`,
            props: {
              id: `${key}-width`,
              width,
              min: sideChatWidth.min,
              max: sideChatWidth.max,
              scope: '[data-part="thread-split"]',
              track: null,
              anchor: 'end',
              label: 'Side chat width',
              tip: 'Drag to widen or narrow the side chat; double-click to reset',
            },
            onEmit: event => ShellMessage.ResizedSideChat({ width: event.width }),
          }),
        ),
      withIdScope(current ? '' : key, () =>
        ThreadPanelPart.view(h, own, {
          ...threadInputs(h, model, own, key),
          title: named ? title : sideChatLabel,
          label,
          shared: () => sharedLine(h, side, main, own),
          trail: (): Content =>
            SideChatBarChild(h, {
              key: `side-bar:${key}`,
              props: { main: side.main, side: side.threadId, title, shared: own.threadView.after === 0, phone, scope: `${key}-bar` },
              onEmit: event => ShellMessage.PressedCommand({ command: event.command }),
            }),
          launchers: nothing,
          headerSlot: nothing,
          headerLead: phone ? back : nothing,
          contextColumn: null,
          context: nothing,
          onboarding: nothing,
          landing: nothing,
        }),
      ),
    )
  }

  /** Draws the shell's panel kinds; a plugin's kind with a body never reaches here. */
  const panelView = (h: H, model: ShellModel, panel: Panel): Content => {
    if (panel.kind === shellKinds.thread) {
      const item = model.threads[panel.id]
      // The moment between a tab opening or being retargeted (the restored layout over the default's new thread) and its
      // live panel following (one update): an empty panel, not a flash of another thread or of the new-thread layout.
      if (item === undefined || model.threadSync[panel.id] !== ShellLayout.threadOf(panel))
        return h.div.class(shellStyles.panelPadding).attr('aria-busy', 'true')
      const plain = model.currentPanel === '' ? panel.id : model.currentPanel
      const key = SideChatKey.of(panel.id)
      const side = ShellRead.sideOf(model, panel.id)
      // Its live view follows the layout one update later, as a tab's does: until then the thread keeps the whole tab.
      const own = side !== undefined && model.threadSync[key] === side.threadId ? model.threads[key] : undefined
      const main = h.div
        .key(`main:${panel.id}`)
        .attr('data-part', 'thread-main')
        .class(own === undefined ? splitStyles.main : classes(splitStyles.main, splitStyles.covered))

      return h.div
        .class(splitStyles.split)
        .attr('data-part', 'thread-split')
        .children(
          (model.currentPanel === key ? main.on('focusin', ShellMessage.FocusedThreadView({ key: panel.id })) : main).children(
            withIdScope(panel.id === plain ? '' : panel.id, () => ThreadPanelPart.view(h, item, threadInputs(h, model, item, panel.id))),
          ),
          side !== undefined && own !== undefined && sideView(h, model, { side, main: item, own, key }),
        )
    }
    if (panel.kind === shellKinds.railOrganize)
      return RailOrganize.view(h, model, {
        registry,
        title: shown => ShellRead.panelTitle(model, shown) ?? shown.title ?? registry.kind(shown.kind)?.title ?? shown.kind,
      })
    // The dialog is closed while Settings is a tab (`OpenedSettingsTab`), so its sections are drawn once.
    if (panel.kind === shellKinds.settings)
      return h.div
        .class(classes(shellStyles.settingsTab, phoneTargets))
        .attr('data-settings-panel', '')
        .children(
          settingsSections(h, model, panel.id),
          DocumentColumnChild(h, { key: `document-column:${panel.id}`, props: { panel: panel.id, kind: panel.kind } }),
        )
    if (panel.kind === shellKinds.settingsSection) {
      const section = typeof panel.params['section'] === 'string' && panel.params['section'] !== '' ? panel.params['section'] : 'general'
      return h.div
        .key(`settings-section:${panel.id}`)
        .class(classes(shellStyles.panelPadding, phoneTargets))
        .attr('data-settings-section-tab', section)
        .children(
          settingsSectionPanel(h, model, panel.id, section),
          DocumentColumnChild(h, { key: `document-column:${panel.id}`, props: { panel: panel.id, kind: panel.kind } }),
        )
    }
    // The dev-only sync inspector: `SyncInspectorChild` is `undefined` in a build, so neither its entry nor its chunk
    // ships. Every panel page comes from the shell (golden rule 16): the kind declares its column, the shell draws it and
    // the one width handle beside it, so a view needs no page class of its own, and one that declares `false` fills its
    // pane.
    if (panel.kind === shellKinds.syncInspector && SyncInspectorChild !== undefined)
      return h.div.class(shellStyles.panelPadding).children(
        PanelPage(h, {
          panel: panel.id,
          kindId: panel.kind,
          kind: registry.kind(panel.kind),
          children: [
            h.div
              .key(panel.id)
              .attr('id', `island-${panel.kind}`)
              .children(SyncInspectorChild(h, { key: panel.id, onEmit: () => undefined })),
          ],
        }),
      )
    return h.p.class(shellStyles.panelPadding).children(`No content for the ${panel.kind} panel: enable the plugin that provides it, or close this tab.`)
  }

  /** What the palette's rows read: the thread on screen it acts on, and what that thread can do now. */
  const paletteContext = (model: ShellModel): PaletteContext => {
    const item = ShellRead.threadOnScreen(model)
    const pending = item?.runControl.pendingApproval ?? null
    const runId = item?.runControl.runId ?? ''
    return {
      threadId: item?.threadView.threadId ?? '',
      followedThreadId: ShellRead.tabThreadId(model),
      runId,
      busy: item?.threadView.busy ?? false,
      runFailed: item?.runControl.state === 'failed' && runId !== '',
      replaying: (item?.threadView.scrub ?? null) !== null,
      pendingApproval: pending === null || runId === '' ? null : { runId, approval: pending.key },
      composerOpen: item !== undefined,
      ...(item?.threadView.queueGrouped
        ? { queueAction: 'split' as const }
        : item?.threadView.busy && (item.threadView.queueIds?.length ?? 0) > 1
          ? { queueAction: 'next' as const }
          : {}),
      canSend: item !== undefined && (item.threadView.draft.trim() !== '' || (!item.threadView.busy && item.threadView.pending.length > 0)),
      canAttach: item !== undefined && !item.threadView.busy && item.threadView.pending.length < maxPending,
      enabledPlugins: model.enabledPlugins,
      pluginsLoaded: model.pluginsLoaded,
      boundQuickActions: model.quickActions.bound.length,
      searchPins: model.searchPins,
      hiddenViews: hiddenViews(model),
    }
  }

  /**
   * A view pinned to one thread names it after its own title (`Annotations · Fix login`), as VS Code's locked preview
   * names its file; one that follows the focused thread keeps its own title.
   */
  const pinnedTitle = (model: ShellModel, panel: Panel): string | undefined => {
    const kind = registry.kind(panel.kind)
    const threadId = panel.params['threadId']
    if (kind?.params?.includes('threadId') !== true || typeof threadId !== 'string' || threadId === '') return undefined
    const thread = model.threadTitles.find(each => each.threadId === threadId)?.title
    return thread === undefined || thread === '' ? undefined : `${panel.title ?? kind.title} · ${thread}`
  }

  /** The views removed from either rail's strip, named as their tabs are: the palette's Show rows. */
  const hiddenViews = (model: ShellModel) => {
    const { docks, panels } = model.panels.layout
    return [...(docks?.left.hidden ?? []), ...(docks?.right.hidden ?? [])].flatMap(id => {
      const panel = panels[id]
      return panel === undefined
        ? []
        : [{ panel: id, title: ShellRead.panelTitle(model, panel) ?? panel.title ?? registry.kind(panel.kind)?.title ?? panel.kind }]
    })
  }

  const shortcuts = (h: H, model: ShellModel) =>
    model.shortcuts.open
      ? h.div
          .key('shortcuts:open')
          .attr('id', 'shortcuts-island')
          .children(ShortcutsChild(h, { key: 'shortcuts', onEmit: () => ShellMessage.GotShortcutsMessage({ message: ShortcutsMessage.Closed() }) }))
      : h.div.key('shortcuts:closed').attr('id', 'shortcuts-island').attr('hidden', '')

  /** A paired tab whose strip is folded: its icon sits in the status bar, not in a row above the layout. */
  const webmcpFolded = (model: ShellModel) => model.webmcpRequested && model.webmcpPairing !== null && model.webmcpHidden

  /**
   * The tab's WebMCP binding, a strip of its own (`pairing-strip.ts` in plugins/webmcp): loaded with its first draw, so the entry does not
   * carry it. `folded` draws it as the status bar's icon, otherwise it is the row above the layout.
   */
  // A tab pairing itself folded on load draws no "Pairing this tab…" row: it would push the layout down, then fold away.
  const webmcpPairingFolded = (model: ShellModel) => model.webmcpRequested && model.webmcpPairing === null && model.webmcpHidden && model.webmcpError === ''
  /** Whether the WebMCP strip shows, in the page (`folded: false`) or as the status bar's chip (`folded: true`). */
  const webmcpShown = (model: ShellModel, folded: boolean) =>
    (model.webmcpRequested || model.webmcpError !== '') && !webmcpPairingFolded(model) && webmcpFolded(model) === folded

  const webmcpStrip = (h: H, model: ShellModel, folded: boolean) =>
    webmcpShown(model, folded)
      ? WebMcpStripChild(h, {
          key: folded ? 'webmcp-status' : 'webmcp-strip',
          props: {
            requested: model.webmcpRequested,
            error: model.webmcpError,
            pairing: model.webmcpPairing,
            phone: model.panels.phone,
            hidden: model.webmcpHidden,
            menuOpen: model.webmcpMenuOpen,
            auto: model.webmcpAuto === 'pairing',
          },
          onEmit: event => {
            return Match.valueTags(event, {
              Ended: event => ShellMessage.WebMcpPairEnded({ error: event.error }),
              Hid: () => ShellMessage.WebMcpHid(),
              Shown: () => ShellMessage.WebMcpShown(),
              MenuToggled: () => ShellMessage.WebMcpMenuToggled(),
              AutoPairOff: () => ShellMessage.WebMcpAutoPairOff(),
            })
          },
        })
      : null

  /** The page title: the thread the chrome acts on, else the app's name. */
  const title = (model: ShellModel) => {
    const item = ShellRead.currentThread(model)
    return item === undefined || item.threadView.threadId === '' ? 'NOTREcode' : `${item.threadView.title} · NOTREcode`
  }

  /**
   * The following tag folded into the status bar (owner ask, as the WebMCP strip folds into its chip): her name on the
   * bar's one line where the page's state lives, never over the page's content, and a press puts the tag back.
   */
  const followChip = (h: H, model: ShellModel) =>
    model.follow === null || !model.follow.folded
      ? null
      : FollowTagChip(h, {
          key: 'follow-status-chip',
          props: { name: model.follow.name, color: model.follow.color },
          onEmit: () => ShellMessage.RestoredFollow(),
        })

  /**
   * DSH's status bar: the folded WebMCP pairing, the follow chip, the layout chip, then the plugins' items, each declared
   * data a person drags into order or takes off the bar (`status-items.ts`); the popover at the end lists them all. A
   * wide page draws it along the window's bottom, a phone on its More sheet.
   */
  const statusRow = (h: LayoutH<ShellMessage>, model: ShellModel) =>
    h.div
      .class(shellStyles.statusRow)
      // The bar's left end is where a status item's own popover opens from (the AI accounts' cards, as DSH's).
      .attr('id', 'page-statusbar')
      .attr('data-statusbar', '')
      .children(
        webmcpStrip(h, model, true),
        followChip(h, model),
        layoutView(h, model.panels, { wrap: toPanels, part: 'status' }),
        // The plugins' items, each declared data a person drags into order or takes off the bar
        // (`status-items.ts`), and the shell's own hot item, a core item of the same slot; the popover at the end lists
        // the plugins' items, the ones offered hidden included.
        statusbarDrawn(model) &&
          region(h, model, {
            name: shellSlots.statusbar,
            input: {},
            // What the bar's own item's `when` reads (`regions.ts`): it is on the bar only while this server live-updates.
            when: { hot: model.hot === null ? '' : 'true' },
            key: 'statusbar',
            core: {
              'core:hot': () =>
                model.hot === null ? null : HotIndicatorChild(h, { key: 'hot-indicator', props: { hot: model.hot, connection: model.status } }),
            },
            drag: StatusItems.drag,
            dragAxis: 'row',
            onDrop: (item, onto) => ShellMessage.RanStatusMenu({ command: { id: pageCommandId('status.move'), input: { item, before: onto } } }),
          }),
        filled(shellSlots.statusbar) &&
          h.button
            .attr('type', 'button')
            .attr('id', 'status-items-menu')
            .attr('aria-label', 'Status bar items')
            .attr('aria-haspopup', 'dialog')
            .attr('aria-controls', model.statusMenu ? 'status-items-popover' : undefined)
            .attr('aria-expanded', String(model.statusMenu))
            .attr('data-tip', 'Status bar items')
            .class(shellStyles.statusMenuButton)
            .on('click', ShellMessage.RanStatusMenu({ command: { id: pageCommandId('status.menu'), input: { open: !model.statusMenu } } }))
            .children(h.span.class(iconMasks.settings).attr('aria-hidden', 'true')),
        filled(shellSlots.statusbar) &&
          StatusItems.view(
            h,
            model,
            Regions.ordered(registry.slotItems(shellSlots.statusbar)).map(item => ({
              id: item.id,
              title: item.title ?? item.id,
              icon: item.icon ?? iconMasks.gauge,
              plugin: item.plugin ?? item.id,
              hiddenByDefault: item.hiddenByDefault,
            })),
          ),
      )

  /** The layout's rows on the phone's More sheet: the open panels and the rail's views, or the other views to open. */
  const phoneMore = (h: LayoutH<ShellMessage>, model: ShellModel, part: 'phone-more' | 'phone-more-views') =>
    layoutView(h, model.panels, {
      // A row that shows a panel or opens a view puts the sheet away; typing in its search does not.
      wrap: message => (message._tag === 'ActivatedTab' || message._tag === 'OpenedPanel' ? ShellMessage.PickedSheetRow({ message }) : toPanels(message)),
      part,
      registryReady: model.pluginsLoaded,
      registryHeld: ShellRead.pluginUiHeld(model),
      panelTitle: panel => ShellRead.panelTitle(model, panel),
      badge: panel => badgeOf(model, panel.kind),
      unavailable: panel => RailOrganize.unavailable(model, registry, panel),
      folderIcons: RailFolderIcons.all,
      newTab: !viewer.guest(),
    })

  // The root's own `h`, with `keepAlive`: the layout keeps each panel's view alive while it moves or waits behind a tab.
  const view = (h: LayoutH<ShellMessage>, model: ShellModel) => {
    // The thread list (the threads plugin's panel) marks the row the shell shows and keeps open threads unbadged.
    shellChannel.publish({ activeThreadId: ShellRead.tabThreadId(model), openThreadIds: [...ShellRead.openThreadIdsOf(model)] })
    const item = ShellRead.currentThread(model)
    const empty = item === undefined || item.threadView.threadId === ''
    const activeKind = Layouts.activePanel(model.panels.layout)?.kind
    const context = paletteContext(model)
    const searchScreenOpen = model.panels.phone && model.search === 'screen' && model.palette.open
    const drawSheetRows = model.sidebarOpen || model.pluginsLoaded
    return (
      h.div
        .class(shellStyles.app)
        .attr('data-sidebar', model.sidebarOpen ? 'open' : 'closed')
        // The shell's controls are settled once `plugins.list` answered: a capture waits for it before pressing a row.
        .attr('data-plugins', model.pluginsLoaded ? 'loaded' : 'pending')
        // The connection on the root too: a layout without the rail (t3code's) draws no `#connection` dot, and a capture
        // still waits for the page to connect.
        .attr('data-connection', model.status)
        .children(
          // A phone draws no rail: what its bottom bar does not hold is on the More sheet the bar's More opens. The
          // layout's two parts are drawn behind the closed sheet once the plugins answered, so their chunk loads after
          // boot and a press on More only shows what is already there (1.2 s → under 0.3 s at 4× CPU slowdown).
          region(h, model, {
            name: ShellRegions.drawer,
            input: {},
            key: 'drawer',
            core: {
              'core:drawer': () =>
                model.panels.phone
                  ? sidebarView(h, model, {
                      panels: drawSheetRows ? phoneMore(h, model, 'phone-more') : null,
                      foot: railFoot(h, model, { compact: false }),
                      projects: railProjects(h, model, { compact: false }),
                      views: drawSheetRows ? phoneMore(h, model, 'phone-more-views') : null,
                      status: statusRow(h, model),
                    })
                  : null,
            },
          }),
          region(h, model, {
            name: ShellRegions.scrim,
            input: {},
            key: 'scrim',
            core: {
              'core:scrim': () =>
                model.panels.phone ? h.div.class(shellStyles.scrim).attr('aria-hidden', 'true').on('click', ShellMessage.ClosedSidebar()) : null,
            },
          }),
          h.main
            .attr('id', 'thread-view')
            .class(classes(shellStyles.main, styles.mainRegions))
            .attr('data-empty', empty ? 'true' : 'false')
            // The Search screen covers the work area; what it covers is inert, while the phone's bar stays pressable.
            .attr('inert', searchScreenOpen ? '' : undefined)
            .attr('aria-hidden', searchScreenOpen ? 'true' : undefined)
            .children(
              phoneLead(h, model),
              // A floating card while the page is not connected or runs an older build: the state, and the way back (WW6).
              region(h, model, {
                name: ShellRegions.notices,
                input: {},
                key: 'notices',
                core: {
                  'core:connection': () =>
                    connectionNotice(
                      h,
                      {
                        status: model.updateReady && model.status === 'connected' ? 'update' : model.status,
                        offlineShown: model.offlineShown,
                        nextAttempt: model.nextAttempt,
                        refused: model.connectionRefused,
                        now: model.connectionNow,
                        reconnected: model.reconnected,
                        restarted: model.restarted,
                      },
                      { retry: ShellMessage.RetriedConnection(), later: ShellMessage.DismissedUpdate() },
                    ),
                  'core:webmcp': () => webmcpStrip(h, model, false),
                  // The notices region stretches its items across the page; the frame is fixed, so its seat takes no row.
                  // The frame draws the outline and the tag a person drags, moves with the arrow keys or folds away.
                  'core:follow': () =>
                    model.follow === null
                      ? null
                      : h.div.class(styles.seat).children(
                          FollowFrame(h, {
                            key: 'follow-frame',
                            props: {
                              name: model.follow.name,
                              color: model.follow.color,
                              folded: model.follow.folded,
                              show: ShellRead.followShow(model)?.title ?? null,
                            },
                            onEmit: event =>
                              event._tag === 'Fold'
                                ? ShellMessage.FoldedFollow()
                                : event._tag === 'Show'
                                  ? ShellMessage.ShowedFollowed()
                                  : ShellMessage.Unfollowed(),
                          }),
                        ),
                  'core:rail-undo': () =>
                    model.railUndo === null
                      ? null
                      : h.div.class(styles.seat).children(
                          RailUndo(h, {
                            key: 'rail-undo',
                            props: { title: model.railUndo.title, last: model.railUndo.last },
                            onEmit: () => ShellMessage.UndidRailHide(),
                          }),
                        ),
                },
              }),
              layoutView(h, model.panels, {
                wrap: toPanels,
                panelView: panel => panelView(h, model, panel),
                // Every plugin panel's page and width handle come from the shell (golden rule 16): the kind declares
                // `pageColumn`, `PanelPage` draws the column and the one handle, and `false` leaves the pane alone.
                panelFrame: (panel, kind, body) => PanelPage(h, { panel: panel.id, kindId: kind.id, kind, children: [body] }),
                // A restored layout draws before the plugins' UI registered their kinds: until it has, a panel is loading.
                registryReady: model.pluginsLoaded,
                registryHeld: ShellRead.pluginUiHeld(model),
                knownKind: kind => model.knownKinds[kind],
                panelTitle: panel => ShellRead.panelTitle(model, panel) ?? pinnedTitle(model, panel),
                badge: panel => badgeOf(model, panel.kind),
                // A view whose plugin is gone leaves the rail; Organize rail lists it greyed with a Remove.
                unavailable: panel => RailOrganize.unavailable(model, registry, panel),
                // VP8: while the page scopes a project, a view that follows it sits in the project's apps column, not here.
                offRail: panel => Regions.offRail(registry, model, panel),
                folderIcons: RailFolderIcons.all,
                // A thread whose turn runs rings its tab's icon, from the run its panel already follows.
                busy: panel => panel.kind === shellKinds.thread && model.threads[panel.id]?.threadView.busy === true,
                // A turn parked on its own question runs nothing: the tab draws the waiting mark, not the busy ring.
                // One held back for its project's settings runs nothing either.
                waiting: panel => {
                  const item = panel.kind === shellKinds.thread ? model.threads[panel.id] : undefined
                  if (item?.threadView.answerWait === true) return 'Needs your answer'
                  const held = item?.runControl.held ?? null
                  return held === null ? undefined : held.needsYou ? 'Waits for you' : 'Waiting'
                },
                // The view's own actions, as its kind declares them, on its title row or in its sidebar's bar.
                panelActions: panel =>
                  PanelActions.of({ registry, panel, threadId: ShellRead.tabThreadId(model), run: command => ShellMessage.PressedCommand({ command }) }),
                // A thread tab's Edit title: the field in place of its title (`tab-menu.ts`).
                tabLabel: panel => (model.tabTitle?.panel === panel.id ? TabMenu.titleField(h, model.tabTitle) : null),
                // An invitation's guest may not start a thread nor read the side views: no `+` the server would refuse (M8, M9).
                newTab: !viewer.guest(),
                focusedThreadId: ShellRead.tabThreadId(model),
                unbound: panel =>
                  UnboundPanelChild(h, {
                    key: `unbound:${panel.id}`,
                    props: { panel: panel.id },
                    onEmit: {
                      Chosen: ({ threadId }) =>
                        toPanels(LayoutMessage.OpenedPanel({ kind: panel.kind, params: { ...panel.params, threadId }, panel: panel.id })),
                    },
                  }),
                // Everything moved into the sidebars or closed: the main area offers a new thread instead of a blank.
                emptyMain: () =>
                  region(h, model, {
                    name: ShellRegions.emptyMain,
                    input: {},
                    key: 'empty-main',
                    core: {
                      'core:new-thread': () =>
                        viewer.guest()
                          ? null
                          : ShellChrome.button(h, {
                              label: 'New thread',
                              icon: 'plus',
                              variant: 'secondary',
                              onClick: ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } }),
                              id: 'main-new-thread',
                            }),
                    },
                  }),
                // DSH's sidebar head over the left rail and the thread list: hide or show it, back, forward, the places
                // walked, new, palette.
                dockTop: (side, state) =>
                  side === 'left'
                    ? ShellChrome.sidebarTop(h, {
                        collapsed: state.collapsed,
                        toggle: toPanels(LayoutMessage.ToggledDock({ side: 'left' })),
                        actions: region(h, model, {
                          name: ShellRegions.sidebarTop,
                          input: {},
                          key: 'sidebar-top',
                          core: ShellChrome.sidebarTopItems(h, { historyMenu: model.historyMenu }),
                        }),
                        menu: HistoryMenu.menu(h, model),
                      })
                    : null,
                // The left rail's foot: a hairline, then its slot's items (Install, the plugins' launchers, theme, Settings,
                // connection).
                // Connected, it waits for the plugins' launchers, so the foot (its hairline) draws once at its full height
                // instead of climbing as they arrive; before that the connection dot shows how the page stands.
                railFoot: side =>
                  side === 'left' && (model.pluginsLoaded || model.status !== 'connected')
                    ? h.div
                        .class(shellStyles.railFoot)
                        .attr('data-rail-foot', '')
                        .children(railFoot(h, model, { compact: true, pick: { except: Layouts.docksOf(model.panels.layout).left.lifted ?? [] } }))
                    : null,
                // The foot launchers a person dragged up: drawn at the end of the rail's top section, in their order.
                railTop: (side, lifted) =>
                  side === 'left' && lifted.length > 0 && (model.pluginsLoaded || model.status !== 'connected')
                    ? h.div
                        .class(shellStyles.railFoot)
                        .attr('data-rail-top', '')
                        .children(railFoot(h, model, { compact: true, pick: { only: lifted }, key: 'rail-top' }))
                    : null,
                // Folded, the rail stands alone: the threads that run or need the person go over its views, so folding the
                // sidebar no longer hides both (a tile each, one `threads.atWork` read). Open, the thread list says it.
                railBelow: (side, state) =>
                  side === 'left' && state.collapsed && fills(model, ShellRegions.railThreads)
                    ? region(h, model, { name: ShellRegions.railThreads, input: {}, key: 'rail-threads', core: {} })
                    : null,
                // At the rail's top, above the launchers and the +: the projects, Discord's servers (VP8, B8). The bubbles
                // head the rail only while this layout scopes a project; scope off keeps today's rail, launchers on top.
                railHead: side =>
                  side === 'left' && model.pluginsLoaded && Regions.scopesProject(registry, model) ? railProjects(h, model, { compact: true }) : null,
                // Beside the rail: the project's apps, VP8's second column, drawn by the bubblify plugin while scope is on.
                railBeside: side => (side === 'left' && model.pluginsLoaded ? railProjectApps(h, model) : null),
              }),
            ),
          // The phone's bottom bar and the toast over it (research/mobile-nav-2026-12-15.md).
          region(h, model, {
            name: ShellRegions.phoneNav,
            input: {},
            key: 'phone-nav',
            core: {
              // The page's one toast, in the work area's last row: a phone reads it just over its bottom bar, where the
              // composer card ended, so it covers neither the send button nor the words being typed; a desktop draws it
              // fixed in the window's corner (`shell-toast.ts`).
              'core:toast': () => toastView(h, model),
              // Focus panel is one panel and its own way out: the bar steps aside with the rest of the chrome.
              'core:phone-nav': () =>
                model.panels.phone && model.panels.focused === null
                  ? PhoneNav.view(h, model, {
                      places: phoneBar(h, model),
                      inbox: PhonePlaces.inbox(registry.kinds(), model.pluginsLoaded),
                      known: PhoneNav.showsPlace(model.pluginsLoaded, kind => registry.kind(kind) !== undefined),
                      kind: kind => registry.kind(kind),
                      badge: kind => badgeOf(model, kind),
                      active: activeKind,
                      newPage: activeKind === 'thread' && empty,
                      shellActions: options.shellActions,
                    })
                  : null,
            },
          }),
          // The overlays last, in the order they stack: Settings' frame first, the `?` sheet on top of them all.
          // DSH's status bar across the window's bottom: the plugins' status items. Its input names no thread: a switch would
          // mount every item again from nothing and the bar would blink (r21); an item follows `FocusedThread` instead.
          region(h, model, {
            name: ShellRegions.statusbar,
            input: {},
            key: 'statusbar-region',
            core: {
              // A folded WebMCP pairing is the bar's first icon; the layout's own items (the layout chip) always show, so
              // the bar does too.
              // A phone draws the same items on its More sheet (`sidebar.ts`) instead of a bar under its bottom bar.
              'core:status-row': () => (model.panels.phone ? null : statusRow(h, model)),
            },
          }),
          region(h, model, {
            name: ShellRegions.overlays,
            input: {},
            key: 'overlays',
            core: {
              // DSH's tooltips for icon-only controls: one bubble for the page (`tips.ts`).
              'core:tips': () => TipsHostChild(h, { key: 'tips' }),
              // A walkthrough the person started: a ring on one control at a time and a small card beside it.
              'core:walkthrough': () => {
                const walkthrough = model.walkthrough
                if (walkthrough === null) return null
                return WalkthroughHostChild(h, {
                  key: `walkthrough:${walkthrough.id}:${walkthrough.panelId}:${walkthrough.run}`,
                  props: {
                    id: walkthrough.id,
                    title: walkthrough.title,
                    panel: walkthrough.panel,
                    panelId: walkthrough.panelId,
                    steps: walkthrough.steps,
                    step: walkthrough.step,
                  },
                  onEmit: event =>
                    Match.valueTags(event, {
                      Stepped: ({ step }) => ShellMessage.WalkthroughStepped({ step }),
                      Closed: () => ShellMessage.WalkthroughClosed(),
                      Empty: () => ShellMessage.WalkthroughEmpty(),
                    }),
                })
              },
              // The first visit's hand-over: its island reads the checklist and opens the setup page when it should.
              'core:first-visit': () => slot(h, model, { name: shellSlots.firstVisit, input: {}, key: 'first-visit' }),
              // Settings' dialog frame draws with its first open, then stays mounted so its focus trap gives the focus back
              // to the control that opened it when it closes (the sections arrive as the frame's slot).
              'core:settings': () =>
                model.settingsShown
                  ? SettingsDialogChild(h, {
                      key: 'settings-dialog',
                      props: { id: model.settings.id, open: model.settings.isOpen, expanded: model.settingsExpanded },
                      slots: { sections: settingsSections(h, model, '') },
                      onEmit: event => {
                        return Match.valueTags(event, {
                          RequestedOpen: () => ShellMessage.GotSettingsMessage({ message: SettingsDialogMessage.RequestedOpen() }),
                          RequestedClose: () => ShellMessage.GotSettingsMessage({ message: SettingsDialogMessage.RequestedClose() }),
                          ToggledSize: () => ShellMessage.ToggledSettingsSize(),
                          OpenedTab: () => ShellMessage.OpenedSettingsTab(),
                        })
                      },
                    })
                  : null,
              'core:palette': () =>
                model.panels.phone && model.search === 'screen'
                  ? searchScreenOpen
                    ? SearchScreenChild(h, {
                        key: 'search-screen',
                        props: {
                          panels: model.panels,
                          categories: [...railTileCategories],
                          palette: model.palette,
                          context,
                          needsReload: ShellRead.pluginCommandsHeld(model),
                          pluginsLoaded: model.pluginsLoaded,
                          registryHeld: ShellRead.pluginUiHeld(model),
                          focusedThreadId: ShellRead.currentThreadId(model),
                          newTab: !viewer.guest(),
                          badges: Object.fromEntries(
                            registry.kinds().flatMap(kind => {
                              const badge = badgeOf(model, kind.id)
                              return badge === undefined ? [] : [[kind.id, badge]]
                            }),
                          ),
                          titles: Object.fromEntries(
                            Object.values(model.panels.layout.panels).flatMap(panel => {
                              const title = ShellRead.panelTitle(model, panel)
                              return title === undefined ? [] : [[panel.id, title]]
                            }),
                          ),
                        },
                        onEmit: event =>
                          Match.valueTags(event, {
                            Ran: event => ShellMessage.PaletteCommandRan({ command: event.command }),
                            Closed: () => ShellMessage.ClosedPalette(),
                            Previewed: event => ShellMessage.PalettePreviewed({ command: event.command, ends: false }),
                            Unpreviewed: event => ShellMessage.PalettePreviewed({ command: event.command, ends: true }),
                            RowPinned: event => ShellMessage.PinnedSearchResult({ pin: event.pin, pinned: event.pinned }),
                            RowMoved: event => ShellMessage.MovedSearchPin({ move: event.move }),
                            Layout: event =>
                              event.message._tag === 'OpenedPanel' || event.message._tag === 'ActivatedTab'
                                ? ShellMessage.PickedSheetRow({ message: event.message })
                                : ShellMessage.GotPanelsMessage({ message: event.message }),
                          }),
                        fallback: result =>
                          result._tag === 'Failure'
                            ? h.p.attr('role', 'status').children('The search page could not load. ', HintActions.retry(h))
                            : h.div.attr('hidden', ''),
                      })
                    : null
                  : paletteFrame(h, {
                      palette: model.palette,
                      context,
                      phone: model.panels.phone,
                      needsReload: ShellRead.pluginCommandsHeld(model),
                      onClose: ShellMessage.ClosedPalette(),
                      onRan: command => ShellMessage.PaletteCommandRan({ command }),
                      onPreview: event => ShellMessage.PalettePreviewed({ command: event.command, ends: event._tag === 'Unpreviewed' }),
                      onRowPinned: event => ShellMessage.PinnedSearchResult({ pin: event.pin, pinned: event.pinned }),
                      onRowMoved: event => ShellMessage.MovedSearchPin({ move: event.move }),
                      onPinned: event => ShellMessage.GotPanelsMessage({ message: LayoutMessage.PinnedView({ kind: event.kind, pinned: event.pinned }) }),
                      pluginActions: filled(shellSlots.palette) ? slot(h, model, { name: shellSlots.palette, input: context, key: 'palette' }) : null,
                    }),
              'core:shortcuts': () => shortcuts(h, model),
              // A tab's own menu, against its tab (`tab-menu.ts`): open while the layout's menu is `tab:<panel>`.
              'core:part-menu': () => {
                const open = model.partMenu
                if (!open) return null
                const entries = Regions.parts(registry, open.slot)
                const selected = entries.find(entry => entry.id === open.item)
                if (!selected) return null
                const actions = new Map<string, { label: string; run: (label: string) => ShellMessage }>()
                const identity = { slot: open.slot, item: open.item }
                for (const entry of entries) {
                  const hidden = StatusItems.isHidden(model.regionLayout[open.slot], entry)
                  if (!entry.hideable || (entry.id !== open.item && !hidden)) continue
                  const title = model.regionLayout[open.slot]?.labels?.[entry.id] ?? entry.title ?? entry.id
                  actions.set(hidden ? `show:${entry.id}` : 'hide', {
                    label: hidden ? `Show ${title}` : `Hide ${title}`,
                    run: label => ShellMessage.HidPart({ slot: open.slot, item: entry.id, hidden: !hidden, ...(label && !hidden ? { label } : {}) }),
                  })
                }
                const origin = Regions.movedFrom(registry, model.regionLayout, selected) ?? selected
                const current = Regions.destination(registry, model.regionLayout, origin)
                for (const { slot, title } of Regions.destinations(registry, origin)) {
                  if (slot !== current)
                    actions.set(`move:${slot}`, {
                      label: `Move to ${title}`,
                      run: () => ShellMessage.MovedPart({ ...identity, destination: slot }),
                    })
                }
                if (current !== origin.slot)
                  actions.set('move:reset', {
                    label: 'Move back',
                    run: () => ShellMessage.MovedPart({ slot: origin.slot, item: origin.id, destination: origin.slot }),
                  })
                const view = Regions.viewMode(model.regionLayout, selected)
                for (const { id, title } of selected.viewModes ?? []) {
                  if (id !== view)
                    actions.set(`view:${id}`, {
                      label: `View as ${title}`,
                      run: () => ShellMessage.ChangedPartView({ ...identity, mode: id }),
                    })
                }
                if (view)
                  actions.set('default-view', {
                    label: 'Restore default view',
                    run: () => ShellMessage.ChangedPartView({ ...identity, mode: '' }),
                  })
                const items = Array.from(actions, ([value, action]) => ({ value, label: action.label }))
                return PartMenu(h, {
                  key: 'part-menu',
                  props: { items, ...open, slot: current },
                  onEmit: event =>
                    event._tag === 'Picked' ? (actions.get(event.value)?.run(event.label) ?? ShellMessage.ClosedPartMenu()) : ShellMessage.ClosedPartMenu(),
                })
              },
              'core:tab-menu': () => TabMenu.view(h, model, { chips: (panel, threadId) => headerChips(h, model, { panel, threadId }) }),
              // The page dialog draws with its first question and stays mounted, so a settled one closes with its words
              // and hands the focus back to what opened it.
              'core:dialog': () => {
                const drawn = model.dialogDrawn
                if (drawn === null) return null
                const open = model.dialog
                return PageDialogChild(h, {
                  key: 'page-dialog',
                  props: {
                    open: open !== null,
                    title: drawn.request.title,
                    body: drawn.request.body ?? '',
                    cancelLabel: drawn.request.cancelLabel ?? 'Cancel',
                    choices: drawn.request.choices,
                  },
                  onEmit: event => (open === null ? undefined : ShellMessage.AnsweredDialog({ id: open.id, choice: event.choice, by: 'human' })),
                })
              },
              // The replace sheet `page.quickactions.add` opens with four actions bound: one tap swaps a slot, Cancel
              // leaves the four as they were.
              'core:quick-actions-replace': () => {
                const replace = model.quickActionReplace
                if (replace === null) return null
                const commands = options.shellActions.loaded()?.actions()
                const hasInbox = PhonePlaces.inbox(registry.kinds(), model.pluginsLoaded) !== undefined
                const items = quickActionItems(model.quickActions.bound, commands, hasInbox)
                const asked = quickActionItems([replace.command], commands, hasInbox)[0]
                return QuickActionsReplaceChild(h, {
                  key: `quick-actions-replace:${replace.command}`,
                  props: {
                    commandLabel: asked?.label ?? replace.command,
                    selected: replace.selected,
                    items: items.map(item => ({
                      id: item.id,
                      label: item.label,
                      monogram: item.monogram,
                      ...(item.icon === undefined ? {} : { icon: item.icon }),
                    })),
                  },
                  onEmit: event =>
                    event._tag === 'Chosen' ? ShellMessage.ChoseQuickActionReplace({ index: event.index }) : ShellMessage.ClosedQuickActionReplace(),
                })
              },
            },
          }),
        )
    )
  }

  return { view, title }
}
