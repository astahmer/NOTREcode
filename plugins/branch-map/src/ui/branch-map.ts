import { Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import * as HtmlKeyboard from '@effect/ui/html/HtmlKeyboard'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Link } from '@notrecode/web-plugin/link'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { Menu } from '@notrecode/web-plugin/menu'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pageTurns } from '@notrecode/web-plugin/page-sources'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { PanelDrawn } from '@notrecode/web-plugin/panel-drawn'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Clock, Duration, Effect, Match, Queue, Schema, Stream } from 'effect'
import { type Branch, BranchMapSnapshot, branchMapRead, type BranchState, liveStates, stateRank } from '../contracts.ts'
import { type FinderHit, type FinderLane, finderLanes, type FinderRange, finderRanges, parseQuery, search } from '../finder.ts'
import { liveStacks } from '../model.ts'
import { shortAge, stateLabels } from '../navigation.ts'
import { attachCanvas, type CanvasEvent } from './canvas.ts'
import { stateColors } from './states.ts'

/**
 * The Branch map panel (approved mockup `research/branch-map-mockups-v5.html`): every agent's jj branch as one ray off
 * main, the live ones on one side and the parked ones on the other, coloured by what each needs from the person. The
 * canvas (`./canvas.ts`) draws and moves; this component holds what a person decides — the open branch, the parked fold,
 * the finder's search — in the panel's own URL state, and the details drawer and the ⌘K finder.
 *
 * It reads `branchMap.read` once, then again whenever a thread, a run or the inbox changes (their `watch` subscriptions
 * and the page's turn steps), at most every ten seconds and only while it is on screen. jj and the landing ledger have no change stream: a rewrite or a verdict with no run or
 * thread change behind it shows on the next of those, or on Refresh.
 */

const Lane = Schema.Literals(finderLanes)
const Range = Schema.Literals(['any', '24h', '7d', '30d'])
const OnOff = Schema.Literals(['on', 'off'])

/** The panel's address: a link, a reload and Back land on the same branch, search and view. Two panels keep their own. */
export const branchMapUrl = PanelUrl.make({
  plugin: 'branch-map',
  fields: {
    branch: Schema.String,
    search: Schema.String,
    lane: Schema.String,
    range: Schema.String,
    view: Schema.String,
    parked: OnOff,
  },
  defaults: { branch: '', search: '', lane: 'all', range: 'any', view: '', parked: 'off' },
})

const laneOf = (value: string): FinderLane => finderLanes.find(lane => lane === value) ?? 'all'
const rangeOf = (value: string): FinderRange => finderRanges.find(range => range.id === value)?.id ?? 'any'

const OffScreenCounts = Schema.Struct({ question: Schema.Number, conflict: Schema.Number, landing: Schema.Number, working: Schema.Number })

const Request = Schema.Struct({ kind: Schema.Literals(['none', 'focus', 'fit', 'zoomIn', 'zoomOut']), id: Schema.String, nonce: Schema.Number })

export const BranchMapMessage = UiSchema.TaggedEnum({
  /** The map, by a read that started `at` this time. */
  Loaded: { snapshot: BranchMapSnapshot, at: Schema.Number },
  Failed: { message: Schema.String },
  /** The panel came on screen, or went behind a tab. */
  Drawn: { drawn: Schema.Boolean },
  ClickedRetry: {},
  /** The panel opened, or Back and Forward moved the address: these are the choices it names now. */
  ReadUrl: {
    branch: Schema.String,
    search: Schema.String,
    lane: Schema.String,
    range: Schema.String,
    view: Schema.String,
    parked: Schema.String,
  },
  /** The canvas picked a branch (click, Enter, N), or `''` to close the drawer. */
  Selected: { id: Schema.String },
  Zoomed: { percent: Schema.Number },
  /** A person moved the map by hand: where to reopen it. */
  Moved: { view: Schema.String },
  /** How many live branches of each state the canvas leaves off screen. */
  OffScreen: { counts: OffScreenCounts },
  OpenedConversation: { id: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  /** A plugin's entry on the branch's tip revision (`MenuItem` on `revision`, "Open in viewer"): the page runs its command. */
  PickedEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  ClickedCount: { state: Schema.String },
  ClickedZoom: { kind: Schema.Literals(['fit', 'zoomIn', 'zoomOut']) },
  ToggledLegend: {},
  ToggledMenu: { open: Schema.Boolean },
  ToggledParked: {},
  /** A branch in the drawer's stack: open it and fly there. */
  ClickedStackRow: { id: Schema.String },
  OpenedFinder: {},
  ClosedFinder: {},
  TypedSearch: { value: Schema.String },
  PickedLane: { lane: Schema.String },
  PickedRange: { range: Schema.String },
  HighlightedHit: { index: Schema.Number },
  PickedHit: { index: Schema.Number },
  Ignored: {},
})
type BranchMapMessage = typeof BranchMapMessage.Type

const CanvasArgs = Schema.Struct({
  snapshot: Schema.NullOr(BranchMapSnapshot),
  orientation: Schema.Literal('auto'),
  selected: Schema.String,
  filter: Schema.String,
  request: Request,
  saved: Schema.String,
})

/** The canvas, while its host is on the page: it follows the args the view gives it and reports what a person did. */
export const BranchMapCanvas = Mount.makeStream('BranchMapCanvas', { args: CanvasArgs }, (host: HTMLElement, args, changes) =>
  Stream.callback<CanvasEvent>(queue =>
    Effect.gen(function* () {
      const canvas = yield* Effect.acquireRelease(
        Effect.sync(() => attachCanvas(host, args, event => Queue.offerUnsafe(queue, event))),
        attached => Effect.sync(() => attached.detach()),
      )
      yield* changes.pipe(
        Stream.runForEach(next => Effect.sync(() => canvas.update(next))),
        Effect.forkScoped,
      )
    }),
  ),
)

const messageOf = (event: CanvasEvent): BranchMapMessage =>
  Match.valueTags(event, {
    Selected: selected => BranchMapMessage.Selected({ id: selected.id }),
    Zoomed: zoomed => BranchMapMessage.Zoomed({ percent: zoomed.percent }),
    Moved: moved => BranchMapMessage.Moved({ view: moved.view }),
    OffScreen: off => BranchMapMessage.OffScreen({ counts: off.counts }),
    OpenedConversation: opened => BranchMapMessage.OpenedConversation({ id: opened.id }),
    OpenedFinder: () => BranchMapMessage.OpenedFinder(),
    Focused: () => BranchMapMessage.Ignored(),
  })

/** Tab turns the finder's lane; the combobox owns the arrows, Enter and Esc. */
const finderKey = (input: { readonly key: string; readonly shift: boolean; readonly lane: FinderLane }): BranchMapMessage | undefined => {
  if (input.key !== 'Tab') return undefined
  const step = input.shift ? finderLanes.length - 1 : 1
  return BranchMapMessage.PickedLane({ lane: finderLanes[(finderLanes.indexOf(input.lane) + step) % finderLanes.length] ?? 'all' })
}

const BranchMapModel = Schema.Struct({
  snapshot: Schema.NullOr(BranchMapSnapshot),
  error: Schema.String,
  /** The reads a person asked for with Retry: each one starts the map's read anew. */
  asked: Schema.Number,
  /** When the read behind `snapshot` started; null before the first answer and for a Retry, which waits for nothing. */
  readAt: Schema.NullOr(Schema.Number),
  drawn: Schema.Boolean,
  selected: Schema.String,
  filter: Schema.String,
  zoom: Schema.Number,
  request: Request,
  view: Schema.String,
  offScreen: OffScreenCounts,
  legend: Schema.Boolean,
  /** The ⋯ menu is open. */
  menu: Schema.Boolean,
  /** Idle and landed branches drawn too; folded into one count by default. */
  parked: Schema.Boolean,
  finder: Schema.Boolean,
  search: Schema.String,
  lane: Lane,
  range: Range,
})
type BranchMapModel = typeof BranchMapModel.Type

const styles = {
  panel: css.class({ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, boxSizing: 'border-box' }),
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    // 390 px holds the counts, Find, Fit and ⋯ on one line only with tighter gaps: the 44 px targets keep their size.
    phone: { gap: 0.25, paddingInline: 1 },
  }),
  counts: css.class({ display: 'inline-flex', flexWrap: 'nowrap', gap: 0.25, minWidth: 0 }),
  count: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active' },
    '&[data-zero="true"]': { color: 'fg-subtle' },
    '&[data-zero="true"] > span[aria-hidden]': { opacity: 0.4 },
    phone: { minHeight: 'tap' },
  }),
  countNumber: css.class({ fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums' }),
  countLabel: css.class({ color: 'fg-muted', phone: { display: 'none' }, paneCompact: { display: 'none' } }),
  countOff: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', phone: { display: 'none' }, paneCompact: { display: 'none' } }),
  dot: css.class({ display: 'inline-block', flex: 'none', width: '8px', height: '8px', borderRadius: 'round' }),
  spacer: css.class({ flex: '1 1 auto' }),
  zoom: css.class({
    minWidth: '40px',
    textAlign: 'center',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    paneCompact: { display: 'none' },
    phone: { display: 'none' },
  }),
  zoomGroup: css.class({ display: 'inline-flex', alignItems: 'center' }),
  /** A control the ⋯-less narrow bar leaves to the keyboard, the wheel and a pinch. */
  wideOnly: css.class({ paneCompact: { display: 'none' }, phone: { display: 'none' } }),
  more: css.class({ display: 'inline-flex' }),
  wideKbd: css.class({
    marginInlineStart: '6px',
    fontFamily: 'mono',
    fontSize: 'xs',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xs',
    color: 'fg-muted',
    paneCompact: { display: 'none' },
    phone: { display: 'none' },
  }),
  kbd: css.class({
    fontFamily: 'mono',
    fontSize: 'xs',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xs',
    color: 'fg-muted',
  }),
  notice: css.class({ margin: 0, paddingBlock: 0.5, paddingInline: 1.5, color: 'fg-muted', fontSize: 'xs' }),
  stage: css.class({
    position: 'relative',
    display: 'flex',
    flex: '1 1 auto',
    minHeight: '240px',
    overflow: 'hidden',
    paneCompact: { flexDirection: 'column' },
    phone: { flexDirection: 'column' },
  }),
  canvas: css.class({ position: 'relative', flex: '1 1 auto', minWidth: 0, backgroundColor: 'bg', userSelect: 'none' }),
  drawer: css.class({
    flex: 'none',
    width: '360px',
    maxWidth: '100%',
    overflowY: 'auto',
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    backgroundColor: 'bg-raised',
    paneCompact: {
      width: 'auto',
      height: '50%',
      borderLeftWidth: 0,
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
    },
    phone: {
      width: 'auto',
      height: '50%',
      borderLeftWidth: 0,
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
    },
  }),
  drawerSection: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    paddingBlock: 1.5,
    paddingInline: 2,
    paneCompact: { paddingBlock: 1.25, paddingInline: 1.5 },
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  drawerHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  drawerTitle: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    margin: 0,
    fontSize: 'md',
    fontWeight: 'semibold',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  }),
  threadTitle: css.class({ margin: 0, minWidth: 0, fontSize: 'sm', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }),
  open: css.class({ alignSelf: 'flex-start' }),
  entries: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  stackName: css.class({ minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }),
  sub: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  heading: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  question: css.class({ margin: 0, paddingInline: 1.25, borderLeftWidth: '2px', borderLeftStyle: 'solid', borderLeftColor: 'warning', fontSize: 'sm' }),
  stackRow: css.class({
    display: 'grid',
    gridTemplateColumns: '10px minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '28px',
    paddingInline: 0.75,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-current="true"]': { backgroundColor: 'bg-active', fontWeight: 'semibold' },
    phone: { minHeight: 'tap' },
  }),
  muted: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  tree: css.class({ color: 'fg-subtle', fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'pre' }),
  revision: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'baseline',
    gap: 1,
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  changeId: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted' }),
  prefix: css.class({ color: 'warning-ink', fontWeight: 'semibold' }),
  finder: css.class({
    position: 'absolute',
    zIndex: 3,
    top: '8px',
    left: '8px',
    width: 'min(600px, calc(100% - 16px))',
    maxHeight: 'calc(100% - 16px)',
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    overflow: 'hidden',
  }),
  finderInput: css.class({
    width: '100%',
    boxSizing: 'border-box',
    paddingBlock: 1.5,
    paddingInline: 1.75,
    borderWidth: 0,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    outline: 'none',
  }),
  finderBar: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 1, paddingBlock: 0.75, paddingInline: 1.25 }),
  finderList: css.class({ overflowY: 'auto', paddingBottom: 0.5 }),
  group: css.class({
    display: 'flex',
    justifyContent: 'space-between',
    paddingTop: 1,
    paddingInline: 1.75,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  hit: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    boxSizing: 'border-box',
    minHeight: '32px',
    paddingInline: 1.75,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    '&[data-highlighted]': { backgroundColor: 'bg-active' },
    phone: { minHeight: 'tap' },
  }),
  hitMain: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  }),
  empty: css.class({ margin: 0, padding: 1.75, color: 'fg-muted', fontSize: 'sm' }),
  legend: css.class({
    position: 'absolute',
    zIndex: 3,
    top: '8px',
    right: '8px',
    display: 'grid',
    gridTemplateColumns: 'auto 1fr',
    gap: 0.75,
    maxWidth: 'min(340px, calc(100% - 16px))',
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    fontSize: 'xs',
  }),
}

const BranchMapDef = Html.component({ name: 'BranchMap', model: BranchMapModel, message: BranchMapMessage, events: IslandEvents })

const counted: ReadonlyArray<BranchState> = ['question', 'conflict', 'landing', 'working']

const offScreenOf = (model: BranchMapModel, state: BranchState): number =>
  state === 'question' || state === 'conflict' || state === 'landing' || state === 'working' ? model.offScreen[state] : 0

const branchesOf = (model: BranchMapModel): ReadonlyArray<Branch> => model.snapshot?.branches ?? []
const parkedCount = (model: BranchMapModel) => branchesOf(model).filter(branch => !liveStates.has(branch.state)).length

/** One folded copy per read, so the canvas sees the same snapshot until the read or the fold changes. */
const folded = new WeakMap<BranchMapSnapshot, BranchMapSnapshot>()
const drawnOf = (model: BranchMapModel): BranchMapSnapshot | null => {
  const snapshot = model.snapshot
  if (snapshot === null || model.parked) return snapshot
  const known = folded.get(snapshot)
  if (known !== undefined) return known
  const live = { ...snapshot, branches: [...liveStacks(snapshot.branches)] }
  folded.set(snapshot, live)
  return live
}

/** The finder's hits for this model, flat in the order they are drawn, with their groups. */
const finderResults = (model: BranchMapModel) => {
  const branches = branchesOf(model)
  const now = model.snapshot?.readAt ?? 0
  const groups = search({
    query: parseQuery(model.search, model.range, now),
    lane: model.lane,
    branches: branches.map(branch => ({
      id: branch.id,
      name: branch.name,
      threadTitle: branch.thread?.title ?? null,
      rank: stateRank(branch.state),
      at: branch.tipAt,
    })),
    revisions: branches.flatMap(branch =>
      branch.revisions.map(revision => ({
        branch: branch.id,
        changeId: revision.changeId,
        commitId: revision.commitId,
        title: revision.title,
        description: revision.title,
        at: revision.at,
        files: [],
      })),
    ),
  })
  return { groups, hits: groups.flatMap(group => group.hits) }
}

const fly = (model: BranchMapModel, kind: typeof Request.Type.kind, id = '') => ({ kind, id, nonce: model.request.nonce + 1 })

const dot = BranchMapDef.fragment((h, state: BranchState) =>
  h.span.attr('aria-hidden', 'true').class(styles.dot).style({ backgroundColor: stateColors[state] }),
)

/** The ⋯ menu's rows: the keys and a reload; the bar keeps only what is read or pressed often. */
const menuValues = { legend: 'legend', refresh: 'refresh' } as const

const pickedMenu = (value: string): BranchMapMessage | undefined => {
  if (value === menuValues.legend) return BranchMapMessage.ToggledLegend()
  return value === menuValues.refresh ? BranchMapMessage.ClickedRetry() : undefined
}

const moreMenu = BranchMapDef.fragment((h, model: BranchMapModel) => {
  const actions = [
    { value: menuValues.legend, label: model.legend ? 'Hide keys and legend' : 'Keys and legend' },
    { value: menuValues.refresh, label: 'Refresh' },
  ]
  return Menu(h, {
    key: 'branch-map-more',
    props: { open: model.menu, items: actions, side: 'bottom', align: 'end' },
    onEmit: {
      Picked: ({ value }) => pickedMenu(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => BranchMapMessage.ToggledMenu({ open: true }),
      RequestedClose: () => BranchMapMessage.ToggledMenu({ open: false }),
    },
    view: menu => {
      return h.span.class(styles.more).children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('data-branch-map-more', '')
          .attr('aria-label', 'Map options')
          .attr('data-tip', 'Map options')
          .attr('data-tip-side', 'bottom')
          .class(buttonClasses.ghostSm)
          .children(h.span.attr('aria-hidden', 'true').children('⋯')),
        menu.positioner(h.div.class(headerChip.positioner)).children(
          menu
            .popup(h.div.class(headerChip.popup))
            .attr('aria-label', 'Map options')
            .children(
              ...actions.map(action =>
                menu.item({ element: h.div, value: action.value }).attr('data-branch-map-action', action.value).class(headerChip.entry).children(action.label),
              ),
            ),
        ),
      )
    },
  })
})

/**
 * The bar, after GitKraken's and VS Code's graph toolbars and Linear's view header: the state counts lead (what needs
 * the person), then Find, the zoom group and one ⋯ for how the map is drawn. The panel title already names the map.
 */
const bar = BranchMapDef.fragment((h, model: BranchMapModel) => {
  const branches = branchesOf(model)
  const parked = parkedCount(model)
  const locked = branches.some(branch => branch.id === model.selected)
  const reason = 'Close branch details to zoom or fit the map'
  return h.div
    .attr('data-branch-map-bar', '')
    .class(styles.bar)
    .children(
      h.div.class(styles.counts).children(
        ...counted.map(state => {
          const count = branches.filter(branch => branch.state === state).length
          const off = offScreenOf(model, state)
          return h.button
            .key(state)
            .attr('type', 'button')
            .attr('data-branch-count', state)
            .attr('data-zero', String(model.snapshot !== null && count === 0))
            .attr('aria-pressed', String(model.filter === state))
            .attr('aria-label', `${count} ${stateLabels[state]}${off > 0 ? `, ${off} off-screen` : ''}`)
            .attr('data-tip', `Show what is ${stateLabels[state]}`)
            .class(styles.count)
            .on('click', BranchMapMessage.ClickedCount({ state }))
            .children(
              dot(h, state),
              h.b.class(styles.countNumber).children(model.snapshot === null ? '?' : String(count)),
              h.span.class(styles.countLabel).children(stateLabels[state]),
              off > 0 ? h.span.attr('data-branch-count-off', state).attr('aria-hidden', 'true').class(styles.countOff).children(`+${off}`) : [],
            )
        }),
        model.snapshot === null || parked === 0
          ? []
          : h.button
              .attr('type', 'button')
              .attr('data-branch-map-parked', '')
              .attr('aria-pressed', String(model.parked))
              .attr('aria-label', `${parked} inactive`)
              .attr('data-tip', model.parked ? 'Fold the idle and landed branches away' : 'Draw the idle and landed branches too')
              .class(styles.count)
              .on('click', BranchMapMessage.ToggledParked())
              .children(dot(h, 'idle'), h.b.class(styles.countNumber).children(String(parked)), h.span.class(styles.countLabel).children('inactive')),
      ),
      h.span.class(styles.spacer),
      h.button
        .attr('type', 'button')
        .attr('data-branch-map-find', '')
        .attr('aria-label', 'Find')
        .attr('data-tip', 'Find a branch or revision (⌘K)')
        .class(buttonClasses.ghostSm)
        .on('click', BranchMapMessage.OpenedFinder())
        .children('Find', h.kbd.class(styles.wideKbd).children('⌘K')),
      h.div
        .attr('role', 'group')
        .attr('aria-label', 'Zoom')
        .class(styles.zoomGroup)
        .children(
          h.button
            .attr('type', 'button')
            .disabled(locked)
            .attr('aria-label', locked ? `Zoom out. ${reason}` : 'Zoom out')
            .attr('data-tip', locked ? reason : 'Zoom out')
            .class(`${buttonClasses.ghostSm} ${styles.wideOnly}`)
            .on('click', BranchMapMessage.ClickedZoom({ kind: 'zoomOut' }))
            .children('−'),
          h.span.attr('data-branch-map-zoom', '').class(styles.zoom).children(`${model.zoom}%`),
          h.button
            .attr('type', 'button')
            .disabled(locked)
            .attr('aria-label', locked ? `Zoom in. ${reason}` : 'Zoom in')
            .attr('data-tip', locked ? reason : 'Zoom in')
            .class(`${buttonClasses.ghostSm} ${styles.wideOnly}`)
            .on('click', BranchMapMessage.ClickedZoom({ kind: 'zoomIn' }))
            .children('+'),
          h.button
            .attr('type', 'button')
            .attr('data-branch-map-fit', '')
            .disabled(locked)
            .attr('aria-label', locked ? `Fit. ${reason}` : 'Fit')
            .attr('data-tip', locked ? reason : 'Fit the map (0)')
            .class(buttonClasses.ghostSm)
            .on('click', BranchMapMessage.ClickedZoom({ kind: 'fit' }))
            .children('Fit'),
        ),
      moreMenu(h, model),
    )
})

/** The stack the branch belongs to, from the branch on main up, each row indented under the one it stands on. */
const stackRows = (branches: ReadonlyArray<Branch>, selected: Branch) => {
  const byId = new Map(branches.map(branch => [branch.id, branch]))
  let root = selected
  for (let parent = byId.get(root.parent ?? ''); parent !== undefined; parent = byId.get(parent.parent ?? '')) root = parent
  const rows: Array<{ readonly branch: Branch; readonly depth: number }> = []
  const walk = (branch: Branch, depth: number) => {
    rows.push({ branch, depth })
    for (const child of branches.filter(each => each.parent === branch.id).toSorted((a, b) => a.forkAt - b.forkAt)) walk(child, depth + 1)
  }
  walk(root, 0)
  return rows
}

/**
 * The entries plugins add to a revision (VS Code's `scm/history/item/context`, the VCS history's own row menu), on the
 * branch's tip: the code viewer's "Open in viewer" and "Open all branch changes in viewer". The trunk fact is the
 * commit a branch's changes are counted from, not the bookmark's label.
 */
const tipEntries = (model: BranchMapModel, branch: Branch) => {
  const tip = branch.revisions[0]
  if (model.snapshot === null || tip === undefined) return []
  return pageMenuItems.entries({
    menu: 'revision',
    facts: { root: model.snapshot.root, revision: tip.commitId, trunk: model.snapshot.trunkCommit ?? '' },
  })
}

const drawer = BranchMapDef.fragment((h, model: BranchMapModel, branch: Branch) => {
  const branches = branchesOf(model)
  const now = model.snapshot?.readAt ?? 0
  const entries = tipEntries(model, branch)
  return h.aside
    .attr('data-branch-map-drawer', branch.id)
    .attr('aria-label', `Details of ${branch.name}`)
    .class(styles.drawer)
    .children(
      h.div.class(styles.drawerSection).children(
        h.div.class(styles.drawerHead).children(
          h.h2.attr('data-tip', branch.name).class(styles.drawerTitle).children(branch.name),
          h.button
            .attr('type', 'button')
            .attr('aria-label', 'Close details')
            .attr('data-branch-map-close', '')
            .class(buttonClasses.ghostSm)
            .on('click', BranchMapMessage.Selected({ id: '' }))
            .children('×'),
        ),
        h.p
          .attr('data-branch-map-state', branch.state)
          .class(styles.sub)
          .children(
            dot(h, branch.state),
            stateLabels[branch.state],
            '·',
            `${shortAge(branch.tipAt, now)} ago`,
            '·',
            branch.kind === 'bookmark' ? 'bookmark' : 'workspace',
          ),
      ),
      h.div.class(styles.drawerSection).children(
        branch.thread === null
          ? h.p.class(styles.sub).children('No thread holds this branch.')
          : [
              h.p.attr('data-branch-map-thread', '').attr('data-tip', branch.thread.title).class(styles.threadTitle).children(branch.thread.title),
              Link.on(h.button.attr('type', 'button').attr('data-branch-map-open', branch.thread.id).class(`${buttonClasses.primarySm} ${styles.open}`), {
                as: 'button',
                activate: intent => BranchMapMessage.OpenedConversation({ id: branch.id, intent }),
              }).children('Open thread', ' ', h.kbd.class(styles.kbd).children('O')),
            ],
        entries.length === 0
          ? []
          : h.div
              .attr('data-branch-map-entries', '')
              .class(styles.entries)
              .children(
                ...entries.map(entry =>
                  h.button
                    .key(entry.value)
                    .attr('type', 'button')
                    .attr('data-branch-map-entry', entry.value)
                    .class(buttonClasses.secondarySm)
                    .on('click', BranchMapMessage.PickedEntry(pageMenuItems.runArgs(entry)))
                    .children(entry.label),
                ),
              ),
        branch.question === null
          ? []
          : h.div.children(
              h.p.class(styles.heading).children('Waiting on you'),
              h.p.attr('data-branch-map-question', '').class(styles.question).children(branch.question),
            ),
      ),
      h.div.class(styles.drawerSection).children(
        h.p.class(styles.heading).children('Stack'),
        h.div.attr('role', 'list').children(
          h.div
            .attr('role', 'listitem')
            .class(styles.stackRow)
            .children(
              h.span.class(styles.dot).style({ backgroundColor: 'var(--notre-color-accent)' }),
              h.span.class(styles.muted).children(model.snapshot?.trunk ?? 'main'),
              h.span,
            ),
          ...stackRows(branches, branch).map(row =>
            h.button
              .key(row.branch.id)
              .attr('type', 'button')
              .attr('role', 'listitem')
              .attr('data-branch-map-stack', row.branch.id)
              .attr('aria-current', String(row.branch.id === branch.id))
              .class(styles.stackRow)
              .on('click', BranchMapMessage.ClickedStackRow({ id: row.branch.id }))
              .children(
                dot(h, row.branch.state),
                h.span
                  .attr('data-tip', row.branch.name)
                  .class(styles.stackName)
                  .children(h.span.class(styles.tree).children(`${'  '.repeat(row.depth)}${row.depth > 0 ? '└ ' : ''}`), row.branch.name),
                h.span.class(styles.muted).children(`${row.branch.revisions.length} · ${shortAge(row.branch.tipAt, now)}`),
              ),
          ),
        ),
      ),
      h.div.class(styles.drawerSection).children(
        h.p.class(styles.heading).children(`Revisions · ${branch.revisions.length} not on ${model.snapshot?.trunk ?? 'main'}`),
        ...branch.revisions.map(revision =>
          h.div
            .key(revision.changeId)
            .attr('data-branch-map-revision', revision.changeId)
            .class(styles.revision)
            .children(
              h.span
                .class(styles.changeId)
                .children(h.span.class(styles.prefix).children(revision.uniquePrefix), revision.changeId.slice(revision.uniquePrefix.length, 8)),
              h.span.children(revision.title === '' ? '(no description)' : revision.title, revision.conflict ? ' · conflicted' : ''),
              h.span.class(styles.muted).children(shortAge(revision.at, now)),
            ),
        ),
      ),
    )
})

const hitValue = (hit: FinderHit) => `${hit._tag}:${hit.branch}:${hit._tag === 'Branch' ? '' : hit.changeId}`

const hitBody = BranchMapDef.fragment((h, model: BranchMapModel, hit: FinderHit) => {
  const branch = branchesOf(model).find(each => each.id === hit.branch)
  const now = model.snapshot?.readAt ?? 0
  const revision = hit._tag === 'Branch' ? undefined : branch?.revisions.find(each => each.changeId === hit.changeId)
  const body =
    hit._tag === 'Branch' || revision === undefined
      ? [
          branch === undefined ? [] : dot(h, branch.state),
          h.span
            .class(styles.hitMain)
            .children(h.span.children(branch?.name ?? hit.branch), branch?.thread == null ? [] : h.span.class(styles.muted).children(branch.thread.title)),
          h.span.class(styles.muted).children(branch === undefined ? '' : `${stateLabels[branch.state]} · ${shortAge(branch.tipAt, now)}`),
        ]
      : [
          h.span
            .class(styles.changeId)
            .children(h.span.class(styles.prefix).children(revision.uniquePrefix), revision.changeId.slice(revision.uniquePrefix.length, 8)),
          h.span
            .class(styles.hitMain)
            .children(
              h.span.children(h.span.class(styles.changeId).children(revision.commitId.slice(0, 8)), ' ', revision.title),
              h.span.class(styles.muted).children(`on ${branch?.name ?? ''}`),
            ),
          h.span.class(styles.muted).children(shortAge(revision.at, now)),
        ]
  return body
})

const laneLabels = { all: 'All', branch: 'Branches', revision: 'Revisions', file: 'Files' } as const satisfies Record<FinderLane, string>
const groupLabels = { branch: 'Branches', revision: 'Revisions', file: 'Files' } as const

const searchRef = Html.ref('BranchMapSearch', 'input')

const finder = BranchMapDef.fragment((h, model: BranchMapModel) => {
  const { groups, hits } = finderResults(model)
  const items = hits.map(hit => ({ value: hitValue(hit), label: hit.branch }))
  const values = items.map(item => item.value)
  const inline = parseQuery(model.search, model.range, model.snapshot?.readAt ?? 0).inline
  return Combobox(h, {
    key: 'branch-map-finder',
    props: { open: true, inputValue: model.search, items, value: null, filter: 'none', inline: true, autoHighlight: true, id: 'branch-map-search' },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: ({ reason }) => (reason === 'escape-key' ? BranchMapMessage.ClosedFinder() : undefined),
      Picked: ({ value }) => {
        const index = typeof value === 'string' ? values.indexOf(value) : -1
        return index < 0 ? undefined : BranchMapMessage.PickedHit({ index })
      },
      RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? BranchMapMessage.TypedSearch({ value: inputValue }) : undefined),
      // Moving through the results with the keys flies the map to each one, so a person sees where it is before picking it.
      Highlighted: ({ index, reason }) => (reason === 'keyboard' ? BranchMapMessage.HighlightedHit({ index }) : undefined),
      Settled: () => undefined,
    },
    view: combobox =>
      h.div
        .attr('data-branch-map-finder', '')
        .attr('role', 'dialog')
        .attr('aria-label', 'Find a branch or revision')
        .class(styles.finder)
        .children(
          combobox
            .input(h.input)
            .attr('aria-label', 'Find')
            .attr('placeholder', 'Branch, change id, commit id, title, thread…  after:3d before:2026-12-10')
            .attr('autocomplete', 'off')
            .attr('spellcheck', 'false')
            .ref(searchRef)
            .attr('data-branch-map-search', '')
            .class(styles.finderInput)
            .on('keydown', ({ key, shift }) => finderKey({ key, shift, lane: model.lane }), { preventDefault: true }),
          h.div.class(styles.finderBar).children(
            PanelParts.segmented(h, {
              label: 'Lane',
              value: model.lane,
              options: finderLanes.filter(lane => lane !== 'file').map(lane => ({ value: lane, label: laneLabels[lane] })),
              onPick: lane => BranchMapMessage.PickedLane({ lane }),
              marker: 'data-branch-map-lane',
            }),
            inline.length > 0
              ? h.span.attr('data-branch-map-inline', '').class(panelClasses.chip).children(inline.join(' '))
              : PanelParts.segmented(h, {
                  label: 'Time',
                  value: model.range,
                  options: finderRanges.map(range => ({ value: range.id, label: range.label })),
                  onPick: range => BranchMapMessage.PickedRange({ range }),
                  marker: 'data-branch-map-range',
                }),
          ),
          groups.length === 0
            ? h.p.class(styles.empty).children('No match in this range')
            : combobox.list(h.div.class(styles.finderList)).children(
                ...groups.flatMap(group => [
                  h.div
                    .key(`group-${group.lane}`)
                    .class(styles.group)
                    .children(
                      h.span.children(groupLabels[group.lane]),
                      h.span.children(group.total > group.hits.length ? `${group.hits.length} of ${group.total}` : String(group.total)),
                    ),
                  ...group.hits.map(hit =>
                    combobox
                      .item({ element: h.div, value: hitValue(hit) })
                      .attr('data-branch-map-hit', hit.branch)
                      .class(styles.hit)
                      .children(...hitBody(h, model, hit)),
                  ),
                ]),
              ),
        ),
  })
})

const legend = BranchMapDef.fragment(h => {
  const key = (keys: string, text: string) => [h.span.children(h.kbd.class(styles.kbd).children(keys)), h.span.children(text)]
  return h.div
    .attr('data-branch-map-legend', '')
    .attr('role', 'note')
    .class(styles.legend)
    .children(
      ...(['question', 'conflict', 'landing', 'working', 'idle', 'landed'] as const).flatMap(state => [dot(h, state), h.span.children(stateLabels[state])]),
      ...key('← → ↑ ↓', 'next branch that way'),
      ...key('Alt + arrows', 'parent, child, siblings'),
      ...key('↵', 'open details'),
      ...key('O', 'open the thread'),
      ...key('N', 'next waiting on you'),
      ...key('F', 'zoom to the focused branch'),
      ...key('0', 'fit the map'),
      ...key('⌘K', 'find'),
    )
})

const sourceWords = { runs: 'who is working', questions: 'who waits on you', landing: 'what is landing', vcs: 'the revisions' } as const

/** Opening a branch flies there; a parked one unfolds the parked branches first, so the flight has somewhere to land. */
const select = (model: BranchMapModel, id: string) => {
  const target = branchesOf(model).find(branch => branch.id === id)
  const parked = model.parked || (target !== undefined && !liveStates.has(target.state))
  return { selected: id, parked, request: id === '' ? model.request : fly(model, 'focus', id) }
}
const unfolded = (model: BranchMapModel, next: { readonly parked: boolean }) => (next.parked === model.parked ? {} : { parked: 'on' as const })

/**
 * `branchMap.read` runs jj several times and takes the lock every agent of the repository shares: at least this long
 * between two reads.
 */
const betweenReads = Duration.seconds(10)

/** jj waits for that lock behind every other agent, so a read that is only queued must not count as lost. */
const slowestRead = Duration.minutes(1)

/** Everything that can change the map: threads, runs, the inbox and this page's turns. */
const mapChanges = Stream.merge(
  changeEvents({ watch: ['threads.watch', 'runs.watch', 'inbox.changes'] }),
  pageTurns.steps.pipe(
    Stream.as(undefined),
    Stream.catchCause(() => Stream.empty),
  ),
)

/**
 * The map of this panel's thread, else the page's focused thread, else the server's own project, while it is drawn: read
 * at once, then after changes and never sooner than `betweenReads` after the read before it. Changes in between fold into
 * the next read. `last` is when the map last read, null for a map that just opened: one that comes back waits the rest of
 * that time, then catches up on what it missed.
 */
export const branchMapReads = (last: number | null) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const focused = yield* FocusedThread
      const read = Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis
        const thread = params['threadId'] ?? focused.current()
        const snapshot = yield* client.invoke(branchMapRead, thread === '' ? {} : { thread })

        return BranchMapMessage.Loaded({ snapshot, at })
      })

      return LiveRead.follow({
        changes: mapChanges,
        read,
        failed: error => BranchMapMessage.Failed({ message: describeError(error) }),
        rest: { atLeast: betweenReads, since: last },
        answersWithin: slowestRead,
      })
    }),
  )

export const branchMapDrawn = PanelDrawn({}).pipe(Mount.map(drawn => BranchMapMessage.Drawn({ drawn })))

export const BranchMapNoDeps = BranchMapDef.make({
  init: $ =>
    $.set({
      snapshot: null,
      error: '',
      asked: 0,
      readAt: null,
      drawn: true,
      selected: '',
      filter: '',
      zoom: 100,
      request: { kind: 'none', id: '', nonce: 0 },
      view: '',
      offScreen: { question: 0, conflict: 0, landing: 0, working: 0 },
      legend: false,
      menu: false,
      parked: false,
      finder: false,
      search: '',
      lane: 'all',
      range: 'any',
    }).run(branchMapUrl.load(values => BranchMapMessage.ReadUrl(values))),
  update: {
    Loaded: ($, { snapshot, at }) => $.evolve({ snapshot, readAt: at, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Drawn: ($, { drawn }) => $.evolve({ drawn }),
    ClickedRetry: $ => $.evolve({ error: '', readAt: null, asked: $.model.asked + 1 }),
    // The map's own state rides in the URL (a pan saves `view`), and none of it changes what `branchMap.read` answers.
    ReadUrl: ($, values) =>
      $.evolve({
        selected: values.branch,
        search: values.search,
        lane: laneOf(values.lane),
        range: rangeOf(values.range),
        view: values.view,
        parked: values.parked === 'on',
        finder: values.search !== '' || $.model.finder,
      }),
    Selected: ($, { id }) => $.evolve({ selected: id }).run(branchMapUrl.save({ branch: id })),
    Zoomed: ($, { percent }) => $.evolve({ zoom: percent }),
    Moved: ($, { view }) => $.evolve({ view }).run(branchMapUrl.save({ view }, 'replace')),
    OffScreen: ($, { counts }) => $.evolve({ offScreen: counts }),
    PickedEntry: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
    OpenedConversation: ($, { id, intent }) => {
      const thread = branchesOf($.model).find(branch => branch.id === id)?.thread
      return thread == null
        ? $
        : $.emit(IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: thread.id, title: thread.title } }, intent ?? 'current')))
    },
    ClickedCount: ($, { state }) => $.evolve({ filter: $.model.filter === state ? '' : state }),
    ClickedZoom: ($, { kind }) => $.evolve({ request: fly($.model, kind) }),
    ToggledLegend: $ => $.evolve({ legend: !$.model.legend, menu: false }),
    ToggledMenu: ($, { open }) => $.evolve({ menu: open }),
    ToggledParked: $ => {
      const parked = !$.model.parked
      return $.evolve({ parked }).run(branchMapUrl.save({ parked: parked ? 'on' : 'off' }))
    },
    ClickedStackRow: ($, { id }) => {
      const next = select($.model, id)
      return $.evolve(next).run(branchMapUrl.save({ branch: id, ...unfolded($.model, next) }))
    },
    OpenedFinder: $ => $.evolve({ finder: true, legend: false, menu: false }).run(HtmlCommand.focus(searchRef, () => BranchMapMessage.Ignored())),
    ClosedFinder: $ => $.evolve({ finder: false, search: '' }).run(branchMapUrl.save({ search: '' })),
    TypedSearch: ($, { value }) => $.evolve({ search: value }).run(branchMapUrl.save({ search: value }, 'replace')),
    PickedLane: ($, { lane }) => $.evolve({ lane: laneOf(lane) }).run(branchMapUrl.save({ lane: laneOf(lane) }, 'replace')),
    PickedRange: ($, { range }) => $.evolve({ range: rangeOf(range) }).run(branchMapUrl.save({ range: rangeOf(range) }, 'replace')),
    // Moving through the results flies the map to each one, so a person sees where it is before picking it.
    HighlightedHit: ($, { index }) => {
      const hit = finderResults($.model).hits[index]
      return hit === undefined ? $ : $.evolve({ request: fly($.model, 'focus', hit.branch) })
    },
    PickedHit: ($, { index }) => {
      const hit = finderResults($.model).hits[index]
      if (hit === undefined) return $
      const next = select($.model, hit.branch)
      return $.evolve({ ...next, finder: false, search: '' }).run(branchMapUrl.save({ branch: hit.branch, search: '', ...unfolded($.model, next) }))
    },
    Ignored: $ => $,
  },
  subscriptions: ({ model }) => [
    Subscription.make('branchMapUrl', branchMapUrl.changes.pipe(Stream.map(values => BranchMapMessage.ReadUrl(values)))),
    // Live while on screen: back from behind a tab it starts anew from the last read's time and catches up.
    model.drawn && Subscription.make('branchMap', [model.asked] as const, () => branchMapReads(model.readAt)),
  ],
  view: (h, model) => {
    const branches = branchesOf(model)
    const selected = branches.find(branch => branch.id === model.selected)
    const unknown = (model.snapshot?.sources ?? []).filter(source => source.state !== 'ok')
    return h.section
      .attr('id', 'branch-map-panel')
      .attr('data-panel-page', '')
      .onMount(branchMapDrawn)
      .class(styles.panel)
      .on('keydown', HtmlKeyboard.shortcuts([{ key: 'k', mod: true, whileTyping: true, message: BranchMapMessage.OpenedFinder() }]), { preventDefault: true })
      .children(
        bar(h, model),
        model.error === ''
          ? []
          : PanelParts.error(h, {
              message: model.error,
              id: 'branch-map-error',
              recovery: 'Open the map from a thread in a jj project, then Retry.',
              action: { label: 'Retry', onPress: BranchMapMessage.ClickedRetry() },
            }),
        unknown.length === 0
          ? []
          : h.p
              .attr('data-branch-map-unknown', unknown.map(source => source.source).join(' '))
              .class(styles.notice)
              .children(`Unknown: ${unknown.map(source => sourceWords[source.source]).join(', ')}. ${unknown[0]?.message ?? ''}`),
        model.snapshot !== null && branches.length === 0
          ? PanelParts.empty(h, {
              icon: iconMasks.branch,
              title: 'No branches off main',
              text: `Nothing in this repository is ahead of ${model.snapshot.trunk} in the last ${model.snapshot.windowDays} days: start a thread in a workspace and its branch shows here.`,
              marker: 'data-branch-map-empty',
            })
          : [],
        model.snapshot !== null && !model.parked && branches.length > 0 && branches.every(branch => !liveStates.has(branch.state))
          ? PanelParts.empty(h, {
              icon: iconMasks.branch,
              title: 'Nothing live off main',
              action: { label: `Show ${parkedCount(model)} inactive`, onPress: BranchMapMessage.ToggledParked() },
              marker: 'data-branch-map-quiet',
            })
          : [],
        h.div
          .key('stage')
          .class(styles.stage)
          .children(
            h.div
              .key('canvas')
              .attr('data-branch-map-canvas', '')
              .attr('data-branch-map-filter', model.filter)
              .attr('data-branch-map-request', `${model.request.kind}:${model.request.id}`)
              .class(styles.canvas)
              .onMount(
                BranchMapCanvas({
                  snapshot: drawnOf(model),
                  orientation: 'auto',
                  selected: model.selected,
                  filter: model.filter,
                  request: model.request,
                  saved: model.view,
                }).pipe(Mount.map(messageOf)),
              ),
            selected === undefined ? [] : drawer(h, model, selected),
            model.finder ? finder(h, model) : [],
            model.legend ? legend(h) : [],
          ),
        model.snapshot === null && model.error === ''
          ? PanelParts.loading(h, { label: 'Reading the branches', rows: 2, marker: 'data-branch-map-loading' })
          : [],
      )
  },
})

export const BranchMap = BranchMapNoDeps.pipe(Component.provide([FocusedThread.layer], { local: true }))

export default { component: BranchMap, events: IslandEvents } satisfies IslandModule
