import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { resolveSlot, type SlotOrderable } from '@notrecode/runtime-contracts/slot-order'
import type { Panel } from '@notrecode/runtime-contracts/layout'
import type { SlotItem } from '@notrecode/docklayout/ui/body'
import type { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { makeLayoutView } from '@notrecode/docklayout/ui/view'
import type { Schema } from 'effect'
import { css } from '@notrecode/design/css'
import type { KernelClient } from '../kernel-client.ts'
import type { CommandItem } from './chrome.ts'
import type { ShellBodyRequirements, ShellRegistry } from './shell-layout.ts'
import { type RegionLayout, ShellMessage, type ShellModel } from './shell-model.ts'
import { StatusItems } from './status-items.ts'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { composerPopoverSlot, threadControls, ThreadRegions, threadCoreItems, type ThreadRegionName } from '@notrecode/threads/web/thread-regions'

/**
 * The shell's regions as slots (golden rule 1, VISION 1.30 and 10.56): every place the shell draws for itself is a
 * named slot, and its own content is one core item in it. `resolveSlot` settles the slot once per draw — over the core
 * items plus the registry's — so a plugin replaces (`replace`), reorders (`before`/`after`) or extends a region from
 * `ui.contributions` alone, and the shell's view never learns which one.
 *
 * A region and each of its items is a `display: contents` wrapper: no box, no layout, no style of its own. The shell's
 * own child rules (`shell/chrome.ts`) that a wrapper would hide are re-targeted in the shell's view (`styles.mainRegions`).
 */

/**
 * A region's settled items with `web.regions` applied: the hidden ones dropped (and the ones offered hidden,
 * `hiddenByDefault`, until `shown` names them), the ones `order` names first in that order, the rest after them as the
 * slot settled them. An id no item has is ignored, so a plugin turned off leaves no gap.
 */
const arranged = <Item extends { readonly id: string; readonly hiddenByDefault?: boolean | undefined }>(
  items: ReadonlyArray<Item>,
  prefs: RegionLayout[string] | undefined,
): ReadonlyArray<Item> => {
  const shown = items.filter(item => !StatusItems.isHidden(prefs, item))
  if (prefs === undefined) return shown
  const order = prefs.order ?? []
  const first = order.flatMap(id => shown.filter(item => item.id === id))
  return [...first, ...shown.filter(item => !order.includes(item.id))]
}

/** A region's items in slot order, before `web.regions` applied: hidden ones included, as a move and a reset read them. */
const ordered = <Item extends SlotOrderable>(items: ReadonlyArray<Item>) => resolveSlot(items).ordered

/** Whether a region draws at least one item once `web.regions` applied (a plugin off or its item hidden draws none). */
const fills = (registry: Pick<ShellRegistry, 'slotItems'>, model: Pick<ShellModel, 'regionLayout'>, name: string) =>
  arranged(ordered(placed(registry, model.regionLayout, name)), model.regionLayout[name]).length > 0

/**
 * Whether the page scopes a project (views-and-projects VP4): the layout shown turns project scope on and the projects
 * column (`shell.rail-projects`) draws, so with its plugin off or its item hidden no view follows a scoped project. The
 * shell writes it on the page as `data-layout-project-scope`.
 */
const scopesProject = (registry: Pick<ShellRegistry, 'slotItems'>, model: Pick<ShellModel, 'panels' | 'regionLayout'>) =>
  model.panels.layout.projectScope === true && fills(registry, model, ShellRegions.railProjects)

/**
 * Whether the rail's first column leaves a panel to the project's apps (VP8): while the page scopes a project and the
 * apps column (`shell.rail-project-apps`) draws, a panel whose kind declares `project: 'follows'` is that column's. Read
 * from the kind's declaration alone, so no kind is named here; the panel stays open, and scope off brings it back.
 */
const offRail = (registry: Pick<ShellRegistry, 'slotItems' | 'kind'>, model: Pick<ShellModel, 'panels' | 'regionLayout'>, panel: Panel) =>
  registry.kind(panel.kind)?.project === 'follows' && scopesProject(registry, model) && fills(registry, model, ShellRegions.railProjectApps)

const parts = (registry: Pick<ShellRegistry, 'slotItems'>, slot: string) =>
  [...coreRegionItems, ...threadCoreItems, ...registry.slotItems(slot)].filter(
    entry => entry.slot === slot && (entry.hideable || entry.destinations || entry.viewModes),
  )

type Catalog = Pick<ShellRegistry, 'slotItems'>
type Part = ReturnType<typeof parts>[number]

// Paired placements already have their own body and rank at each end.
const peerOf = (registry: Catalog, entry: Part) => {
  const peer = entry.hideable?.peer
  return (
    peer &&
    parts(registry, peer.slot).find(
      other => other.id === peer.id && other.plugin === entry.plugin && other.hideable?.peer?.slot === entry.slot && other.hideable.peer.id === entry.id,
    )
  )
}

const destinations = (registry: Catalog, entry: Part) =>
  (entry.destinations ?? []).filter(
    ({ slot }) =>
      slot !== entry.slot &&
      knownRegions.has(slot) &&
      (peerOf(registry, entry)?.slot === slot ||
        ![...coreRegionItems, ...threadCoreItems, ...registry.slotItems(slot)].some(other => other.slot === slot && other.id === entry.id)),
  )

// An unavailable target or a conflicting item restores the original placement without losing the preference.
const destination = (registry: Catalog, layout: RegionLayout, entry: Part) => {
  const target = layout[entry.slot]?.destinations?.[entry.id]
  if (!target || !destinations(registry, entry).some(option => option.slot === target)) return entry.slot
  for (const [source, prefs] of Object.entries(layout)) {
    if (
      source !== entry.slot &&
      prefs.destinations?.[entry.id] === target &&
      registry.slotItems(source).some(other => other.id === entry.id && other.destinations?.some(option => option.slot === target))
    )
      return entry.slot
  }
  return target
}

const placed = (registry: Catalog, layout: RegionLayout, slot: string) => {
  const home = registry.slotItems(slot)
  const sources = Object.entries(layout).filter(([, prefs]) => prefs.destinations && Object.values(prefs.destinations).includes(slot))
  if (!sources.length && !layout[slot]?.destinations) return home
  const incoming = sources.flatMap(([source]) =>
    registry
      .slotItems(source)
      .filter(
        entry => source !== slot && !entry.hideable?.peer && destination(registry, layout, entry) === slot && !StatusItems.isHidden(layout[source], entry),
      ),
  )
  return [...home.filter(entry => entry.hideable?.peer || destination(registry, layout, entry) === slot), ...incoming]
}

const preference = (layout: RegionLayout, slot: string, item: string, field: 'destinations' | 'views', value: string) => {
  const prefs = { ...layout[slot] }
  const choices = { ...prefs[field] }
  if (value) choices[item] = value
  else delete choices[item]
  if (Object.keys(choices).length) prefs[field] = choices
  else delete prefs[field]
  const next = { ...layout }
  if (Object.keys(prefs).length) next[slot] = prefs
  else delete next[slot]
  return next
}

export class Regions {
  static readonly parts = parts
  static readonly destinations = destinations
  static movedFrom(registry: Catalog, layout: RegionLayout, entry: Part) {
    const peer = peerOf(registry, entry)
    return peer && destination(registry, layout, peer) === entry.slot ? peer : undefined
  }
  static readonly destination = destination
  static viewMode(layout: RegionLayout, entry: Part) {
    const saved = layout[entry.slot]?.views?.[entry.id]
    return entry.viewModes?.find(mode => mode.id === saved)?.id ?? ''
  }
  static view(registry: Catalog, layout: RegionLayout, input: { slot: string; item: string; mode: string }): RegionLayout {
    const entry = parts(registry, input.slot).find(part => part.id === input.item)
    if (!entry?.viewModes || (input.mode && !entry.viewModes.some(mode => mode.id === input.mode))) return layout
    return preference(layout, input.slot, input.item, 'views', input.mode)
  }
  static move(registry: Catalog, layout: RegionLayout, input: { slot: string; item: string; destination: string }): RegionLayout {
    const entry = parts(registry, input.slot).find(part => part.id === input.item)
    if (!entry?.destinations) return layout
    const target = input.destination
    if (target === input.slot) return preference(layout, input.slot, input.item, 'destinations', '')
    const peer = peerOf(registry, entry)
    const base = peer && layout[peer.slot]?.destinations?.[peer.id] === entry.slot ? preference(layout, peer.slot, peer.id, 'destinations', '') : layout
    const next = preference(base, input.slot, input.item, 'destinations', target)
    return destination(registry, next, entry) === target ? next : layout
  }
  static visibility(
    registry: Pick<ShellRegistry, 'slotItems'>,
    layout: RegionLayout,
    input: { slot: string; item: string; hidden: boolean; label?: string | undefined },
  ): RegionLayout {
    const entry = parts(registry, input.slot).find(part => part.id === input.item)
    if (!entry?.hideable) return layout
    const other = peerOf(registry, entry)
    const next = { ...layout }
    for (const part of other ? [entry, other] : [entry]) {
      const prefs = StatusItems.toggled({ prefs: next[part.slot], entry: part, hidden: input.hidden })
      const { hidden, shown, labels: saved, ...rest } = prefs
      const labels = { ...saved }
      if (input.hidden && input.label) labels[part.id] = input.label
      else delete labels[part.id]
      const value = { ...rest, ...(Object.keys(labels).length ? { labels } : {}), ...(hidden?.length ? { hidden } : {}), ...(shown?.length ? { shown } : {}) }
      if (Object.keys(value).length === 0) delete next[part.slot]
      else next[part.slot] = value
    }
    return next
  }
  static readonly ordered = ordered
  static readonly fills = fills
  static readonly scopesProject = scopesProject
  static readonly offRail = offRail
}

/** The regions, by the name a plugin says in `contributeUi`: `shell.<part>`. */
export const ShellRegions = {
  drawer: 'shell.drawer',
  scrim: 'shell.scrim',
  notices: 'shell.notices',
  emptyMain: 'shell.empty-main',
  railFoot: 'shell.rail-foot',
  /**
   * Under the left rail's + after a hairline (Discord's server column): one place per project or space a plugin lists.
   * Its items get `compact: 'true'` on the rail and `'false'` as the phone menu's rows.
   */
  railProjects: 'shell.rail-projects',
  /**
   * Over a folded left rail, above its views (the layout's `railBelow`): the threads that run or need the person, which a
   * folded sidebar would otherwise hide. The shell has no item here, and it draws the region only while the left area
   * draws no list: open, the thread list already says what runs.
   */
  railThreads: 'shell.rail-threads',
  /** The left area's top bar after the sidebar toggle: Back, Forward and the places walked, New thread, the palette. */
  sidebarTop: 'shell.sidebar-top',
  /**
   * Beside the left rail, between it and the list (VP8's second column): the project's apps a plugin draws. The shell has
   * no item here and draws no region while nothing fills it, so the rail is today's. A desktop region only: a phone draws
   * no second column, not even in its More sheet (VP20).
   */
  railProjectApps: 'shell.rail-project-apps',
  phoneLead: 'shell.phone-lead',
  /** The row a phone's bottom bar stands in, with the page's toast over it: drawn only at phone width. */
  phoneNav: 'shell.phone-nav',
  /**
   * The places of the phone's bottom bar: the shell's Threads, Inbox and Search, and the plugins' command items between
   * them. More is no item: it leads to whatever a person took off the bar, so it always stands at the bar's end.
   */
  phoneBar: 'shell.phone-bar',
  phoneLanding: 'shell.phone-landing',
  overlays: 'shell.overlays',
  /** DSH's status bar: plugins' status items across the window's bottom (accounts, keep-awake, portals…). */
  statusbar: 'shell.statusbar',
} as const
export type ShellRegions = typeof ShellRegions

/** One region's name: what `data-ui-region` carries and what a plugin fills. */
type ShellRegionName = ShellRegions[keyof ShellRegions]

/** A region this view draws: one of the shell's, one of the thread panel's (`thread/thread-regions.ts`), the composer's popover or the status bar's items. */
const knownRegions = new Set<string>([...Object.values(ShellRegions), ...Object.values(ThreadRegions), composerPopoverSlot, StatusItems.slot])
type RegionName = ShellRegionName | ThreadRegionName | typeof composerPopoverSlot | typeof StatusItems.slot

/**
 * One core item: the shell's own content in a region, as a slot item with no source (the region draws it by id), so a
 * plugin item orders against it or replaces it.
 */
type ShellSlotItem = Omit<Extract<UiContribution, { readonly _tag: 'SlotItem' }>, 'source'>

const coreItem = (
  slot: RegionName,
  id: string,
  rank: number,
  options: { readonly when?: NonNullable<ShellSlotItem['when']>; readonly hiddenByDefault?: true } = {},
): ShellSlotItem => ({
  _tag: 'SlotItem',
  plugin: 'core',
  slot,
  id,
  rank,
  ...options,
})

/**
 * The shell's own content, as the items it stands in for. `rank` is the order the shell drew them in: Settings before
 * the palette and the `?` sheet. The model picker opens from the composer card's chip (`thread-regions.ts`).
 */
export const coreRegionItems: ReadonlyArray<ShellSlotItem> = [
  coreItem(ShellRegions.drawer, 'core:drawer', 100),
  coreItem(ShellRegions.scrim, 'core:scrim', 100),
  coreItem(ShellRegions.notices, 'core:connection', 100),
  coreItem(ShellRegions.notices, 'core:webmcp', 200),
  coreItem(ShellRegions.notices, 'core:rail-undo', 300),
  // Follow mode's bar (M2): its own seat, so a hidden rail view's Undo and a follow never cover each other's slot.
  coreItem(ShellRegions.notices, 'core:follow', 400),
  // The page's one toast: the last row of the work area, above a phone's bottom bar, and the window's corner on a desktop
  // (`shell-toast.ts`). A phone's row is where the composer card ends, so it covers neither the send button nor the words
  // being typed; a desktop's is fixed, so its region draws it wherever the page is (r6 round 5).
  coreItem(ShellRegions.phoneNav, 'core:toast', 50),
  coreItem(ShellRegions.emptyMain, 'core:new-thread', 100),
  // The app's name beside the sidebar toggle, offered hidden: a layout or a pack that draws a named sidebar head shows it.
  coreItem(ShellRegions.sidebarTop, 'core:name', 50, { hiddenByDefault: true }),
  coreItem(ShellRegions.sidebarTop, 'core:history', 100),
  coreItem(ShellRegions.sidebarTop, 'core:new-thread', 200),
  coreItem(ShellRegions.sidebarTop, 'core:palette', 300),
  // The left rail's foot, one item per control. The plugins' launchers take the ranks between: the backlog's Board 100,
  // the inbox's Notifications 300, WebMCP's Pair 400 (each plugin's `ui-metadata.ts`).
  coreItem(ShellRegions.railFoot, 'core:install', 200),
  coreItem(ShellRegions.railFoot, 'core:theme', 500),
  coreItem(ShellRegions.railFoot, 'core:settings', 600),
  coreItem(ShellRegions.railFoot, 'core:connection', 700),
  coreItem(ShellRegions.phoneNav, 'core:phone-nav', 100),
  // The phone bar's own places. The plugins' take the ranks between Inbox and Search (Usage 400), and Settings is offered
  // hidden: Page regions adds it. Page regions names them from the slot's
  // catalog entry (`slotCatalog`, `items`).
  coreItem(ShellRegions.phoneBar, 'core:threads', 100),
  coreItem(ShellRegions.phoneBar, 'core:inbox', 200),
  coreItem(ShellRegions.phoneBar, 'core:search', 900),
  coreItem(ShellRegions.phoneBar, 'core:settings', 950, { hiddenByDefault: true }),
  coreItem(ShellRegions.statusbar, 'core:status-row', 100),
  // The bar's own item among the plugins' (`statusbar.items`): `notre serve --hot`'s one word and glyph, last in the bar
  // (the plugins' items rank 0) so nothing sits to its right and a state that grows or shrinks moves nothing. It draws
  // only while this server live-updates, which is the `when` the bar's region hands it, so a server without `--hot` leaves
  // the bar to the plugins and the page carries no empty box.
  coreItem(StatusItems.slot, 'core:hot', 900, { when: [{ param: 'hot', equals: 'true' }] }),
  coreItem(ShellRegions.overlays, 'core:settings', 100),
  coreItem(ShellRegions.overlays, 'core:palette', 200),
  coreItem(ShellRegions.overlays, 'core:shortcuts', 300),
  // A tab's own menu (`tab-menu.ts`), drawn against the tab it is open for.
  coreItem(ShellRegions.overlays, 'core:tab-menu', 400),
  coreItem(ShellRegions.overlays, 'core:part-menu', 410),
  // The sheet a fifth phone quick action opens (`quick-actions-replace-view.ts`): which bound action gives way.
  coreItem(ShellRegions.overlays, 'core:quick-actions-replace', 500),
  // The page dialog last: a question stacks over every other overlay until it is answered.
  coreItem(ShellRegions.overlays, 'core:dialog', 600),
  // DSH's tooltips: one bubble for the page's icon-only controls (`tips.ts`).
  coreItem(ShellRegions.overlays, 'core:tips', 700),
  // The walkthrough the person started: a ring and a card beside one control (`walkthrough-host.ts`).
  coreItem(ShellRegions.overlays, 'core:walkthrough', 750),
  // The first visit's hand-over to the setup page, drawn by its island and nothing on screen.
  coreItem(ShellRegions.overlays, 'core:first-visit', 800),
]

const styles = {
  /** A region and each of its items: no box, so the shell's layout is the one it had. */
  contents: css.class({ display: 'contents' }),
  // A draggable item needs a box of its own (a `display: contents` element starts no drag); it centres its control as
  // the rail foot's column does.
  dragged: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center' }),
  // A plugin's item holds the square of the control it draws (`buttonClasses.iconHeader`, 30 px) only while it waits for
  // that control: the wrapper draws nothing yet, the layout's loading placeholder stands in for the item's code, or the
  // island's root carries the waiting marker (`uiWait`, `@notrecode/web-plugin`) while its first answer is on its way.
  // An item that has given that answer holds nothing, so a view that hides itself for good (a page that offers no
  // install) leaves no 30 px hole. The shell's own items and the plugins' command items draw on the first frame and hold
  // none either. Held for as long as the item lived, the square came back as a hole; held only until the code arrived, it
  // came back too early — the item's own first frames still draw nothing, and `load-steady.system.test.ts` counted the
  // foot growing and shrinking between them on every reload. Only a box of its own holds a square, and the wrapper says
  // it is such a seat with `data-ui-hold`, so a test reads the DOM rather than this object. The marker is spelled out in
  // the selectors below: the extractor folds a literal alone, so a constant would fold no rule at all.
  held: css.class({
    '&:empty': { minHeight: '30px' },
    '&:has([data-wb-body-loading])': { minHeight: '30px' },
    '&:has([data-ui-wait])': { minHeight: '30px' },
  }),
  // A status bar item: a box of its own in the row; another item dropped on it goes before it.
  // An item that draws nothing now (keep-awake while the machine is idle) takes no room and no gap in the row.
  draggedRow: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    minWidth: 0,
    '&:not(:has(:is(button, a, span, p, img, svg, [role])))': { display: 'none' },
  }),
}

type H = Html.H<ShellMessage>
type Content = View.Content<ShellMessage, KernelClient>

const toPanels = (message: Parameters<typeof ShellMessage.GotPanelsMessage>[0]['message']) => ShellMessage.GotPanelsMessage({ message })

/**
 * The item without the claim its region already settled: the layout draws one item of an already resolved slot, and its
 * own `resolveSlot` would drop an item replacing a core one, the registry holding no core item.
 */
const settled = (item: SlotItem<ShellBodyRequirements>): SlotItem<ShellBodyRequirements> => {
  const copy = { ...item }
  delete copy.replace
  return copy
}

export interface RegionOptions {
  /** The region's slot name, its `data-ui-region`. */
  readonly name: RegionName
  /** What a plugin's item receives as its `IslandParams` (the focused thread, for the threads list). */
  readonly input: Panel['params']
  /** What the items' `when` reads beside `input`, never their `IslandParams`: a change keeps the drawn items mounted. */
  readonly when?: Panel['params'] | undefined
  /** The instance key: two regions of one slot draw two instances. */
  readonly key: string
  /**
   * The key of the region's own node, when it outlives `key`: the shell's content stays mounted while the plugins' items,
   * keyed by `key`, are drawn anew. Default `key`.
   */
  readonly frame?: string | undefined
  /**
   * The shell's own content by core item id. Called only when the id resolved, so a plugin that replaced it takes its
   * place; a thunk whose own gate is shut (`filled`, a phone, an open overlay) returns null and draws nothing.
   */
  readonly core: Readonly<Record<string, () => Content | null>>
  /**
   * How this region draws a plugin's command item (`SlotItem.command`, a control with no code of its own): the rail
   * foot's 30 px square, the phone menu's row, the phone bar's place. A region with none draws no command item.
   */
  readonly command?: (item: CommandItem) => Content
  /**
   * What the region makes of an event a plugin's item emitted (the attachment row's `SendableChanged`); `undefined`
   * hands it to the layout, which opens the panel an `OpenPanel` names.
   */
  readonly onItemEvent?: ((item: string, event: Schema.Json) => ShellMessage | undefined) | undefined
  /**
   * The command items this region draws until the plugins' UI loaded, as this device last saw them (`phone-bar-cache.ts`):
   * a first paint has the places the registry brings a moment later.
   */
  readonly remembered?: ReadonlyArray<CommandItem & SlotOrderable> | undefined
  /**
   * Which of the slot's items this region draws (owner round 31: the rail's foot launchers a person lifted to its top):
   * `only` these ids in this order, or every item `except` these. Default every item.
   */
  readonly pick?: { readonly only: ReadonlyArray<string> } | { readonly except: ReadonlyArray<string> } | undefined
  /** Only the items that fold into the thread's one line (`SlotItem.folds`), or only the ones that do not. Default both. */
  readonly folds?: boolean | undefined
  /** An HTML drag data type: each item's wrapper drags its id with it, so another region of the slot takes it. */
  readonly drag?: string | undefined
  /** How a dragged item's wrapper lays out: the rail foot's column (default) or a status bar's row. */
  readonly dragAxis?: 'column' | 'row' | undefined
  /** An item of this region dropped on another one (`onto`): what the region makes of it. Needs `drag`. */
  readonly onDrop?: ((item: string, onto: string) => ShellMessage | undefined) | undefined
}

/**
 * A region's view: the slot's settled items in order, each in its own `data-ui-item` wrapper. A core id calls the
 * shell's own thunk; any other id is a plugin's, drawn by the layout as any slot item is.
 */
export const makeRegion = (options: { readonly registry: ShellRegistry }) => {
  const { registry } = options
  const itemView = makeLayoutView<ShellBodyRequirements>({ ...registry, slotItems: name => registry.slotItems(name).map(settled) })
  const region = (h: H, model: ShellModel, input: RegionOptions) => {
    const params = { ...input.input, ...input.when }
    const folded = (item: { readonly folds?: boolean | undefined; readonly id: string }) => input.folds === undefined || (item.folds === true) === input.folds
    const placement = (entry: Part | undefined) => {
      if (!entry?.hideable?.peer || !entry.destinations || input.input.threadId === '') return undefined
      if (Regions.movedFrom(registry, model.regionLayout, entry)) return entry.slot
      const target = destination(registry, model.regionLayout, entry)
      return target === entry.slot ? undefined : target
    }
    const when = (entry: Part) => {
      const target = placement(entry)
      return target ? { ...input.when, [threadControls.param]: target === ThreadRegions.composerMeter ? threadControls.meter : '' } : input.when
    }
    const visible = (entry: Part) => slotWhenHolds({ when: entry.when, params: entry.destinations ? { ...input.input, ...when(entry) } : params })
    // An item whose `when` does not hold for this region's input, core or plugin, takes no wrapper either.
    const core = [...coreRegionItems, ...threadCoreItems].filter(item => item.slot === input.name && visible(item))
    // A command item has no code of its own to stand aside: one whose operations nobody serves here takes no place.
    const items = placed(registry, model.regionLayout, input.name).filter(
      item => visible(item) && (item.command === undefined || pageOperations.serves(item.requires)),
    )
    const awaited = model.pluginsLoaded ? [] : (input.remembered ?? []).filter(known => !items.some(item => item.id === known.id))
    const settled = arranged(resolveSlot([...core, ...items, ...awaited]).ordered, model.regionLayout[input.name])
    const pick = input.pick
    const picked =
      pick === undefined
        ? settled
        : 'only' in pick
          ? pick.only.flatMap(id => settled.filter(item => item.id === id))
          : settled.filter(item => !pick.except.includes(item.id))
    const ordered = picked.filter(folded)
    // Keyed: a sibling that comes before it (the folded WebMCP strip in the status bar) would otherwise redraw the region
    // and mount every item again, reopening their reads and streams.
    const host = h.div.key(`region:${input.name}:${input.frame ?? input.key}`).class(styles.contents)
    // The part of a region that never folds is mostly empty: it names no region of nothing.
    if (input.folds === false && ordered.length === 0) return host
    return host
      .attr('data-ui-region', input.name)
      .attr('data-region-awaits', model.pluginsLoaded ? undefined : '')
      .children(
        ordered.map(item => {
          const source = items.find(entry => entry.id === item.id)
          const part = source ?? core.find(entry => entry.id === item.id)
          const slot = source?.slot ?? input.name
          const viewMode = source?.viewModes ? Regions.viewMode(model.regionLayout, source) : ''
          const content = input.core[item.id]
          const command = 'command' in item ? item.command : undefined
          // A plugin's item is drawn by its island: the code arrives after the first frame, and the island's own first
          // frames may still draw nothing (a view that waits for its first answer). Its wrapper is a seat that holds the
          // square of the control it will draw, and holds it only while it waits (`styles.held`). The shell's own items
          // (`content`) and a command draw on the first frame: neither is a seat.
          const seat = source !== undefined && content === undefined && command === undefined
          // Only a box of its own holds a square: a status bar's row and a `display: contents` wrapper draw none.
          const holds = seat && input.drag !== undefined && input.dragAxis !== 'row'
          const box = input.drag === undefined ? styles.contents : input.dragAxis === 'row' ? styles.draggedRow : styles.dragged
          const drawn = () => {
            if (content !== undefined) return content()
            if (command !== undefined) return input.command?.({ id: item.id, title: item.title, icon: item.icon, command }) ?? null
            const wrap = (message: LayoutMessage) =>
              (message._tag === 'BodyEmitted' ? input.onItemEvent?.(item.id, message.event) : undefined) ?? toPanels(message)
            const params = viewMode ? { ...input.input, viewMode } : input.input
            return itemView(h, model.panels, {
              wrap,
              slot: { name: slot, input: params, when: source ? when(source) : input.when, key: input.key, item: item.id },
            })
          }
          let wrapper = h.div
            .key(item.id)
            .class(holds ? `${box} ${styles.held}` : box)
            .attr('data-ui-item', item.id)
            .attr('data-ui-hold', holds ? '30px' : undefined)
            .attr('data-ui-view', viewMode || undefined)
            .attr('data-ui-moved', placement(part))
          if (('hideable' in item && item.hideable !== undefined) || source?.destinations || source?.viewModes) {
            const open = (x: number, y: number) => ShellMessage.OpenedPartMenu({ slot, item: item.id, x, y })
            wrapper = wrapper
              .attr('data-press-menu', '')
              .on('contextmenu', ({ x, y }) => open(x, y), { preventDefault: true })
              .on('keydown', ({ key, shift }) => (key === 'ContextMenu' || (key === 'F10' && shift) ? open(0, 0) : undefined), { preventDefault: true })
          }
          const drag = input.drag
          if (drag === undefined) return wrapper.children(drawn())
          const dragged = wrapper.draggable({ [drag]: item.id }, { effectAllowed: 'move' })
          const onDrop = input.onDrop
          return (
            onDrop === undefined
              ? dragged
              : dragged.dropTarget({ accepts: [drag], dropEffect: 'move' }).on('drop', drop => {
                  const moved = drop.data[drag]
                  return moved === undefined || moved === '' || moved === item.id ? undefined : onDrop(moved, item.id)
                })
          ).children(drawn())
        }),
      )
  }
  return { region }
}
