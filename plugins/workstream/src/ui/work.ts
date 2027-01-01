import { Command, Component, Mount, Subscription, UiSchema, type View as UiView } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button, Drawer, MenuTrigger } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { AgentTones } from '@notrecode/web-plugin/agent-glyphs'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KeyboardList } from '@notrecode/web-plugin/keyboard-list'
import { Link } from '@notrecode/web-plugin/link'
import { KernelClient } from '@notrecode/web-plugin/client'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { classes, phoneTargets, srOnly, truncate } from '@notrecode/web-plugin/design'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { DragPreview, DragPreviews, DropEdge, dragPreviewRow } from '@notrecode/web-plugin/drag-preview'
import { grabHandle, gripGlyph } from '@notrecode/web-plugin/grip'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { watchInView } from '@notrecode/web-plugin/in-view'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { PanelParts, panelClasses, panelIcons } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { switchControl } from '@notrecode/web-plugin/switch'
import { toasts } from '@notrecode/web-plugin/toast'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { pageSlots, type SlotEntry } from '@notrecode/web-plugin/page-sources'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import {
  type BoardRow,
  BoardStage,
  BoardView,
  HistoryEntry,
  workstreamAsksClose,
  workstreamBoard,
  workstreamBoardChanges,
  workstreamHistory,
  workstreamItemsMove,
} from '../contracts.ts'
import { WorkstreamFilters } from '../filters.ts'
import {
  endsIn,
  WorkSources,
  type WorkRow,
  WorkRows as RowsRead,
  WorkSource,
  WorkState,
  workStateWords,
  workstreamRows,
  workstreamSources,
} from '../sources.ts'
import { rankGroupOf } from '../own-rows.ts'
import { Joined, joinedFields, joinedStart } from './joined.ts'
import { WorkThreads } from './work-threads.ts'

/**
 * The Workstreams panel (owner 2026-12-07; redesigned 2026-12-08, plugins/workstream/README.md): every
 * work item and ask of every project by where it is on its way to the main line.
 *
 * - List (default): Linear's list grouped by stage, each group a foldable header with its count and its first twelve rows,
 *   then a `Show N more` row. A row reads its stage glyph, its id, the clean title with only the chips it has, then a
 *   right rail of four fixed slots (tag, source, owner, age or rank in its plan) that keep their width when empty. A row
 *   names its source only when it differs from the one more than half its group shares; the page header names the one
 *   most rows share.
 * - Board: one lane per stage that draws every card and scrolls, with `N more below` counted from the measured card
 *   heights; an empty lane folds to a narrow strip. A card reads its id and short source with its owner at the corner,
 *   the title, then its chips.
 * - Changelog: the landed `Changelog:` lines by day, then project.
 *
 * A row opens a docked, full-height sheet at the panel's right (the whole body on a phone or a narrow pane): the stage and
 * owner strip, the description, the questions an item waits on, up to three Related rows of the same plan or file in the
 * same project, the activity, and the plumbing (Source, File, Id, Note) folded under Details; an ask closes or declines
 * in the person's own words.
 * While another plugin adds rows (`workstream.sources`), the list is the joined one (`joined.ts`): every source's rows by
 * state, newest first but a plan's queue in its own order, each naming its source and the source's own word; another plugin's row opens in its own panel.
 *
 * On a focused row or card j/k step and Enter opens; j/k also work outside a text field while no sheet or menu covers the
 * rows, and Escape closes what is open (Linear). An open sheet follows the caret.
 *
 * Every read is one `workstream.board` call; every filter is the panel's own URL state and every DOM id carries the
 * panel's instance id, so two panels keep their own view and a link reopens the same rows.
 */

const View = Schema.Literals(['list', 'board', 'changelog'])
const Kind = Schema.Literals(['all', 'item', 'ask'])
const Window = Schema.Literals(['7d', '30d', '90d'])
/** The sheet's foldable sections; a folded description shows its excerpt. */
const SheetSection = Schema.Literals(['description', 'related', 'activity', 'details'])
type Window = typeof Window.Type

const workUrlFields = {
  view: View,
  q: Schema.String,
  stage: Schema.Literals(['all', ...BoardStage.literals]),
  project: Schema.String,
  kind: Kind,
  needs: Schema.Literals(['', 'yes']),
  thread: Schema.String,
  item: Schema.String,
  window: Window,
  /** The changelog's revision lines under each entry: off by default, so the view groups the landed lines by area. */
  revs: Schema.Literals(['', 'yes']),
  /** The joined list's own two filters: a state every source's word maps to, and a source's id. */
  state: Schema.Literals(['all', ...WorkState.literals]),
  source: Schema.String,
  /** The `workstream.pages` item open in the list's place (Shared, for one); empty: the list. */
  page: Schema.String,
}
const WorkUrlValues = Schema.Struct(workUrlFields)

export const workUrl = PanelUrl.make({
  plugin: 'workstream',
  fields: workUrlFields,
  defaults: {
    view: 'list',
    q: '',
    stage: 'all',
    project: '',
    kind: 'all',
    needs: '',
    thread: '',
    item: '',
    window: '7d',
    revs: '',
    state: 'all',
    source: '',
    page: '',
  },
})

type WorkUrl = typeof workUrl.defaults

const hour = 3_600_000
const day = 24 * hour
const windowDays = { '7d': 7, '30d': 30, '90d': 90 } as const satisfies Record<Window, number>

export const WorkMessage = UiSchema.TaggedEnum({
  /** A plugin's code arrived or left: what it draws in the open sheet (`workstream.item`) is read again. */
  RegistryChanged: { version: Schema.Number },
  /** What another plugin's part of the sheet asks of the page. */
  ItemAsked: { event: IslandEvents },
  /**
   * `settled`: the second read of a board whose commits were behind; it does not read again. `moves`: the panel's count of its
   * own moves when that read began; a settled answer from before a move is not used, since it would put the old order back.
   */
  Loaded: { board: BoardView, now: Schema.Int, settled: Schema.optionalKey(Schema.Boolean), moves: Schema.optionalKey(Schema.Number) },
  /**
   * The panel's own params (`thread`, `item`): what the thread's card opened it on; `project`: the project the page's
   * bubbles chose when it opened (VP21), or the one its filter last picked; `instance` is its layout panel id. `asked`:
   * someone just opened it, so a thread the address bar still names from an earlier open is not what they asked for.
   */
  Opened: { thread: Schema.String, item: Schema.String, project: Schema.String, instance: Schema.String, asked: Schema.optionalKey(Schema.Boolean) },
  Failed: { message: Schema.String },
  ReadUrl: { values: WorkUrlValues },
  Picked: { patch: Schema.Record(Schema.String, Schema.String) },
  BoardChanged: {},
  ClickedRefresh: {},
  Selected: { key: Schema.String },
  /** A row took the focus (Tab or a click): j/k go on from it. */
  FocusedRow: { key: Schema.String },
  /** A key the panel answers: j, k, the arrows and Enter on the row or card `row`; Escape anywhere outside a text field. */
  Keyed: { key: Schema.String, row: Schema.String },
  /** Show every row of one stage. */
  Expanded: { stage: BoardStage },
  /** Fold or unfold one stage's group in the list, from its header. */
  Collapsed: { stage: BoardStage },
  /** Open or close the phone's Filters sheet. */
  ToggledFilters: {},
  /** The Filters sheet asked to close: a swipe, Escape or a press on the backdrop. */
  ClosedFilters: {},
  /** Fold or unfold one of the item sheet's sections (Related, Activity). */
  ToggledSection: { section: SheetSection },
  /** Open or close one board lane's menu, or one list group's `…` menu. */
  ToggledLaneMenu: { stage: BoardStage },
  /** A phone's lane dot: scroll the board to that lane. */
  ShowedLane: { stage: BoardStage },
  /** A board lane's cards scrolled: measure the lane to count the cards still below its end. */
  LaneScrolled: { stage: BoardStage, top: Schema.Number },
  /** A board lane's visible box, measured after a render or a scroll: what its `N more below` hint counts from. */
  LaneMeasured: { stage: BoardStage, top: Schema.Number, height: Schema.Number, width: Schema.Number },
  /** A board card's height, measured after its lane: the offsets its lane's `N more below` counts from. */
  CardMeasured: { key: Schema.String, height: Schema.Number },
  /** Open or close one row's `…` menu. */
  ToggledRowMenu: { key: Schema.String },
  /** Open or close the phone header's `…` menu, where Refresh lives. */
  ToggledHeaderMenu: {},
  /** An open `…` menu asked to close (Escape, a press outside, a pick): every one closes. */
  ClosedMenus: {},
  /** Copy the link that reopens the panel on the open item. */
  ClickedCopyLink: {},
  Focused: {},
  ClosedDetail: {},
  StartedThread: { threadId: Schema.String, text: Schema.String },
  LinksChanged: {},
  OpenedThread: { threadId: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  ClickedCopy: { text: Schema.String, what: Schema.String },
  Copied: { what: Schema.String, ok: Schema.Boolean },
  /** The person starts closing or declining the selected ask: a field for their words opens. */
  ClickedResolve: { state: Schema.Literals(['closed-by-owner', 'declined']) },
  TypedWords: { value: Schema.String },
  CancelledResolve: {},
  ConfirmedResolve: {},
  Resolved: { id: Schema.String, state: Schema.String },
  /** The changelog's day rail or Jump to day: scroll to that day's heading. */
  JumpedToDay: { day: Schema.Number },
  /** The day the changelog's reader is on, from its scroll. */
  ScrolledToDay: { day: Schema.Number },
  /** A landed sentence's details opened or closed. */
  ToggledLine: { key: Schema.String },
  /** A changelog line's work item: the list opens on it. */
  OpenedItem: { key: Schema.String },
  /** The open item's changes from `workstream.history`, for the sheet row `key` they were read for. */
  HistoryLoaded: { key: Schema.String, entries: Schema.Array(HistoryEntry) },
  HistoryFailed: { key: Schema.String, message: Schema.String },
  /** A queued row's drag, by its row key: started, over a row's upper or lower half, off a row, ended. */
  DraggedRow: { key: Schema.String },
  DraggedOver: { key: Schema.String, edge: DropEdge },
  DragLeft: { key: Schema.String },
  DragEnded: {},
  /** A queued row dropped on another row of its plan, in front of it or behind it. */
  DroppedRow: { key: Schema.String, target: Schema.String, edge: DropEdge },
  Moved: {},
  MoveFailed: { message: Schema.String },
  /** Which other plugins add rows to the list. */
  SourcesLoaded: { sources: Schema.Array(WorkSource) },
  SourcesFailed: { message: Schema.String },
  /** One source said it changed, or its plugins were replaced: its rows, or the sources, are read again. */
  SourceMoved: { id: Schema.String },
  /** Another plugin's row was put elsewhere in its order, or `error` says why not. */
  RowMoved: { source: Schema.String, error: Schema.String },
  SourcesMoved: {},
  RowsLoaded: { source: Schema.String, read: RowsRead, now: Schema.Int },
  /** Another plugin's row, pressed: it opens in that plugin's own panel. */
  OpenedRow: { key: Schema.String },
  FoldedState: { state: WorkState, open: Schema.Boolean },
  ShowedState: { state: WorkState },
})

/** The params the panel was opened with, read once. */
export class ReadOpening extends Command.Service<ReadOpening>()('work-island/ReadOpening', {
  args: {},
  success: WorkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const instance = yield* Effect.serviceOption(IslandInstance)

      return () =>
        Effect.succeed(
          WorkMessage.Opened({
            thread: params['thread'] ?? '',
            item: params['item'] ?? '',
            project: params['project'] ?? '',
            instance: Option.match(instance, { onNone: () => '', onSome: each => each.id }),
            asked: Option.match(instance, { onNone: () => false, onSome: each => each.asked?.() ?? false }),
          }),
        )
    }),
  )
}

/** One `workstream.board` read over the window the URL names: it answers at once with what the board knows. */
export class LoadBoard extends Command.Service<LoadBoard>()('work-island/LoadBoard', {
  args: { window: Window },
  success: WorkMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ window }: { readonly window: Window }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const board = yield* client.invoke(workstreamBoard, { since: now - windowDays[window] * day })

          return WorkMessage.Loaded({ board, now })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => WorkMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** How long the second read waits for jj to bring a board's commits up to date. */
const commitsWaitMs = 30_000

/** The one second read of a board whose commits were behind: it waits for them, and its answer never reads again. */
export class LoadCommits extends Command.Service<LoadCommits>()('work-island/LoadCommits', {
  args: { window: Window, moves: Schema.Number },
  success: WorkMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ window, moves }: { readonly window: Window; readonly moves: number }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const board = yield* client.invoke(workstreamBoard, { since: now - windowDays[window] * day, waitMs: commitsWaitMs })

          return WorkMessage.Loaded({ board, now, settled: true, moves })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => WorkMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Which other plugins add rows (`workstream.sources`); the panel's own two are the board's. */
export class LoadSources extends Command.Service<LoadSources>()('work-island/LoadSources', {
  args: {},
  success: WorkMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(workstreamSources, {}).pipe(
          Effect.match({
            onSuccess: sources => WorkMessage.SourcesLoaded({ sources: Joined.foreign(sources) }),
            onFailure: error => WorkMessage.SourcesFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One source's rows: each source has its own read, so a slow one never holds the others back. */
export class LoadRows extends Command.Service<LoadRows>()('work-island/LoadRows', {
  args: { source: Schema.String, title: Schema.String },
  success: WorkMessage,
  mode: 'switch',
  group: ['source'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source, title }: { readonly source: string; readonly title: string }) =>
        Effect.gen(function* () {
          const read = yield* client
            .invoke(workstreamRows, { source })
            .pipe(Effect.catch(error => Effect.succeed(WorkSources.failedSource({ id: source, title }, `Could not read ${title}. ${describeError(error)}`))))

          return WorkMessage.RowsLoaded({ source, read, now: yield* Clock.currentTimeMillis })
        })
    }),
  )
}

/** The person's close or decline of one ask, with their words: `workstream.asks.close` refuses any agent caller. */
export class ResolveAsk extends Command.Service<ResolveAsk>()('work-island/ResolveAsk', {
  args: { root: Schema.String, id: Schema.String, state: Schema.Literals(['closed-by-owner', 'declined']), words: Schema.String },
  success: WorkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly root: string; readonly id: string; readonly state: 'closed-by-owner' | 'declined'; readonly words: string }) =>
        client.invoke(workstreamAsksClose, { root: input.root, id: input.id, state: input.state, words: input.words, by: 'owner', apply: true }).pipe(
          Effect.match({
            onSuccess: answer => WorkMessage.Resolved({ id: answer.ask.id, state: answer.ask.state }),
            onFailure: error => WorkMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Another plugin's row put after a second one, through the order operation its source names; the source is read again either way. */
export class MoveRow extends Command.Service<MoveRow>()('work-island/MoveRow', {
  args: { source: Schema.String, operation: Schema.String, id: Schema.String, after: Schema.NullOr(Schema.String) },
  success: WorkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source, operation, id, after }: { readonly source: string; readonly operation: string; readonly id: string; readonly after: string | null }) =>
        client.invokeById(operation, { ids: [id], after }).pipe(
          Effect.match({
            onSuccess: () => WorkMessage.RowMoved({ source, error: '' }),
            onFailure: error => WorkMessage.RowMoved({ source, error: describeError(error) }),
          }),
        )
    }),
  )
}

/** One queued item put in front of or behind another of its plan, in its work file. */
export class MoveItem extends Command.Service<MoveItem>()('work-island/MoveItem', {
  args: { root: Schema.String, id: Schema.String, target: Schema.String, edge: DropEdge },
  success: WorkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly root: string; readonly id: string; readonly target: string; readonly edge: DropEdge }) =>
        client.invoke(workstreamItemsMove, input).pipe(
          Effect.match({
            onSuccess: () => WorkMessage.Moved(),
            onFailure: error => WorkMessage.MoveFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One item's changes over the board's window: what the sheet's Activity merges with its threads and commits. */
export class LoadHistory extends Command.Service<LoadHistory>()('work-island/LoadHistory', {
  args: { root: Schema.String, item: Schema.String, key: Schema.String, window: Window },
  success: WorkMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly root: string; readonly item: string; readonly key: string; readonly window: Window }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const read = yield* client.invoke(workstreamHistory, { root: input.root, item: input.item, since: now - windowDays[input.window] * day })

          return WorkMessage.HistoryLoaded({ key: input.key, entries: read.entries })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => WorkMessage.HistoryFailed({ key: input.key, message: describeError(error) }),
          }),
        )
    }),
  )
}

export class CopyValue extends Command.Service<CopyValue>()('work-island/CopyValue', {
  args: { text: Schema.String, what: Schema.String },
  success: WorkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text, what }: { readonly text: string; readonly what: string }) => Effect.map(copyText(text), ok => WorkMessage.Copied({ what, ok }))),
  )
}

/** The page's own address, read when the person asks for it: the panel's URL state already names the open item. */
export class CopyLink extends Command.Service<CopyLink>()('work-island/CopyLink', {
  args: {},
  success: WorkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.suspend(() => {
        const href = typeof globalThis.location === 'undefined' ? '' : globalThis.location.href
        return href === ''
          ? Effect.succeed(WorkMessage.Copied({ what: 'link', ok: false }))
          : Effect.map(copyText(href), ok => WorkMessage.Copied({ what: 'link', ok }))
      }),
    ),
  )
}

const WorkModel = Schema.Struct({
  ...workUrlFields,
  board: Schema.NullOr(BoardView),
  now: Schema.Int,
  loaded: Schema.Boolean,
  dirty: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
  notice: Schema.String,
  /** The layout panel this one is (`p3`), `''` outside one: what makes its DOM ids its own beside a second Workstreams. */
  instance: Schema.String,
  /** The row j/k stand on (Linear's caret); transient, so it stays out of the URL. */
  caret: Schema.String,
  /** The stages whose every row is drawn; the others draw their first `groupCap` (Plane's Load more). Transient. */
  expanded: Schema.Array(BoardStage),
  /** The list's folded groups, from their headers. Transient. */
  collapsed: Schema.Array(BoardStage),
  /** The phone's Filters sheet is open. Transient. */
  filtersOpen: Schema.Boolean,
  /** The item sheet's folded sections, kept while stepping from item to item. Transient. */
  foldedSections: Schema.Array(SheetSection),
  /** The board lane or list group whose menu is open, `''` when none. Transient. */
  laneMenu: Schema.Literals(['', ...BoardStage.literals]),
  /** The row whose `…` menu is open, `''` when none. Transient. */
  rowMenu: Schema.String,
  /** The phone header's `…` menu is open. Transient. */
  headerMenu: Schema.Boolean,
  /** Each measured board lane's scroll offset, visible height and width: the cards below its end. Transient. */
  lanes: Schema.Array(Schema.Struct({ stage: BoardStage, top: Schema.Number, height: Schema.Number, width: Schema.Number })),
  /** Each measured board card's height, the first cards of each lane: where its cards end. Transient. */
  cards: Schema.Array(Schema.Struct({ key: Schema.String, height: Schema.Number })),
  /** The close or decline being worded for the selected ask, `''` when none. */
  resolving: Schema.Literals(['', 'closed-by-owner', 'declined']),
  words: Schema.String,
  /** The changelog line whose details are open, `''` when none. Transient. */
  openLine: Schema.String,
  /** The day the rail or Jump to day last went to, `0` before any. Transient. */
  jumpedDay: Schema.Number,
  /** The day at the top of the changelog's scroll, `0` before any read. Transient. */
  dayInView: Schema.Number,
  /** The sheet row whose history was asked for, `''` when none; its read's state and its changes, newest first. */
  historyKey: Schema.String,
  historyWindow: Window,
  historyState: Schema.Literals(['loading', 'ready', 'failed']),
  history: Schema.Array(HistoryEntry),
  /** The queued row being dragged and the row half it would drop on. Transient. */
  drag: DragPreview,
  ...joinedFields,
  /** The page registry's version, so an open sheet draws again when a plugin's part arrives. Transient. */
  registry: Schema.Number,
  /** The board before a drop reordered it, put back if the write fails; null when no move is in flight. */
  unmoved: Schema.NullOr(BoardView),
  /** The clock of the board answer on screen: an answer read earlier than it never replaces it. */
  boardAt: Schema.Number,
  /** The projects whose commits were behind on the first answer: the panel reads them again and says so until it does. */
  committing: Schema.Array(Schema.String),
  /** The projects whose commits were still behind after the second read: their stages are the last known ones, until a read says otherwise. */
  lastKnown: Schema.Array(Schema.String),
  /** How many local moves the panel made: a second read started before one of them is not used (see `Loaded`). */
  moves: Schema.Number,
})
type WorkModel = typeof WorkModel.Type

const WorkDef = Html.component({ name: 'Workstreams', model: WorkModel, message: WorkMessage, events: IslandEvents })

const stageWords = {
  queued: 'Queued',
  'in-progress': 'In progress',
  built: 'Built',
  landed: 'Landed',
  closed: 'Closed',
} as const satisfies Record<BoardStage, string>

/** The line's own state in a word, said in a row only when the stage has not already said it. */
const stateWords = {
  open: '',
  answered: 'answered',
  decided: 'decided',
  built: '',
  landed: '',
  done: '',
  claimed: 'ticked, no trailer',
  partial: 'partly landed',
  declined: 'declined',
  'closed-by-owner': 'closed by you',
} as const satisfies Record<BoardRow['state'], string>

/** The row's own state, said where it adds to the stage (an ask answered, an item ticked without a trailer). */
const stalledWords = {
  'answered-not-built': 'answered, not built',
  'built-not-landed': 'built, not landed',
  'landed-not-closed': 'landed, not closed',
} as const

/** What a row says beside its glyph: its state when that adds to the stage; `''` for a plain row. */
const statusWord = (row: BoardRow) => stateWords[row.state]

/** What a screen reader hears for a row: its stage, then the state only when the stage has not already said it. */
const statusOf = (row: BoardRow) => (statusWord(row) === '' ? stageWords[row.stage] : `${stageWords[row.stage]}, ${statusWord(row)}`)

const keyOf = (row: Pick<BoardRow, 'key'>) => row.key

/** A DOM id of this panel instance's own (`work-filters-p3`): two open Workstreams panels never share one. */
const domId = (model: Pick<WorkModel, 'instance'>, name: string) => (model.instance === '' ? name : `${name}-${model.instance}`)

/** What the board calls a project: its repository's name (`NOTREcode`), else its folder's. */
const projectName = (projects: BoardView['projects'], root: string) => projects.find(project => project.root === root)?.name ?? nameOf(root)

const nameOf = (root: string) =>
  root
    .split('/')
    .filter(part => part !== '')
    .at(-1) ?? root

type WorkFilters = Pick<WorkUrl, 'q' | 'stage' | 'project' | 'kind' | 'needs' | 'thread'>

/** The rows the URL's filters keep, in the order the board answered. */
const visible = (board: Pick<BoardView, 'rows' | 'threads'> | null, filters: WorkFilters): ReadonlyArray<BoardRow> => {
  if (board === null) return []
  const nodes = new Set(filters.thread === '' ? [] : board.threads.find(thread => thread.id === filters.thread)?.nodes)
  // `^ask00003` is how a plan line and an agent write an ask's id: the caret is the anchor, not part of the id.
  const query = filters.q.trim().toLowerCase().replace(/^\^/u, '')
  return board.rows.filter(
    row =>
      (filters.stage === 'all' || row.stage === filters.stage) &&
      (filters.project === '' || row.project === filters.project) &&
      (filters.kind === 'all' || row.kind === filters.kind) &&
      (filters.needs === '' || row.attention !== null) &&
      (filters.thread === '' || WorkstreamFilters.worksOn(nodes, row)) &&
      (query === '' ||
        row.id.toLowerCase() === query ||
        row.text.toLowerCase().includes(query) ||
        (row.workstream?.title.toLowerCase().includes(query) ?? false) ||
        (row.plan?.title.toLowerCase().includes(query) ?? false)),
  )
}

/** The board's rows the panel's filters keep; while other plugins add rows, its state and source stand for stage and kind. */
const kept = (model: WorkModel): ReadonlyArray<BoardRow> =>
  Joined.on(model) ? visible(model.board, { ...model, stage: 'all', kind: 'all' }).filter(Joined.keepsOwn(model)) : visible(model.board, model)

/** Whether the panel draws the joined list now: the board and the changelog show the board's own rows alone. */
const joins = (model: WorkModel) => model.view === 'list' && Joined.on(model)

/** What waits on the person, whatever the filters. */
const needsYouOf = (model: WorkModel) => (model.board?.counts.needsYou ?? 0) + Joined.needsYou(model)

/** The row a step lands on in whichever list is drawn. */
const stepped = (model: WorkModel, from: string, step: 1 | -1) => {
  if (!joins(model)) return steppedFrom({ rows: kept(model), view: model, from, step })
  // An open sheet walks the board's rows, so a caret on another plugin's row goes on from the sheet's own.
  const start = model.item !== '' && Joined.foreignRow(model, from) !== undefined ? model.item : from
  return steppedAmong({ ...Joined.walk(model, Joined.groups(model, Joined.read(model, kept(model)).rows)), from: start, step })
}

/**
 * A stage draws this many rows until the person asks for the rest, then a `Show N more` row (council round 10); twelve
 * end the first group with its Show N more row above a laptop panel's fold instead of a row cut by the edge (round 16).
 */
const groupCap = 12

/** One stage's drawn rows: all when expanded or short, else its first cap, stretched to reach the open row. */
const drawnIn = (input: { readonly rows: ReadonlyArray<BoardRow>; readonly expanded: boolean; readonly item: string }) => {
  if (input.expanded || input.rows.length <= groupCap) return input.rows
  const open = input.rows.findIndex(row => keyOf(row) === input.item)
  return input.rows.slice(0, Math.max(groupCap, open + 1))
}

/**
 * One stage's rows in drawn order: the board's order, except Queued, which reads plan by plan (by name, so a small plan is
 * never buried under a long ledger's cap) in each plan's own line order: a rank column runs #1, #2, #3 instead of
 * jumping (council round 17).
 */
const stageRows = (rows: ReadonlyArray<BoardRow>, stage: BoardStage): ReadonlyArray<BoardRow> => {
  const inStage = rows.filter(row => row.stage === stage)
  if (stage !== 'queued') return inStage
  return inStage.toSorted(
    (left, right) =>
      sourceTitle(left).localeCompare(sourceTitle(right)) ||
      rankGroupOf(left).localeCompare(rankGroupOf(right)) ||
      left.line - right.line ||
      (left.id < right.id ? -1 : 1),
  )
}

/** The rows as drawn, top to bottom: stage by stage, the board's order within one. What j/k walk. */
const drawnOrder = (
  rows: ReadonlyArray<BoardRow>,
  view: {
    readonly expanded: ReadonlyArray<BoardStage>
    readonly item: string
    readonly collapsed?: ReadonlyArray<BoardStage>
    readonly view?: typeof View.Type
  },
) =>
  BoardStage.literals.flatMap(stage => {
    // A board lane draws every card and scrolls (council round 19); only the list caps a group.
    if (view.view === 'board') return stageRows(rows, stage)
    return (view.collapsed ?? []).includes(stage) ? [] : drawnIn({ rows: stageRows(rows, stage), expanded: view.expanded.includes(stage), item: view.item })
  })

/**
 * The drawn row j (`step` 1) or k (-1) lands on from `from`. It walks every row the filters keep in drawn order, folded
 * and capped ones included, so a caret whose group was folded or shrank goes on from where it stood instead of jumping to
 * an end. `from` itself when nothing is drawn that way; `''` when no row is drawn.
 */
const steppedFrom = (input: {
  readonly rows: ReadonlyArray<BoardRow>
  readonly view: Parameters<typeof drawnOrder>[1]
  readonly from: string
  readonly step: 1 | -1
}) =>
  steppedAmong({
    drawn: drawnOrder(input.rows, input.view).map(keyOf),
    all: drawnOrder(input.rows, { ...input.view, expanded: BoardStage.literals, collapsed: [] }).map(keyOf),
    from: input.from,
    step: input.step,
  })

/** The same walk over row keys: the drawn ones, among all of them. */
const steppedAmong = (input: { readonly drawn: ReadonlyArray<string>; readonly all: ReadonlyArray<string>; readonly from: string; readonly step: 1 | -1 }) => {
  const { drawn, all } = input
  const shown = new Set(drawn)
  const at = all.indexOf(input.from)
  if (at === -1) return (input.step === 1 ? drawn[0] : drawn.at(-1)) ?? ''
  for (let index = at + input.step; index >= 0 && index < all.length; index += input.step) {
    const key = all[index] ?? ''
    if (shown.has(key)) return key
  }
  if (shown.has(input.from)) return input.from
  for (let index = at - input.step; index >= 0 && index < all.length; index -= input.step) {
    const key = all[index] ?? ''
    if (shown.has(key)) return key
  }
  return ''
}

/** The gap between two cards (`columnCards`' gap): a card's offset is the measured heights above it plus these. */
const cardGap = 6

/** The least a card is tall (one title line, no footer): how many cards a lane measures to reach its end. */
const cardFloor = 60

/**
 * The cards below a lane's end, from the measured heights of its first cards (council round 20: cards fit their content,
 * so a count from one fixed height would lie). A card is below once its top edge is past the scrolled box's end; the one
 * pixel of slack absorbs a whole-pixel `scrollTop` against a fractional lane height. Null while the measured cards all
 * sit inside the box and more wait unmeasured: unknown, so the lane claims nothing.
 */
const laneHidden = (input: { readonly heights: ReadonlyArray<number>; readonly total: number; readonly top: number; readonly height: number }) => {
  const end = input.top + input.height - 1
  let offset = 0
  for (const [index, height] of input.heights.entries()) {
    if (offset >= end) return input.total - index
    offset += height + cardGap
  }
  if (offset >= end && input.heights.length < input.total) return input.total - input.heights.length
  return input.heights.length >= input.total ? 0 : null
}

/** The measured heights of a lane's first cards, in order, up to the first card not measured yet. */
const measuredHeights = (rows: ReadonlyArray<BoardRow>, cards: ReadonlyArray<{ readonly key: string; readonly height: number }>) => {
  const byKey = new Map(cards.map(card => [card.key, card.height]))
  const heights: Array<number> = []
  for (const row of rows) {
    const height = byKey.get(keyOf(row))
    if (height === undefined) break
    heights.push(height)
  }
  return heights
}

/** The landed `Changelog:` entries by day, then project, newest day first: same-day entries share one heading. */
const changelogDays = (entries: BoardView['changelog'], project: string) => {
  const days = new Map<number, Map<string, Array<BoardView['changelog'][number]>>>()
  for (const entry of entries) {
    if (project !== '' && entry.project !== project) continue
    // The person's own day: a line that landed at 00:55 their time reads under the day they saw it land.
    const date = new Date(entry.at)
    const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
    const projects = days.get(day) ?? new Map<string, Array<BoardView['changelog'][number]>>()
    projects.set(entry.project, [...(projects.get(entry.project) ?? []), entry])
    days.set(day, projects)
  }
  return [...days.entries()]
    .toSorted(([left], [right]) => right - left)
    .map(([day, projects]) => ({ day, projects: [...projects.entries()].map(([root, list]) => ({ root, entries: list })) }))
}

const dayTitle = (day: number) => new Date(day).toLocaleDateString('en', { weekday: 'short', month: 'short', day: 'numeric' })

/**
 * A day's entries by area: each landed sentence once (a squash can repeat one), with the revisions that carry it, so its
 * details name every one of them.
 */
const changelogAreas = (entries: BoardView['changelog']) => {
  const areas = new Map<string, Map<string, Array<BoardView['changelog'][number]>>>()
  for (const entry of entries) {
    const lines = areas.get(entry.area) ?? new Map<string, Array<BoardView['changelog'][number]>>()
    for (const line of entry.lines) {
      const text = line.replace(/^\p{Ll}/u, first => first.toUpperCase())
      lines.set(text, [...(lines.get(text) ?? []), entry])
    }
    areas.set(entry.area, lines)
  }
  return [...areas].map(([area, lines]) => ({ area, lines: [...lines].map(([text, sources]) => ({ text, sources })) }))
}

/** How many sentences a day shows: its rail mark's length and its heading's count. */
const dayCount = (day: ReturnType<typeof changelogDays>[number]) =>
  day.projects.reduce((sum, group) => sum + changelogAreas(group.entries).reduce((lines, area) => lines + area.lines.length, 0), 0)

const changelogMarkdown = (board: Pick<BoardView, 'changelog' | 'projects'>, project: string) =>
  changelogDays(board.changelog, project)
    .map(week =>
      [
        `## ${dayTitle(week.day)}`,
        ...week.projects.flatMap(group => [
          ...(week.projects.length > 1 ? ['', `### ${projectName(board.projects, group.root)}`, ''] : ['']),
          ...changelogAreas(group.entries).flatMap(({ area, lines }, index) => {
            const heading = `${index + 1}. **${area.replaceAll(/[*\\]/gu, '\\$&')}`
            return lines.length === 1
              ? [`${heading}:** ${lines[0]?.text ?? ''}`, '']
              : [`${heading}**`, '', ...lines.map((line, item) => `${' '.repeat(String(index + 1).length + 2)}${item + 1}. ${line.text}`), '']
          }),
        ]),
      ]
        .join('\n')
        .trimEnd(),
    )
    .join('\n\n')

const glyph = {
  display: 'inline-flex',
  flex: 'none',
  width: '14px',
  height: '14px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

/** Linear's status circles: dashed for not started, a filling disc as it moves, a check once landed. */
const stageGlyphs = {
  queued: css.class(glyph, {
    color: 'fg-subtle',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9' stroke-dasharray='3.2 3'/%3E%3C/svg%3E")`,
  }),
  'in-progress': css.class(glyph, {
    color: 'warning-ink',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M12 7a5 5 0 0 1 0 10z' fill='black' stroke='none'/%3E%3C/svg%3E")`,
  }),
  built: css.class(glyph, {
    color: 'info-ink',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M12 7a5 5 0 1 1-5 5h5z' fill='black' stroke='none'/%3E%3C/svg%3E")`,
  }),
  landed: css.class(glyph, {
    color: 'success-ink',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='m8.5 12.5 2.5 2.5 4.5-5'/%3E%3C/svg%3E")`,
  }),
  // Closed is settled, not cancelled: a filled disc with its check knocked out (Linear's Done), never a cross.
  closed: css.class(glyph, {
    color: 'fg-subtle',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cmask id='m'%3E%3Crect width='24' height='24' fill='white'/%3E%3Cpath d='m8 12.5 2.8 2.8 5.2-5.6' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/mask%3E%3Ccircle cx='12' cy='12' r='10' fill='black' mask='url(%23m)'/%3E%3C/svg%3E")`,
  }),
} as const satisfies Record<BoardStage, string>

const stateGlyphs = {
  active: stageGlyphs['in-progress'],
  review: stageGlyphs.built,
  'to-do': stageGlyphs.queued,
  done: stageGlyphs.landed,
  dropped: stageGlyphs.closed,
} as const satisfies Record<WorkState, string>

const focusRing = { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' } as const

/** Everything one list row is, except its column widths. */
const rowFrame = {
  boxSizing: 'border-box',
  display: 'grid',
  alignItems: 'center',
  columnGap: 1.5,
  width: '100%',
  minWidth: 0,
  height: '36px',
  // The end keeps 40 px for the row's hover overflow, so the meta column never sits under it.
  paddingInlineStart: '16px',
  paddingInlineEnd: '40px',
  border: 'none',
  borderBottomWidth: '1px',
  borderBottomStyle: 'solid',
  borderBottomColor: 'border',
  backgroundColor: 'transparent',
  color: 'fg',
  font: 'inherit',
  fontSize: 'sm',
  textAlign: 'start',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: focusRing,
  '&[data-caret="true"]': { backgroundColor: 'bg-hover' },
  '&[aria-current="true"]': { backgroundColor: 'bg-active', $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-accent)' } },
  // A narrow pane or a phone: the glyph, the title on one line, the rail; every row one height (council round 20).
  paneCompact: { height: '40px', paddingInlineStart: '12px', paddingInlineEnd: '12px' },
  phone: { height: 'tap', minHeight: 'tap', paddingInlineStart: '12px', paddingInlineEnd: '12px' },
} as const

/**
 * A rail slot where width is short: an empty one gives its width to the title, a filled one brings its own space before
 * it (the rail has no gap there), so the last filled slot still ends on the row's edge.
 */
const railFold = { '&:empty': { width: 0 }, '&:not(:empty)': { marginInlineStart: '8px' } } as const

/** The changelog's Jump to day where the day rail has no room: a narrow pane or a phone. */
const dayJumpShown = { display: 'block', position: 'sticky', top: 0, zIndex: 2, backgroundColor: 'bg', paddingBlock: 1 } as const

const styles = {
  /** The page fills its pane: the header and toolbar stay, the list scrolls inside the body. */
  fill: css.class({ height: '100%', minHeight: 0, overflow: 'hidden' }),
  /** The scrolling area and the peek's frame: the peek floats in it, so it never moves the list. */
  body: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minHeight: 0,
    minWidth: 0,
    // No frame (DESIGN.md principle 15, as the phone already drew it): the list hangs from one hairline on the page,
    // like Linear's issue list; the board's lanes sit on the page, one surface each (council round 14).
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    overflow: 'hidden',
    '&:is([data-work-body="board"], [data-work-body="compact-changelog"])': { borderTopWidth: 0 },
    // The list is the page's width: the shared width handle owns the column, so an inner lane cap would make widening
    // the page a no-op here (the page column is the only limit).
    '&[data-work-body="list"]': { boxSizing: 'border-box', width: '100%' },
  }),
  scroller: css.class({ flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overscrollBehavior: 'contain' }),
  /** A quiet Filter field: a search glyph inside a borderless field that shows its edge on hover and focus. */
  searchBox: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    flex: '1 1 200px',
    minWidth: 0,
    maxWidth: '320px',
    phone: { maxWidth: 'none', flex: '1 1 0' },
  }),
  /** The joined list's Filter field takes the row's free space after it, so the filters end where the list ends. */
  searchJoined: css.class({
    marginInlineEnd: 'auto',
    // Beside Needs you the phone's field is narrow: its text runs up to the filter glyph, not to the glyph's 44 px target.
    phone: { marginInlineEnd: 0, '& input[data-work-search]': { paddingInlineEnd: '30px' } },
  }),
  searchGlyph: css.class({ position: 'absolute', left: '8px', width: '14px', height: '14px', color: 'fg-subtle', pointerEvents: 'none' }),
  searchInput: css.class({
    maxWidth: 'none',
    width: '100%',
    paddingInlineStart: '28px',
    borderColor: 'transparent',
    backgroundColor: 'bg-muted',
    _hover: { borderColor: 'border' },
    _focus: { borderColor: 'field-edge', backgroundColor: 'bg-raised' },
    // A phone draws the field's edge (council round 14), so the search reads as a field and not as a second button; its
    // end keeps room for the filter button inside it (council round 16).
    phone: { height: 'tap', paddingInlineEnd: '48px', borderColor: 'border', backgroundColor: 'bg-raised' },
    // An empty field keeps the browser's hidden clear button's room, which cuts the placeholder in a narrow field.
    '&:placeholder-shown::-webkit-search-cancel-button': { display: 'none' },
  }),
  /** The label around the glyph and the input: the field's own box, so the filter button beside it stays a sibling. */
  searchLabel: css.class({ display: 'contents' }),
  /**
   * A phone's one filter control (council round 16): a filter icon inside the Filter field's end opens the Filters sheet,
   * a dot when a filter is set; a desktop keeps its filters in the toolbar and draws no button.
   */
  searchFilters: css.class({
    display: 'none',
    padding: 0,
    border: 'none',
    borderRadius: 'sm',
    background: 'none',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: focusRing,
    '&[data-work-filters]:not([data-work-filters="0"])': { color: 'accent-ink' },
    phone: { display: 'inline-flex', position: 'absolute', right: 0, top: 0, alignItems: 'center', justifyContent: 'center', width: 'tap', height: 'tap' },
    '& > [aria-hidden="true"]': { marginInlineEnd: '6px' },
  }),
  /** The set filters' count clears the icon's right edge (council round 17): a 14 px badge in the target's corner. */
  searchFiltersCount: css.class({
    position: 'absolute',
    top: '5px',
    right: '1px',
    minWidth: '14px',
    height: '14px',
    paddingInline: 0.25,
    fontSize: '3xs',
    lineHeight: 'none',
  }),
  /** The phone's Filters button: as tall as the Filter field, no taller than the view switch, with the number set as a badge. */
  filtersButton: css.class({ display: 'none', phone: { display: 'inline-flex', alignItems: 'center', gap: 0.75, height: 'tap', flex: 'none' } }),
  /** On a desktop the filters sit in the toolbar's own row; on a phone they wait behind the Filters button. */
  filtersClosed: css.class({ display: 'contents', phone: { display: 'none' } }),
  needsToggle: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, '&[aria-pressed="true"]': { borderColor: 'accent', color: 'accent-ink' } }),
  filtersSheet: css.class({ gap: 1.5, phone: { paddingTop: 1 } }),
  /** Only a phone opens the sheet, and a phone's top layer already dims and blurs the page behind it (the preset's rule). */
  filtersBackdrop: css.class({ position: 'fixed', inset: 0 }),
  /** The sheet's contents keep the sheet's own column and gap; the box carries the id the Filters buttons control. */
  filtersContents: css.class({ display: 'contents' }),
  /** The bottom sheet's drag handle (the drawer kit's): it reads as a sheet that goes back down. */
  sheetHandle: css.class({ width: '36px', height: '4px', marginInline: 'auto', borderRadius: 'full', backgroundColor: 'border-strong', flex: 'none' }),
  filtersHead: css.class({
    display: 'grid',
    gridTemplateColumns: '1fr auto 1fr',
    alignItems: 'center',
    gap: 1,
    '& > :last-child': { justifySelf: 'end' },
    '& > :first-child': { justifySelf: 'start' },
  }),
  filtersTitle: css.class({ textAlign: 'center' }),
  /** The Filters sheet's controls: one per line, full width, in thumb reach. */
  /** The Filters sheet's controls: one per line, full width and 44 px tall each, in thumb reach. */
  filtersBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 1,
    '& > *': { width: '100%', minHeight: '44px', boxSizing: 'border-box' },
    '& > button': { justifyContent: 'space-between' },
  }),
  group: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  /**
   * A group adds no hairline of its own (flat-UI council, round 1: one weight for group and item rows): the last row's
   * bottom hairline is the line above the next stage's header, which drew 2 px where both met.
   */
  groupSection: css.class({ minWidth: 0 }),
  /**
   * A group header (council round 15): sticky over its rows on a light tinted band, the stage's glyph, its name in the
   * list's heaviest weight and its count, so the header reads one step above the rows under it.
   */
  groupHead: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    minHeight: '36px',
    margin: 0,
    paddingInline: 1,
    // Flat (council round 19): the page's own ground under a hairline, no tinted band; sticky still needs it opaque.
    backgroundColor: 'bg',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    fontSize: 'sm',
    fontWeight: 'medium',
    color: 'fg-muted',
    // Only a pointer that hovers hides the menu: a touch screen has no hover to reveal it, so it stays drawn there.
    hoverable: { '&:not(:hover):not(:focus-within) > [data-work-group-more]:not([aria-expanded="true"])': { opacity: 0 } },
    paneCompact: { paddingInline: 1.5 },
    phone: { paddingInline: 1.5, backgroundColor: 'bg' },
  }),
  /** The header's whole line folds its group: Linear's group header, its chevron always drawn so the fold is visible. */
  groupToggle: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '28px',
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: focusRing,
    '&[aria-expanded="false"] > [data-work-chevron]': { transform: 'rotate(-90deg)' },
    // The chevron starts where the rows' glyph does, so the header and its rows share one glyph column.
    paneCompact: { paddingInline: 0 },
    phone: { minHeight: 'tap', paddingInline: 0 },
  }),
  groupChevron: css.class({ width: '14px', height: '14px', color: 'fg-subtle' }),
  /** A group's or a lane's count: plain muted text after its name, no pill (council round 17, Linear's group header). */
  groupCount: css.class({ color: 'fg-subtle', fontSize: 'xs', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  /**
   * One row reads status → title (council round 13): the stage's glyph leads, the title and its chips follow, and a
   * right-aligned meta column (owner, age) ends every row on one scan line.
   */
  row: css.class({
    ...rowFrame,
    // Glyph, id, title and its chips, then the rail: one height and the same columns on every row (council round 20).
    gridTemplateColumns: '14px 64px minmax(0, 1fr) auto',
    paneCompact: { ...rowFrame.paneCompact, gridTemplateColumns: '14px minmax(0, 1fr) auto' },
    phone: { ...rowFrame.phone, gridTemplateColumns: '14px minmax(0, 1fr) auto' },
  }),
  /** The row's id: a short muted mono key a person can cite, before the title; the sheet names it on a phone. */
  rowId: css.class({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-subtle',
    paneCompact: { display: 'none' },
    phone: { display: 'none' },
  }),
  /** The li holds the row and its hover overflow, which sits over the row's reserved end. */
  rowItem: css.class({
    position: 'relative',
    hoverable: { '&:not(:hover):not(:focus-within) > [data-work-row-more]:not([aria-expanded="true"])': { opacity: 0 } },
  }),
  /**
   * A joined row: its glyph under the group's, the title, its source and that source's word, who has it, its age; other
   * sources' lines under the title. A narrow pane puts the source under the title and drops the owner.
   */
  joinedRow: css.class(rowFrame, {
    gridTemplateColumns: '14px minmax(0, 1fr) 200px 32px 40px',
    height: 'auto',
    minHeight: '36px',
    paddingInlineStart: '38px',
    $raw: { paddingBlock: '7px', lineHeight: '20px' },
    paneCompact: { gridTemplateColumns: '14px minmax(0, 1fr) auto', height: 'auto', minHeight: '56px', paddingInlineStart: '34px', paddingInlineEnd: '4px' },
    phone: { gridTemplateColumns: '14px minmax(0, 1fr) auto', height: 'auto', minHeight: '56px', paddingInlineStart: '34px', paddingInlineEnd: '4px' },
  }),
  joinedGlyph: css.class({ display: 'inline-flex', gridColumn: '1', gridRow: '1', paneCompact: { gridRow: '1 / 3' }, phone: { gridRow: '1 / 3' } }),
  /** A row a person can drag: its grip takes the state circle's place under a pointer or the keyboard; a touch screen, with no hover, keeps the grip. */
  joinedDrag: css.class({
    '& [data-work-dot]': { display: 'none' },
    hoverable: {
      '&:not(:hover, :has(:focus-visible), [data-dragging]) [data-work-dot]': { display: 'inline-flex' },
      '&:not(:hover, :has(:focus-visible), [data-dragging]) [data-work-grip]': { display: 'none' },
    },
  }),
  joinedTitle: css.class({ display: 'flex', alignItems: 'center', gap: 1, gridColumn: '2', gridRow: '1', minWidth: 0 }),
  joinedNeedsWide: css.class({ flex: 'none', paneCompact: { display: 'none' }, phone: { display: 'none' } }),
  joinedNeedsNarrow: css.class({ display: 'none', flex: 'none', paneCompact: { display: 'inline-flex' }, phone: { display: 'inline-flex' } }),
  joinedFrom: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    gridColumn: '3',
    gridRow: '1',
    minWidth: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    paneCompact: { gridColumn: '2', gridRow: '2' },
    phone: { gridColumn: '2', gridRow: '2' },
  }),
  joinedIcon: css.class({ flex: 'none', width: '14px', height: '14px', paneCompact: { display: 'none' }, phone: { display: 'none' } }),
  joinedWords: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }),
  joinedWord: css.class({ color: 'fg', paneCompact: { color: 'inherit' }, phone: { color: 'inherit' } }),
  joinedOwner: css.class({ display: 'inline-flex', gridColumn: '4', gridRow: '1', paneCompact: { display: 'none' }, phone: { display: 'none' } }),
  joinedAge: css.class({
    gridColumn: '5',
    gridRow: '1',
    justifySelf: 'end',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    paneCompact: { gridColumn: '3', gridRow: '1 / 3' },
    phone: { gridColumn: '3', gridRow: '1 / 3' },
  }),
  joinedLine: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, gridColumn: '2 / -1', minWidth: 0, color: 'fg-muted', fontSize: 'xs' }),
  joinedLineIcon: css.class({ flex: 'none', width: '14px', height: '14px' }),
  joinedNotes: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  refreshNotes: css.class({ maxHeight: '25%', overflowY: 'auto', overflowWrap: 'anywhere' }),
  joinedNote: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    minHeight: '36px',
    paddingInline: 2,
    color: 'fg-muted',
    fontSize: 'xs',
    phone: { minHeight: 'tap', paddingInline: 1.5 },
  }),
  /** The phone's Needs you beside the Filter field, while the list is the joined one. */
  needsBeside: css.class({ display: 'none', phone: { display: 'inline-flex', height: 'tap', flex: 'none', paddingInline: 1 } }),
  /** The row's overflow `…`: shown on hover or focus, at the row's right end; a narrow pane or a phone opens the sheet instead. */
  rowMore: css.class({
    position: 'absolute',
    top: '4px',
    right: '8px',
    color: 'fg-subtle',
    paneCompact: { display: 'none' },
    phone: { display: 'none' },
  }),
  /** The stage's glyph, leading the row: the stage band names the stage, so no row repeats an author's word beside it. */
  status: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    minWidth: 0,
    color: 'fg-muted',
  }),
  /**
   * The row's right meta column (council round 15): only the cells some row of its group fills, each one fixed width, so
   * the rows of a group end on one scan line and a group nobody holds draws no owner cell at all.
   */
  rowMeta: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 1,
    flex: 'none',
    paneCompact: { gap: 0 },
    phone: { gap: 0 },
  }),
  /** The rail's slots, each one fixed width whether it holds something or not; a phone or a narrow pane folds an empty one (`railFold`). */
  railTag: css.class({ display: 'inline-flex', justifyContent: 'flex-end', width: '32px', flex: 'none', paneCompact: railFold, phone: railFold }),
  railSource: css.class({
    display: 'inline-flex',
    justifyContent: 'flex-start',
    width: '96px',
    minWidth: 0,
    flex: 'none',
    paneCompact: { display: 'none' },
    phone: { display: 'none' },
  }),
  railOwner: css.class({
    display: 'inline-flex',
    justifyContent: 'center',
    width: '36px',
    flex: 'none',
    paneCompact: railFold,
    phone: { width: '28px', ...railFold },
  }),
  railAge: css.class({
    display: 'inline-flex',
    justifyContent: 'flex-end',
    width: '56px',
    flex: 'none',
    paneCompact: { width: '40px', ...railFold },
    phone: { width: '40px', ...railFold },
  }),
  /** A `(P1)` tag lifted out of a title: the quiet chip, in mono so tags line up. */
  tagChip: css.class({ flex: 'none', fontFamily: 'mono', whiteSpace: 'nowrap' }),
  /** A placeholder only a wide row needs: a phone or a narrow pane keeps its compact two-line row. */
  wideOnly: css.class({ paneCompact: { display: 'none' }, phone: { display: 'none' } }),
  /** A folded group says so in a row of its own, with the way back: never a bare header over nothing. */
  folded: css.class({ color: 'fg-subtle', fontStyle: 'normal' }),
  /** The results' quiet end under a filter: how many items it kept. */
  resultsFoot: css.class({ margin: 0, paddingBlock: 1.5, paddingInline: 2, color: 'fg-subtle', fontSize: 'xs', phone: { paddingInline: 1.5 } }),
  /** A group header's hover menu button, after the fold. */
  groupMore: css.class({
    marginInlineStart: 'auto',
    color: 'fg-subtle',
    phone: { display: 'none' },
  }),
  /** A `…` menu's card (a row's, a group's, a lane's, the phone header's), in the top layer: no lane or list clips it. */
  popMenu: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '200px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    fontWeight: 'normal',
    outline: 'none',
  }),
  title: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  /** The title and its chips on one line; a phone wraps the chips under a full-width title. */
  titleLine: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minWidth: 0,
  }),
  /** A phone gives it a line of its own: beside the words only its first letters fit. */
  about: css.class({
    color: 'fg-muted',
    fontWeight: 'normal',
    phone: { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis' },
  }),
  titleText: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 'medium',
  }),
  /** A group's `Show N more` (and a folded group's row) is its last row, its words where the titles start (round 16). */
  more: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '36px',
    paddingInlineStart: '42px',
    paddingInlineEnd: '16px',
    paneCompact: { paddingInlineStart: '38px' },
    border: 'none',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    background: 'none',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: focusRing,
    phone: { minHeight: 'tap', paddingInlineStart: '38px' },
  }),
  /** A lane's `N more below`, under its cards and outside their fade: a quiet hint, not a control (the lane scrolls). */
  laneRest: css.class({ flex: 'none', margin: 0, paddingInline: 1.5, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'xs', textAlign: 'center' }),
  /** The row's chips, right after its title: never shrinking, so the title gives way before a chip does. */
  metaCell: css.class({ display: 'inline-flex', alignItems: 'center', flex: 'none', gap: 1, minWidth: 0 }),
  owner: css.class({ display: 'inline-flex', alignItems: 'center', flex: 'none' }),
  /** A thread's identity tile: its initial on its identity colour (`AgentTones`), 20 px as on Questions, with the small radius. */
  avatar: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    minWidth: '22px',
    height: '20px',
    paddingInline: 0.25,
    boxSizing: 'border-box',
    borderRadius: 'sm',
    fontSize: '3xs',
    fontWeight: 'semibold',
    lineHeight: 'none',
  }),
  /** The kind and state chip after a title and on a card: small, never wrapping. */
  kindChip: css.class({ flex: 'none', whiteSpace: 'nowrap' }),
  /** The plan (or workstream) a row comes from, when the header does not name it: a quiet word chip. */
  source: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  fieldGlyph: css.class({ width: '12px', height: '12px' }),
  queue: css.class({
    color: 'fg-muted',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    paneCompact: { display: 'none' },
    phone: { display: 'none' },
  }),
  /** Work that stopped short of main: unlike a queue place it shows at every width, because nothing else says it. */
  stopped: css.class({ flex: 'none', color: 'warning-ink', fontSize: 'xs', whiteSpace: 'nowrap' }),
  /** The row's age, or else its place in the plan: the last chip. */
  when: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  you: css.class({ flex: 'none', fontSize: 'xs', fontWeight: 'medium' }),
  /** Linear's board: one column per stage, each scrolling its own cards; the board scrolls sideways past five. */
  board: css.class({
    display: 'flex',
    gap: 1,
    height: '100%',
    minHeight: 0,
    paddingBottom: 1,
    boxSizing: 'border-box',
    overflowX: 'auto',
    // The board ends on a 16 px spacer that, with its 8 px padding, sits under the 24 px edge fade: the last lane
    // (Closed's strip) is never cut by it.
    '&::after': { content: '""', flex: '0 0 16px' },
    // A phone snaps one lane to the viewport at a time, so a card's state (`decided`) is never cut at the edge.
    phone: { gap: 1, paddingInline: 1.5, $raw: { scrollSnapType: 'x mandatory', scrollPaddingInline: '12px' } },
  }),
  /**
   * The board's frame: the sideways scroll, and a mask over the last 24 px of the visible box (not of the scrolled
   * content), so the lane the right edge cuts visibly fades out on every theme instead of ending as a clipped card.
   */
  boardFrame: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minHeight: 0,
    minWidth: 0,
    $raw: {
      maskImage: 'linear-gradient(to right, #000 calc(100% - 24px), transparent)',
      WebkitMaskImage: 'linear-gradient(to right, #000 calc(100% - 24px), transparent)',
    },
    // A phone's next lane is a peek, not a reading surface: its cards fade out over the last 56 px, so their words never
    // end cut mid-glyph at the screen's edge, while its name stays clear of the fade (council round 18).
    phone: {
      $raw: {
        maskImage: 'linear-gradient(to right, #000 calc(100% - 56px), transparent)',
        WebkitMaskImage: 'linear-gradient(to right, #000 calc(100% - 56px), transparent)',
      },
    },
  }),
  /** A lane cut by the right edge fades out over 24 px, the same on a desktop and a phone: more board, not a clipped card. */
  boardFade: css.class({
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    zIndex: 2,
    width: '24px',
    pointerEvents: 'none',
    $raw: { backgroundImage: 'linear-gradient(to right, transparent, var(--notre-color-bg))' },
    // A phone's next lane is a peek: a wide, visible fade over it, so it reads as more board (council round 19).
    phone: { width: '56px' },
  }),
  column: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 200px',
    // Five lanes fit the panel's ~930 px body (four filled lanes and a collapsed one); a narrower pane or a phone
    // scrolls sideways instead of squeezing a card.
    minWidth: '200px',
    minHeight: 0,
    borderRadius: 'md',
    backgroundColor: 'bg-sidebar',
    // A phone shows one lane and the start of the next (council round 14). Measured at 390 px (round 16): the longest
    // lane head, `In progress 46` and its menu, needs 196 px, so a lane is the width less 144 px and the next lane's
    // name ends before the 24 px edge fade instead of ellipsizing in a lane too narrow for its own head.
    phone: { flex: '0 0 calc(100% - 144px)', minWidth: 0, $raw: { scrollSnapAlign: 'start' } },
  }),
  /** A lane's head: its name and count, its place among the lanes on a phone, and its menu. */
  columnHead: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    minHeight: '40px',
    paddingBlock: 0.5,
    paddingInlineStart: '12px',
    paddingInlineEnd: '4px',
    margin: 0,
    phone: { gap: 0.75 },
  }),
  columnTitle: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, margin: 0, fontSize: 'sm', fontWeight: 'medium', phone: { gap: 0.75 } }),
  /** A lane's name over its one-line description (GitHub's board column note), which ellipsizes rather than wraps. */
  columnTitles: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0 }),
  columnHint: css.class({
    margin: 0,
    paddingInlineStart: '22px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-subtle',
    fontSize: 'xs',
    phone: { display: 'none' },
  }),
  columnName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  laneMenuButton: css.class({ flex: 'none', color: 'fg-subtle' }),
  /** Dots beside the lane's name on a phone, the current lane filled (iOS's page control); each dot scrolls to its lane. */
  // Under the lane's name, so the name never gives way to them; the 44 px targets overlap the head's padding instead of
  // making it taller.
  laneDots: css.class({
    display: 'none',
    phone: { display: 'inline-flex', alignItems: 'center', flex: 'none', paddingInlineStart: '14px', $raw: { marginBlock: '-14px -12px' } },
  }),
  /** One dot's 16 × 44 px target around its 6 px dot, so a thumb lands on it (council round 14). */
  laneDot: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '44px',
    padding: 0,
    border: 'none',
    background: 'none',
    cursor: 'pointer',
    _focusVisible: focusRing,
    '&::before': { content: '""', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'border-strong' },
    '&[aria-current="true"]::before': { backgroundColor: 'fg-muted' },
  }),
  laneHint: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'xs' }),
  laneMenuItem: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    minHeight: '32px',
    paddingInline: 1.25,
    border: 'none',
    borderRadius: 'md',
    background: 'none',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: 'tap' },
  }),
  /** An empty lane folds to a 44 px strip that still reads as a lane: glyph, count, then its name turned to read upward. */
  columnEmpty: css.class({
    display: 'flex',
    flex: '0 0 44px',
    minWidth: '44px',
    minHeight: 0,
    justifyContent: 'center',
    paddingBlock: 1,
    borderRadius: 'md',
    backgroundColor: 'bg-sidebar',
  }),
  columnEmptyHead: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    margin: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    fontWeight: 'medium',
  }),
  columnEmptyName: css.class({ whiteSpace: 'nowrap', $raw: { writingMode: 'vertical-rl', transform: 'rotate(180deg)' } }),
  /**
   * A lane's cards scroll on their own; the last visible card fades out over the lane's last 32 px (council round 15), so
   * the fold reads as more cards, and the 32 px bottom padding lets the last card scroll clear of the fade.
   */
  columnCards: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '0 1 auto',
    // 6 px: `cardGap`, what a card's measured offset counts between cards.
    gap: 0.75,
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: 0.75,
    // The last card fades only while more cards wait below it: an honest fade, gone at the lane's end.
    '&[data-work-more-below="true"]': {
      $raw: {
        maskImage: 'linear-gradient(to bottom, #000 calc(100% - 40px), transparent)',
        WebkitMaskImage: 'linear-gradient(to bottom, #000 calc(100% - 40px), transparent)',
      },
    },
  }),
  /** One card anatomy (council round 12): the id and source line, two lines of title, the chip row, as tall as its content. */
  card: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: 'none',
    gap: 0.75,
    boxSizing: 'border-box',
    width: '100%',
    padding: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { borderColor: 'border-strong' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    '&[data-caret="true"]': { borderColor: 'border-strong' },
    '&[aria-current="true"]': { borderColor: 'accent' },
    overflow: 'hidden',
  }),
  /** The title, two lines at most: a card's height follows its content (council round 13). */
  cardTitle: css.class({
    display: '-webkit-box',
    overflow: 'hidden',
    fontWeight: 'medium',
    lineHeight: 'snug',
    // The heaviest line on the card (council round 16): medium weight, one size above the meta line.
    fontSize: 'base',
    flex: 'none',
    // Two lines at most (council round 19), the whole title in its tip; the card fits its content (council round 20).
    $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical', overflowWrap: 'break-word' },
  }),
  /** The card's one meta line (council round 15): its source and id, then its owner's tile at the top-right corner. */
  cardTop: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    minHeight: '20px',
    paddingInlineEnd: '28px',
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  cardId: css.class({ flex: 'none', fontFamily: 'mono' }),
  /** The card's chip row: its kind, marks and age, its owner's tile at the end. */
  cardMeta: css.class({
    display: 'flex',
    marginTop: 'auto',
    // One baseline for the footer's chips and counts (council round 20).
    alignItems: 'baseline',
    justifyContent: 'flex-start',
    flexWrap: 'nowrap',
    overflow: 'hidden',
    minHeight: '20px',
    gap: 1.25,
    color: 'fg-subtle',
    fontSize: 'xs',
    minWidth: 0,
  }),
  /** A card's counts and age: plain text with an icon, no box (council round 16). */
  cardChip: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }),
  /**
   * The source's short label as quiet neutral text, whole (council round 18): colour belongs to state chips only, so a
   * source never reads like a state. The full title is in its tip.
   */
  cardSource: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  /** The owner in one fixed corner of every card, whatever the line beside it holds (council round 20). */
  cardOwner: css.class({ position: 'absolute', top: '10px', right: '10px', display: 'inline-flex' }),
  /**
   * The item's sheet: docked to the right edge of the body at full height, as Linear's peek and GitHub's issue pane, so the
   * list keeps its width and a long item never clips the rows under it. A narrow pane or a phone gives the sheet the whole
   * body.
   */
  peek: css.class({
    position: 'absolute',
    top: 0,
    right: 0,
    // A docked pane the panel's full height (council round 13): never a card that stops partway down the list.
    bottom: 0,
    zIndex: 3,
    display: 'flex',
    flexDirection: 'column',
    width: 'min(460px, max(360px, 40%))',
    minWidth: 0,
    // One scrolling surface from the bar to the bottom (council round 14): the bar and the footer stick to its edges and
    // keep their own height in its flow, so the last section scrolls fully clear of the footer.
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    $raw: { scrollPaddingBlock: '64px' },
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    backgroundColor: 'bg-raised',
    paneCompact: { left: 0, width: 'auto', borderLeftWidth: 0 },
    phone: { left: 0, width: 'auto', borderLeftWidth: 0 },
  }),
  /** The peek's title bar: fixed at the top, the body scrolls under it. */
  peekBar: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    paddingInline: 2,
    backgroundColor: 'bg-raised',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { paddingInline: 1.5 },
  }),
  peekStage: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, flex: '1 1 auto', minWidth: 0, fontSize: 'sm', color: 'fg-muted' }),
  /**
   * The sheet's content, in the sheet's own scroll: it grows to push the footer to the bottom of a short item. Sections sit
   * 20 px apart (a 12 px gap and an 8 px rule inset), the list's own gap between groups.
   */
  peekBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 0 auto',
    gap: 1.5,
    padding: 2.5,
    minWidth: 0,
    // A phone keeps the shell's bottom action bar's height clear, so the last section never ends under it (council round 19).
    phone: { padding: 1.5, $raw: { paddingBottom: '64px' } },
  }),
  peekTitle: css.class({ margin: 0, fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug', letterSpacing: 'display', overflowWrap: 'anywhere' }),
  peekHead: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, minWidth: 0 }),
  /** The kind's glyph before the sheet's title, centred on its first line. */
  kindGlyph: css.class({ display: 'inline-flex', flex: 'none', width: '18px', height: '18px', marginTop: 0.75, color: 'fg-subtle' }),
  closeX: css.class({ phone: { display: 'none' } }),
  /** The sheet's footer: the person's verbs in words, the primary first; on a phone it stays in thumb reach. */
  peekFooter: css.class({
    position: 'sticky',
    bottom: 0,
    zIndex: 1,
    display: 'flex',
    flex: 'none',
    gap: 1,
    paddingInline: 2.5,
    paddingBlock: 1.25,
    backgroundColor: 'bg-raised',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    phone: { paddingInline: 1.5 },
  }),
  activityAge: css.class({ marginInlineStart: 'auto', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  /**
   * A Related row (council round 9): one hoverable row with the stage's glyph, the item's title (two lines at most), its
   * stage on the right of the same line, then the way into its thread when it has one.
   */
  relatedRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1,
    marginInline: -1,
    borderRadius: 'sm',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
  }),
  relatedOpen: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: '1 1 auto',
    gap: 0.75,
    minWidth: 0,
    minHeight: '32px',
    padding: 0,
    border: 'none',
    background: 'none',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: focusRing,
    phone: { minHeight: 'tap' },
  }),
  relatedGlyph: css.class({ flex: 'none', width: '12px', height: '12px' }),
  /** A Related title keeps its words: two lines at most, wrapped between words (council round 17), the whole in its tip. */
  relatedTitle: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    display: '-webkit-box',
    overflow: 'hidden',
    $raw: { lineHeight: '20px', WebkitLineClamp: '2', WebkitBoxOrient: 'vertical', overflowWrap: 'break-word' },
  }),
  /** A Related row's stage: a dot in the stage's hue and its word, quiet text rather than a grey slab (council round 17). */
  relatedStage: css.class({ flex: 'none', marginInlineStart: 'auto', whiteSpace: 'nowrap' }),
  back: css.class({ display: 'none', phone: { display: 'inline-flex' } }),
  backGlyph: css.class({ width: '16px', height: '16px' }),
  /**
   * The sheet's property strip under the title (council round 16, Linear's issue properties): Stage · Owner · Age · Source ·
   * File as icon and value pairs on one line that wraps onto a second when the sheet is narrow; the labels are in the
   * tips and for screen readers.
   */
  props: css.class({
    display: 'grid',
    gridTemplateColumns: '88px minmax(0, 1fr)',
    margin: 0,
    minWidth: 0,
    // The fold's last line ends on the sheet's edge, no hairline under it (council round 19: no double rule).
    '& > :last-child': { borderBottomWidth: 0 },
  }),
  /** The key-property strip under the title (council round 19, Linear's issue header): Stage · Owner · Age on one line. */
  strip: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 2, rowGap: 0.75, margin: 0, minWidth: 0 }),
  stripItem: css.class({ display: 'inline-flex', alignItems: 'center', minWidth: 0 }),
  /** One label and value line, a hairline under it (Linear's and Notion's property list). */
  prop: css.class({
    display: 'grid',
    gridColumn: '1 / -1',
    gridTemplateColumns: 'subgrid',
    alignItems: 'center',
    minWidth: 0,
    minHeight: '32px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { minHeight: 'tap' },
  }),
  propLabel: css.class({ color: 'fg-subtle', fontSize: 'sm' }),
  /** The id and the ledger shorthand: quiet mono, as the agent's own text. */
  propMono: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle' }),
  propValue: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    minHeight: '20px',
    margin: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    $raw: { lineHeight: '20px' },
  }),
  /** The File value's copy button: its 44 px phone target overlaps the strip's air, so the line stays as tall as the others. */
  propLink: css.class({ color: 'fg-muted', _hover: { color: 'fg' }, phone: { $raw: { marginBlock: '-12px' } } }),
  /** A value's words: whole, wrapping inside a long path or title rather than cut. */
  propText: css.class({ minWidth: 0, whiteSpace: 'normal', overflowWrap: 'anywhere' }),
  factGlyph: css.class({ width: '14px', height: '14px', color: 'fg-subtle' }),
  /** Previous and next in the sheet's bar. */
  stepper: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, flex: 'none' }),
  chevronUp: css.class({ transform: 'rotate(180deg)' }),
  /** The footer's verbs share its width: full-width targets, Close ask first. */
  footerButton: css.class({ flex: '1 1 0', minWidth: 0, justifyContent: 'center' }),
  questions: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    paddingBlock: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  question: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  questionText: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  optionList: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  option: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, fontSize: 'sm' }),
  optionLabel: css.class({ flex: 'none', color: 'fg-subtle', fontFamily: 'mono', fontSize: 'xs' }),
  optionText: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  optionMark: css.class({ flex: 'none', color: 'accent-ink', fontSize: 'xs' }),
  decision: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs' }),
  /** Other plugins' parts of the sheet: no line and no gap for one that draws nothing. */
  peekPlace: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    minWidth: 0,
    paddingTop: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    '& > [data-slot-item]:not(:has(> :not([hidden], :empty)))': { display: 'none' },
    '&:not(:has(> [data-slot-item] > :not([hidden], :empty)))': { display: 'none' },
  }),
  peekSection: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    paddingTop: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  /** The sheet's description: the ledger line's own words, prose under the property grid (Plane's description block). */
  note: css.class({ margin: 0, fontSize: 'sm', lineHeight: 'base', color: 'fg-muted', overflowWrap: 'anywhere' }),
  noDescription: css.class({ margin: 0, fontSize: 'sm', color: 'fg-subtle' }),
  showAll: css.class({ alignSelf: 'flex-start', fontSize: 'xs' }),
  changed: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs' }),
  /** A foldable section's head (Related 3, Activity 2): its chevron, its name and its count, the whole line a button. */
  sectionToggle: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    width: '100%',
    minHeight: '28px',
    padding: 0,
    border: 'none',
    background: 'none',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: focusRing,
    '&[aria-expanded="false"] > [data-work-chevron]': { transform: 'rotate(-90deg)' },
    phone: { minHeight: 'tap' },
  }),
  sectionCount: css.class({ color: 'fg-subtle', fontSize: 'xs', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  peekSectionTitle: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  peekList: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column' }),
  linkRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    marginInline: -1,
    border: 'none',
    borderRadius: 'sm',
    background: 'none',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: focusRing,
    phone: { minHeight: 'tap' },
  }),
  linkButton: css.class({
    padding: 0,
    border: 'none',
    background: 'none',
    color: 'accent-ink',
    font: 'inherit',
    cursor: 'pointer',
    textAlign: 'start',
    _hover: { textDecoration: 'underline' },
    phone: { minHeight: 'tap' },
  }),
  mono: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  /** One change in the Activity timeline (Linear's activity row): glyph, who and what in muted words, the values, the age. */
  eventRow: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    width: '100%',
    paddingBlock: 0.75,
    fontSize: 'sm',
    lineHeight: 'base',
    color: 'fg-muted',
    listStyle: 'none',
    '&::-webkit-details-marker': { display: 'none' },
    // One rhythm on a phone too: the same padding on every row, enough for a 44 px target on one line.
    phone: { paddingBlock: 1.5 },
  }),
  /** A row that opens or copies: the whole row is its target. */
  eventButton: css.class({
    paddingInline: 0,
    border: 'none',
    color: 'fg-muted',
    background: 'none',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    borderRadius: 'sm',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  /** Each row carries its piece of the connector GitHub draws through a timeline's glyphs. */
  eventItem: css.class({
    position: 'relative',
    _before: { content: '""', position: 'absolute', insetBlock: 0, left: '7px', width: '1px', backgroundColor: 'border' },
    '&:first-child::before': { top: '12px' },
    '&:last-child::before': { bottom: 'auto', height: '12px' },
    '&:only-child::before': { display: 'none' },
  }),
  /** The glyph on the first line of a wrapped row, on the sheet's own color so the connector passes behind it. */
  eventMark: css.class({
    position: 'relative',
    display: 'inline-flex',
    flex: 'none',
    marginTop: 0.25,
    backgroundColor: 'bg-raised',
    paddingBlock: 'px',
  }),
  eventText: css.class({ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }),
  eventActor: css.class({ color: 'fg', fontWeight: 'medium' }),
  eventValue: css.class({ color: 'fg', textDecoration: 'none' }),
  eventOld: css.class({ color: 'fg-subtle', textDecorationColor: 'fg-subtle' }),
  eventPair: css.class({ display: 'inline-block', maxWidth: '100%' }),
  /** The mark of a change read from a commit, on the time rail before its age. */
  eventFrom: css.class({ display: 'inline-flex', flex: 'none', marginTop: 0.5, marginInlineStart: 'auto', color: 'fg-subtle', opacity: 0.6 }),
  eventFromGlyph: css.class({ width: '12px', height: '12px' }),
  eventAge: css.class({ flex: 'none', minWidth: '28px', marginTop: 0.25, textAlign: 'end' }),
  /** A reworded line folds its old and new words under the row (the research's word diff, folded). */
  eventFold: css.class({
    '& > summary': { cursor: 'pointer', _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' } },
    '&[open] > summary': { color: 'fg' },
  }),
  eventDiff: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    paddingInlineStart: '22px',
    paddingBottom: 1,
    fontSize: 'sm',
    lineHeight: 'base',
    overflowWrap: 'anywhere',
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  words: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  changelog: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    padding: 3,
    maxWidth: '80ch',
    paneCompact: { padding: 1.5, maxWidth: 'none' },
    phone: { padding: 1.5 },
  }),
  week: css.class({ display: 'flex', flexDirection: 'column', gap: 1, scrollMarginTop: '4px' }),
  /** The day stays named while its lines scroll under it (GitHub's commit list). */
  // On a narrow pane or a phone it sits under the sticky Jump to day, never behind it.
  dayHead: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    backgroundColor: 'bg',
    paddingBlock: 1,
    marginBlock: 0,
    paneCompact: { top: '52px' },
    phone: { top: '52px' },
  }),
  dayCount: css.class({ color: 'fg-subtle', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  /** The changelog's scroller and its day rail side by side; the rail steps aside on a narrow pane or a phone. */
  changelogBody: css.class({ display: 'flex', flex: '1 1 auto', minHeight: 0, minWidth: 0 }),
  dayRail: css.class({
    flex: 'none',
    width: '64px',
    overflowY: 'auto',
    paddingBlock: 3,
    borderInlineStartWidth: '1px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'border',
    paneCompact: { display: 'none' },
    phone: { display: 'none' },
  }),
  dayRailList: css.class({ listStyleType: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }),
  dayMark: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    width: '100%',
    height: '22px',
    paddingInline: 1,
    border: 'none',
    background: 'transparent',
    cursor: 'pointer',
    borderRadius: 'sm',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    '&[aria-current="true"] > span:last-child': { backgroundColor: 'accent' },
    '&[aria-current="true"] > span:first-child': { color: 'accent-ink' },
  }),
  dayMarkDate: css.class({ width: '16px', textAlign: 'end', fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  dayMarkBar: css.class({ display: 'block', height: '6px', borderRadius: 'full', backgroundColor: 'fg-muted', transition: 'background-color 120ms' }),
  dayRailMonth: css.class({ display: 'block', paddingInline: 1, paddingBlock: 0.5, fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted' }),
  wrap: css.class({ overflowWrap: 'anywhere' }),
  dayJump: css.class({ display: 'none', paneCompact: dayJumpShown, phone: dayJumpShown }),
  lineToggle: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    verticalAlign: 'middle',
    width: '20px',
    height: '20px',
    padding: 0,
    border: 'none',
    borderRadius: 'sm',
    background: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', opacity: 1 },
    '&[aria-expanded="true"] > span': { transform: 'rotate(180deg)' },
    // Quiet until the line is pointed at (GitHub's row actions): a chevron on every line read as noise.
    opacity: 0,
    '&[aria-expanded="true"]': { opacity: 1 },
    phone: { width: '32px', height: '32px', opacity: 1 },
  }),
  lineChevron: css.class({ width: '12px', height: '12px', transition: 'transform 120ms' }),
  lineDetails: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginBlock: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    fontSize: 'sm',
  }),
  lineFacts: css.class({
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    columnGap: 2,
    rowGap: 0.5,
    margin: 0,
    '& dt': { color: 'fg-subtle' },
    '& dd': { margin: 0, minWidth: 0, display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' },
    '& + &': { paddingTop: 1, borderBlockStartWidth: '1px', borderBlockStartStyle: 'solid', borderBlockStartColor: 'border' },
  }),
  ids: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  idCopy: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    fontFamily: 'mono',
    fontSize: 'xs',
    paddingBlock: 0,
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    background: 'bg',
    color: 'fg',
    cursor: 'pointer',
    _hover: { borderColor: 'border-strong' },
  }),
  none: css.class({ color: 'fg-subtle' }),
  idCopyIcon: css.class({ width: '11px', height: '11px', color: 'fg-subtle' }),
  areaList: css.class({
    margin: 0,
    paddingInlineStart: '20px',
    listStyleType: 'decimal',
    fontSize: 'base',
    lineHeight: 'base',
    overflowWrap: 'anywhere',
    '& > li + li': { marginBlockStart: '16px' },
    '& li::marker': { color: 'fg-muted', fontVariantNumeric: 'tabular-nums' },
    // A pointer that hovers shows a line's details toggle; a phone has it always (lineToggle's own `phone`).
    hoverable: { '& li:hover > [data-work-line-toggle], & li:hover > span > [data-work-line-toggle]': { opacity: 1 } },
  }),
  areaLines: css.class({
    marginTop: 1,
    marginBottom: 1,
    paddingInlineStart: '20px',
    listStyleType: 'decimal',
    '& > li + li': { marginBlockStart: '6px' },
  }),
  projectHead: css.class({ margin: 0, marginBottom: 1, fontSize: 'md', fontWeight: 'semibold', color: 'fg' }),
  entry: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '&:last-child': { borderBottomWidth: 0 },
  }),
  entryLines: css.class({ margin: 0, paddingInlineStart: '20px', fontSize: 'sm' }),
  entryMeta: css.class({ display: 'flex', alignItems: 'center', gap: 1, color: 'fg-subtle', fontSize: 'xs', minWidth: 0 }),
  hideOnPhone: css.class({ phone: { display: 'none' } }),
  /** A phone's header keeps its title line: the ledger's subtitle steps aside (council round 13). */
  // Round 15: a phone's title and count shrink to one quiet line, so the list starts higher.
  /** A sub-page's bar (`workstream.pages`): back arrow and title, the height of the projects page's bar. */
  pageBar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '52px',
    paddingInline: 0.5,
    flex: 'none',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  pageTitle: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'snug', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }),
  pageBody: css.class({ flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto' }),
  headerFrame: css.class({
    phone: {
      '& [data-panel-header] p': { display: 'none' },
      '& [data-panel-title]': { fontSize: 'lg' },
      '& [data-panel-header]': { paddingBlock: 0.5, alignItems: 'center', flexWrap: 'nowrap' },
    },
  }),
  /** The phone header's `…` (council round 15): Refresh lives in it, never in the Filters sheet. */
  phoneOnly: css.class({ display: 'none', phone: { display: 'inline-flex' } }),
  /** The Filters sheet's Needs you: its words at the start, a real switch at the end, the whole row one target. */
  switchRow: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, fontSize: 'sm', color: 'fg' }),
  /** The Filters sheet's Needs you: the whole row is the switch's 44 px target (council round 14). */
  needsRow: css.class({ minHeight: '44px', cursor: 'pointer' }),
  /** The view switch: three icon segments, 44 px wide targets on a phone. */
  views: css.class({ display: 'inline-flex', flex: 'none' }),
  // As tall as the Filter field beside it: the segmented control lost its track, which used to make up the difference.
  viewSegment: css.class({ minWidth: '32px', minHeight: '32px', paddingInline: 0.75, phone: { minWidth: 'tap', minHeight: 'tap' } }),
  /** The toolbar stays one row on a phone: the switch, the Filter field and the Filters button. */
  toolbar: css.class({ phone: { flexWrap: 'nowrap', gap: 1 } }),
}

const rowRef = (key: string) => Html.ref(`WorkRow-${key}`, 'button')
/** A joined group's header: where the focus goes when its row is not drawn any more. */
const stateRef = (state: WorkState) => Html.ref(`WorkState-${state}`, 'button')
/** A list group's way to its hidden rows: its Show N more, or its folded Show. */
const groupRestRef = (stage: BoardStage) => Html.ref(`WorkGroupRest-${stage}`, 'button')

/**
 * A row's own date: how long ago it changed, or — for a row whose source marks its date as an end (a shared task the
 * person holds carries its claim's end) — how long is left, in the one wording both pages read. Every other stamp keeps
 * `TextKit.age`, which answers `now` for a stamp a second ahead: another machine's clock is clock skew, not a deadline.
 */
const ageOf = (model: Pick<WorkModel, 'now'>, at: number | null, dateIs?: 'end') =>
  at === null ? '' : dateIs === 'end' ? endsIn({ now: model.now, at }) : TextKit.age({ now: model.now, at, style: 'row' })

/** The row's own date: its newest commit, else the handoff that stalled. Never invented. */ const rowDate = (row: BoardRow) => {
  const newest = row.commits.reduce<number | null>((at, commit) => (commit.at === null ? at : at === null ? commit.at : Math.max(at, commit.at)), null)
  if (newest !== null) return { at: newest, waiting: false }
  if (row.stalled !== null) return { at: row.stalled.since, waiting: true }
  return null
}

/** The plan (or workstream, else the file) a row comes from: every row has one. */
const sourceTitle = (row: BoardRow) => row.plan?.title ?? row.workstream?.title ?? row.path.split('/').at(-1) ?? row.path

/** Its name: the words before the first comma, clipped, so `Open work ledger, 2026-12-07` reads `Open work ledger`. */
const sourceName = (row: BoardRow) => TextKit.clip({ text: (sourceTitle(row).split(', ')[0] ?? sourceTitle(row)).trim(), max: 24 })

/** Words a source's first word must not be: `Open work ledger` read `Open`, which reads as a status (council round 17). */
const statusLike = new Set(['open', 'closed', 'done', 'queued'])

/**
 * Its short label, whole on a card or a phone row (round 16): the plan's declared `short:`, else the first word of its
 * name, else its last word when the first reads as a status (`Open work ledger` reads `Ledger`).
 */
const sourceShort = (row: BoardRow) => {
  if (row.plan?.short !== undefined) return row.plan.short
  const words = sourceName(row)
    .split(' ')
    .filter(word => word !== '')
  const first = words[0] ?? sourceName(row)
  const last = words.at(-1) ?? first
  return words.length < 2 || !statusLike.has(first.toLowerCase()) ? first : `${last.slice(0, 1).toUpperCase()}${last.slice(1)}`
}

/**
 * The plan or workstream more than half of `rows` come from, else null. The page header names the one most visible rows
 * share once, and a list group's rows leave out the one most of them share, so the meta column carries only what differs
 * per row (council rounds 6, 19). A row from another plan keeps its own name, because that is the signal telling it apart;
 * with no majority every row keeps its name.
 */
const majoritySource = (rows: ReadonlyArray<BoardRow>): string | null => {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(sourceTitle(row), (counts.get(sourceTitle(row)) ?? 0) + 1)
  for (const [title, count] of counts) if (count * 2 > rows.length) return title
  return null
}

/**
 * A note that is raw ledger shorthand (`queue C; no workspace`) rather than a sentence: short, no closing stop, and
 * either clauses split by semicolons or a lower-case start. The sheet shows it as a muted mono line, not as prose.
 */
const ledgerNote = (note: string) => note.length <= 80 && !/[.!?]$/u.test(note) && (note.includes(';') || /^[a-z]/u.test(note))

/** The note without the title the sheet already shows above it; empty when it only repeats that title (council round 6). */
const sheetNote = (row: Pick<BoardRow, 'title' | 'words' | 'note'>): string => {
  const note = row.note.trim()
  const title = row.words ?? row.title
  if (note === '' || note === title) return ''
  if (!note.startsWith(title)) return note
  return note
    .slice(title.length)
    .replace(/^[\s:;,—–-]+/u, '')
    .trim()
}

/**
 * The rows of the same plan (else the same file) around one row, the nearest three by line: the sheet's Related block, so
 * an item never sits over an empty half with nothing else of its plan in reach (council round 7).
 */
const relatedOf = (rows: ReadonlyArray<BoardRow>, row: BoardRow, max = 3): ReadonlyArray<BoardRow> => {
  return rows
    .filter(each => each.key !== row.key && rankGroupOf(each) === rankGroupOf(row))
    .toSorted((left, right) => Math.abs(left.line - row.line) - Math.abs(right.line - row.line) || left.line - right.line)
    .slice(0, max)
    .toSorted((left, right) => left.line - right.line)
}

/**
 * The row's place in the order its own plan (else its ledger file) lists it, 1 first: what fills a queued row's right
 * column when no date exists, instead of guessing one (never invented: it is a position, not a time).
 */
const placeOf = (rows: ReadonlyArray<BoardRow>, row: BoardRow): { readonly position: number; readonly label: string } | null => {
  const group = rows.filter(each => rankGroupOf(each) === rankGroupOf(row)).toSorted((left, right) => left.line - right.line || (left.id < right.id ? -1 : 1))
  const position = group.findIndex(each => each.key === row.key) + 1
  if (position === 0) return null
  const label = row.plan === null ? TextKit.clip({ text: row.workstream?.title ?? nameOf(row.path), max: 16 }) : 'plan'
  return { position, label }
}

/** Two queued rows of one plan (else one file), or two of another plugin's rows in one order: the only drops a move can write. */
const droppable = (model: WorkModel, dragged: string, target: string) => {
  const rows = model.board?.rows ?? []
  const from = rows.find(each => keyOf(each) === dragged)
  const onto = rows.find(each => keyOf(each) === target)
  if (from === undefined && Joined.moved(model, { key: dragged, target, edge: 'before' }) !== null) return true
  return from !== undefined && onto !== undefined && from.key !== onto.key && onto.stage === 'queued' && rankGroupOf(from) === rankGroupOf(onto)
}

/** The rows with `moved` put in front of or behind `onto` in their plan: the plan's lines dealt out again in the new order. */
const reordered = (input: { readonly rows: ReadonlyArray<BoardRow>; readonly moved: BoardRow; readonly onto: BoardRow; readonly edge: DropEdge }) => {
  const group = input.rows.filter(each => rankGroupOf(each) === rankGroupOf(input.moved)).toSorted((left, right) => left.line - right.line)
  const order = DragPreviews.placed({ order: group.map(each => each.key), dragged: input.moved.key, target: input.onto.key, edge: input.edge })
  const lines = new Map(order.map((key, index) => [key, group[index]?.line ?? 0]))
  return input.rows.map(each => {
    const line = lines.get(each.key)
    return line === undefined ? each : { ...each, line }
  })
}

/** The HTML drag data type a queued row carries: its row key. */
const itemDrag = 'application/x-notrecode-work-item'

/** A list row a person can drag among the rows of its own order, and drop another of them on. */
const dragItem = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, input: { readonly key: string; readonly id: string; readonly look: string }) => {
  const { key } = input
  return h.li
    .key(key)
    .class(classes(input.look, dragPreviewRow))
    .attr('data-work-drag', input.id)
    .attr('data-dragging', DragPreviews.draggingAttr(model.drag, key))
    .attr('data-drop-edge', DragPreviews.dropEdgeAttr(model.drag, key))
    .draggable({ [itemDrag]: key }, { effectAllowed: 'move' })
    .on('dragstart', () => WorkMessage.DraggedRow({ key }))
    .on('dragend', () => WorkMessage.DragEnded())
    .dropTarget({ accepts: [itemDrag], dropEffect: 'move' })
    .on('dragover', ({ y, height }) => WorkMessage.DraggedOver({ key, edge: DragPreviews.edgeAt({ y, height }) }))
    .on('dragleave', () => WorkMessage.DragLeft({ key }))
    .on('drop', ({ data, y, height }) => {
      const dragged = data[itemDrag] ?? ''
      return dragged === '' || dragged === key ? undefined : WorkMessage.DroppedRow({ key: dragged, target: key, edge: DragPreviews.edgeAt({ y, height }) })
    })
}

const gripOf = (h: Html.H<typeof WorkMessage.Type>) => h.span.attr('data-work-grip', '').attr('aria-hidden', 'true').class(classes(gripGlyph, grabHandle))

/** One property of the sheet's strip, drawn only when it has a value (council rounds 6 and 16). */
interface SheetFact {
  readonly key: 'stage' | 'owner' | 'source' | 'file' | 'id' | 'ledger'
  readonly label: string
  readonly value: string
  readonly tip?: string | undefined
  /** The text Copy puts on the clipboard, when the value is a copyable location. */
  readonly copy?: string | undefined
}

/**
 * The sheet's properties under the title (Stage · Owner · Age · Source · File · Id · Note, council rounds 16, 18). An
 * unknown Owner or Age is left out rather than drawn as a dash; Owner names the person a row waits on, the threads on it have
 * a section of their own. Every value is whole (council round 12): the source is its
 * full title. Raw ledger shorthand (`queue C; no workspace`) is a quiet Note property, never a body section.
 */
const sheetFacts = (row: BoardRow): ReadonlyArray<SheetFact> => {
  const note = sheetNote(row)
  const owner = ownerOf(row)
  const file = `${row.path.split('/').at(-1) ?? row.path}:${String(row.line)}`
  return [
    {
      key: 'stage',
      label: 'Stage',
      value: `${row.stageText}${row.suggestion ? ' · Suggested ' + stageWords[row.suggestion.stage] + ' · ' + row.suggestion.reason : ''}${row.stalled === null ? '' : ` · ${stalledWords[row.stalled.kind]}`}`,
    },
    ...(owner?.you === true ? [{ key: 'owner' as const, label: 'Owner', value: owner.name, tip: owner.name }] : []),
    { key: 'source', label: 'Source', value: sourceTitle(row) },
    { key: 'file', label: 'File', value: file, copy: `${row.path}:${String(row.line)}` },
    { key: 'id', label: 'Id', value: row.id, copy: row.id },
    ...(note !== '' && ledgerNote(note) ? [{ key: 'ledger' as const, label: 'Note', value: note }] : []),
  ]
}

/** The icon before a property's value: the stage's glyph, the owner's tile, a clock, the plan, the file. */
const factIcon = (h: Html.H<typeof WorkMessage.Type>, row: BoardRow, fact: SheetFact) => {
  if (fact.key === 'stage') return h.span.attr('aria-hidden', 'true').class(stageGlyphs[row.stage])
  if (fact.key === 'owner') return avatarOf(h, fact.value)
  const icon = { source: iconMasks.plan, file: iconMasks.file, id: iconMasks.pin, ledger: iconMasks.queue }[fact.key]
  return h.span.attr('aria-hidden', 'true').class(`${icon} ${styles.factGlyph}`)
}

/** The facts the strip under the sheet's title shows; the age is its own `last changed` line, the rest fold under Details. */
const stripKeys: ReadonlySet<SheetFact['key']> = new Set(['stage', 'owner'])

/** One property's value: its icon, then its words, or a copy button when the value is a location. */
const factValue = (h: Html.H<typeof WorkMessage.Type>, row: BoardRow, fact: SheetFact) =>
  h.dd
    .attr('data-work-fact', fact.key)
    .attr('data-tip', fact.tip === undefined ? fact.label : `${fact.label}: ${fact.tip}`)
    .class(fact.key === 'ledger' || fact.key === 'id' ? `${styles.propValue} ${styles.propMono}` : styles.propValue)
    .children(
      factIcon(h, row, fact),
      fact.copy === undefined
        ? h.span.attr('data-work-fact-text', '').class(styles.propText).children(fact.value)
        : h.button
            .attr('type', 'button')
            .attr('data-work-fact-text', '')
            .attr('data-tip', `Copy ${fact.copy}`)
            .class(`${styles.linkButton} ${styles.propText} ${styles.propLink}`)
            .on('click', WorkMessage.ClickedCopy({ text: fact.copy, what: 'location' }))
            .children(fact.value),
    )

/** A built row whose landing line was cancelled or refused and whose work main does not have. */
const stoppedOf = (h: Html.H<typeof WorkMessage.Type>, row: BoardRow, look: string) =>
  row.stopped === undefined
    ? []
    : [
        h.span
          .attr('data-work-stopped', String(row.stopped))
          .attr('data-tip', `Landing line ${String(row.stopped)} stopped and main does not have its work`)
          .class(look)
          .children('Stopped', h.span.class(styles.wideOnly).children(', not on main')),
      ]

/** A built row's place in its thread's landing queue. */
const queueOf = (h: Html.H<typeof WorkMessage.Type>, row: BoardRow) =>
  row.queue === null
    ? []
    : [
        h.span
          .attr('data-work-queue', String(row.queue.position))
          .class(styles.queue)
          .children(`#${String(row.queue.position)} to land`),
      ]

/**
 * Who holds the row: the person when it waits on them, else the thread working it; null when nobody does yet. Never
 * invented: an item no thread took has no owner.
 */
const ownerOf = (row: BoardRow): { readonly name: string; readonly you: boolean } | null => {
  if (row.attention !== null) return { name: 'You', you: true }
  const thread = row.threads[0]
  return thread === undefined ? null : { name: thread.title, you: false }
}

/**
 * The owner's identity tile: the thread's initial on its identity colour, the same tones the agents directory and the
 * mention chips paint (`AgentTones`), hashed from the thread's title so one thread keeps one colour everywhere.
 */
const avatarOf = (h: Html.H<typeof WorkMessage.Type>, name: string) =>
  h.span
    .attr('aria-hidden', 'true')
    .attr('data-work-avatar', '')
    .class(`${styles.avatar} ${AgentTones.tiles[AgentTones.of({ handle: name, tone: null })] ?? ''}`)
    .children(TextKit.initials(name))

/** The row's owner: `You` as a chip when the row waits on the person, else the thread's identity tile with its name in a tip. */
const ownerCellOf = (h: Html.H<typeof WorkMessage.Type>, row: BoardRow, marked = true) => {
  const owner = ownerOf(row)
  if (owner === null) return []
  if (owner.you && row.attention !== null)
    return [
      h.span
        .attr('data-work-needs', marked ? row.attention.action : undefined)
        .attr('data-tip', 'Needs your decision')
        .class(`${panelClasses.chipAccent} ${styles.you}`)
        .children('You'),
    ]
  return [
    h.span
      .attr('data-work-owner', marked ? owner.name : undefined)
      .attr('data-tip', owner.name)
      .class(styles.owner)
      .children(avatarOf(h, owner.name), h.span.class(srOnly).children(owner.name)),
  ]
}

/**
 * The row's kind and its own state as one chip (`Ask`, `Ask · decided`, `Item · ticked, no trailer`): the one state
 * language of the list and the board. A plain item says nothing, so its title starts where the chip would.
 */
const kindOptions = [
  { value: 'all', label: 'All' },
  { value: 'item', label: 'Items' },
  { value: 'ask', label: 'Asks' },
]

const kindWords = (row: BoardRow, sourced = false) => {
  const kind = row.kind === 'ask' ? 'Ask' : 'Item'
  const state = statusWord(row)
  // A bare `Ask` beside a source column that already says `Asks` says one fact twice (council round 18).
  if (state === '') return row.kind === 'ask' && !sourced ? kind : ''
  return `${kind} · ${state}`
}

/** A status chip takes its stage's tint, the glyph's own hue (council round 17): grey queued, amber running, blue built. */
const stageChips = {
  queued: panelClasses.chip,
  'in-progress': panelClasses.chipWarning,
  built: panelClasses.chipAccent,
  landed: panelClasses.chipSuccess,
  closed: panelClasses.chip,
} as const satisfies Record<BoardStage, string>

const kindChip = (
  h: Html.H<typeof WorkMessage.Type>,
  row: BoardRow,
  marker: 'data-work-kind' | 'data-work-meta-kind-chip' = 'data-work-kind',
  sourced = false,
) => {
  const words = kindWords(row, sourced)
  return words === ''
    ? []
    : [
        h.span
          .attr(marker, row.kind)
          .attr('data-work-status', statusWord(row) === '' ? undefined : statusWord(row))
          // An ask's chip is neutral (council round 19): a green `Ask · landed` beside You read as two competing states.
          .class(`${row.kind === 'ask' ? panelClasses.chip : stageChips[row.stage]} ${styles.kindChip}`)
          .children(words),
      ]
}

/**
 * A row's last cell: its age when the read knows a date, else a queued row's bare rank in its plan (`#4`, council round
 * 16), never an invented age; nothing at all when it has neither.
 */
const whenCell = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, row: BoardRow, className: string, marked = true) => {
  const date = rowDate(row)
  if (date !== null)
    return [
      h.span
        .attr('data-work-age', marked ? '' : undefined)
        .attr('data-tip', TextKit.timestamp({ at: date.at }))
        .class(className)
        .children(date.waiting ? `waiting ${ageOf(model, date.at)}` : ageOf(model, date.at)),
    ]
  const place = rankOf(model, row)
  if (place === null) return []
  // A rank counts in its own plan; the source column beside it says whose (council round 18: one cell, one fact).
  return [
    h.span
      .attr('data-work-place', String(place.position))
      .attr('data-tip', `#${String(place.position)} in ${sourceShort(row)} (${sourceTitle(row)})`)
      .class(className)
      .children(`#${String(place.position)}`),
  ]
}

/** A queued row's place in its plan, the rank an undated row shows where a dated one shows its age. */
const rankOf = (model: WorkModel, row: BoardRow) => (row.stage === 'queued' ? placeOf(model.board?.rows ?? [row], row) : null)

/**
 * A trailing `(B2)` or `(P1)` an author wrote after a title: a priority or batch tag, not words of the title. It leaves the
 * title and shows as a muted chip in the row's rail, on a card's footer and in the sheet's strip (council round 20).
 */
const trailingTag = /\s*\(([A-Z][0-9]{1,2})\)\s*$/u

const titleParts = (title: string) => {
  const match = trailingTag.exec(title)
  const tag = match === null || match.index === 0 ? null : (match[1] ?? null)
  return { title: match === null || tag === null ? title : title.slice(0, match.index), tag }
}

/** A row's title: an ask's own words, then what it is about, quieter and named, because the person did not write that part. */
const titleWords = (h: Html.H<typeof WorkMessage.Type>, row: Pick<BoardRow, 'title' | 'words' | 'about'>) =>
  row.about === undefined
    ? [titleParts(row.title).title]
    : [
        `${row.words ?? row.title} `,
        h.span
          .attr('data-work-about', '')
          .attr('data-tip', 'Added to say what it is about; not your words')
          .class(styles.about)
          .children(`about: ${row.about}`),
      ]

const tagChip = (h: Html.H<typeof WorkMessage.Type>, tag: string | null) =>
  tag === null ? [] : [h.span.attr('data-work-tag', tag).attr('data-tip', `Tag ${tag}`).class(`${panelClasses.chip} ${styles.tagChip}`).children(tag)]

/** The row's chips right after its title: its kind and state, then its queue place. Owner and age live in the rail. */
const rowChips = (h: Html.H<typeof WorkMessage.Type>, row: BoardRow, columns: MetaColumns) =>
  h.span
    .attr('data-work-row-chips', '')
    .class(`${styles.metaCell} ${styles.wideOnly}`)
    .children(...kindChip(h, row, 'data-work-kind', sourced(row, columns)), ...queueOf(h, row))

/** What a list group shares, so a row names only what differs per row (council rounds 15, 16, 19). */
interface MetaColumns {
  /** The source more than half of the group's rows share: only a row from another one names its source (council round 19). */
  readonly dominant: string | null
  /** Every row of the group counts its rank in one plan, so a bare `#4` is never a duplicate (council round 19). */
  readonly rank: boolean
}

const metaColumnsOf = (rows: ReadonlyArray<BoardRow>): MetaColumns => ({
  dominant: majoritySource(rows),
  rank: new Set(rows.map(rankGroupOf)).size === 1 && rows.some(row => row.stage === 'queued' && rowDate(row) === null),
})

/** The row names its source: it comes from another source than most of its group. */
const sourced = (row: BoardRow, columns: MetaColumns) => sourceTitle(row) !== columns.dominant

/** The age slot: the row's age when the read knows a date, else its bare rank in a group whose rows count in one plan. */
const ageSlot = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, row: BoardRow, columns: MetaColumns) =>
  rowDate(row) !== null || columns.rank ? whenCell(h, model, row, styles.when) : []

/**
 * The row's right rail (council round 20): one width on every row, four fixed slots (tag, source, owner, age). A slot
 * with nothing in it stays empty and keeps its width, so every row of the list ends on the same columns; no dash stands
 * in for an unknown. A phone or a narrow pane has the tag, owner and age slots, and an empty one leaves its width to the
 * title.
 */
const rowMeta = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, row: BoardRow, columns: MetaColumns) =>
  h.span
    .attr('data-work-row-meta', '')
    .class(styles.rowMeta)
    .children(
      h.span
        .attr('data-work-meta-tag', '')
        .class(styles.railTag)
        .children(...tagChip(h, titleParts(row.title).tag)),
      h.span
        .attr('data-work-meta-source', '')
        .class(styles.railSource)
        .children(
          sourced(row, columns) ? h.span.attr('data-work-source', '').attr('data-tip', sourceTitle(row)).class(styles.source).children(sourceShort(row)) : [],
        ),
      h.span
        .attr('data-work-meta-owner', '')
        .class(styles.railOwner)
        .children(...ownerCellOf(h, row)),
      h.span
        .attr('data-work-meta-age', '')
        .class(styles.railAge)
        .children(...ageSlot(h, model, row, columns)),
    )

/**
 * A card's chip row (council round 12: one card anatomy on every card): its state, then its threads, commits, queue
 * place and age as plain text with icons, no boxes (council round 16). The rank moved to the card's meta line.
 */
const cardChips = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, row: BoardRow) => {
  const count = (input: { readonly marker: string; readonly count: number; readonly one: string; readonly icon: string }) =>
    input.count === 0
      ? []
      : [
          h.span
            .attr(input.marker, String(input.count))
            .attr('data-tip', TextKit.plural({ count: input.count, one: input.one }))
            .class(styles.cardChip)
            .children(h.span.attr('aria-hidden', 'true').class(`${input.icon} ${styles.fieldGlyph}`), String(input.count)),
        ]
  const date = rowDate(row)
  return [
    ...(statusWord(row) === '' ? [] : kindChip(h, row)),
    ...count({ marker: 'data-work-threads', count: row.threads.length, one: 'thread', icon: iconMasks.chat }),
    ...count({ marker: 'data-work-commits', count: row.commits.length, one: 'commit', icon: iconMasks.commit }),
    row.queue === null
      ? stoppedOf(h, row, `${styles.cardChip} ${styles.stopped}`)
      : h.span
          .attr('data-work-queue', String(row.queue.position))
          .class(styles.cardChip)
          .children(`#${String(row.queue.position)} to land`),
    ...(date === null ? [] : whenCell(h, model, row, styles.cardChip)),
  ]
}

/** The card's owner at its top-right corner (council round 15): `You` when it waits on the person, else the thread's tile. */
const cardOwnerOf = (h: Html.H<typeof WorkMessage.Type>, row: BoardRow) => {
  const owner = ownerOf(row)
  return owner === null
    ? []
    : [
        h.span
          .attr('data-work-card-owner', owner.name)
          .attr('data-tip', owner.name)
          .class(styles.cardOwner)
          .children(
            owner.you
              ? h.span.class(`${panelClasses.chipAccent} ${styles.you}`).children('You')
              : [avatarOf(h, owner.name), h.span.class(srOnly).children(owner.name)],
          ),
      ]
}

/** What a stage's rows wait on, under its name (GitHub's board descriptions, the council's round 3 note). */
const columnWaits = {
  queued: 'no thread yet',
  'in-progress': 'waits on the build',
  built: 'waits on the land',
  landed: 'waits on your close',
  closed: 'settled',
} as const satisfies Record<BoardStage, string>

/** Plane's Load more, at a stage's end: `Show N more` (council round 9: a bare `+N` read as a count, not an action). */
const moreButton = (h: Html.H<typeof WorkMessage.Type>, stage: BoardStage, hidden: number) =>
  hidden <= 0
    ? []
    : [
        h.button
          .attr('type', 'button')
          .attr('data-work-more', stage)
          .ref(groupRestRef(stage))
          .class(styles.more)
          .on('click', WorkMessage.Expanded({ stage }))
          .children(`Show ${String(hidden)} more`),
      ]

/** The plans a stage's rows come from are not repeated in its band: it names the stage and its count alone. */

/** One row of a `…` menu: the message it runs, and the attribute that names it (`data-work-menu-action` by default). */
interface WorkMenuItem {
  readonly value: string
  readonly label: string
  readonly onPress: typeof WorkMessage.Type
  readonly disabled?: boolean
  readonly attr?: string
}

/**
 * A `…` menu (a row's, a group's, a lane's, the phone header's) on ui-kit's Menu, as the thread row's ⋯ and the context
 * card's places: a popover in the top layer, so a lane or the scrolled list never clips it, anchored to its button and
 * flipped or shifted to stay inside the window. It takes the focus, closes on Escape or a press outside, and gives the
 * focus back to its button.
 */
const workMenu = (
  h: Html.H<typeof WorkMessage.Type>,
  input: {
    readonly triggerId: string
    readonly popupId: string
    readonly label: string
    readonly mark: readonly [name: string, value: string]
    /** A muted first line above the rows (a lane's "waits on the land"), marked with `data-work-lane-hint`. */
    readonly hint?: { readonly stage: string; readonly text: string }
    readonly items: ReadonlyArray<WorkMenuItem>
  },
) =>
  Menu(h, {
    key: `menu:${input.triggerId}`,
    props: {
      open: true,
      id: input.popupId,
      triggerId: input.triggerId,
      items: input.items.map(item => ({ value: item.value, label: item.label, disabled: item.disabled ?? false })),
      side: 'bottom',
      align: 'end',
      sideOffset: 4,
      collisionPadding: 8,
      collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
    },
    onEmit: {
      Picked: ({ value }) => input.items.find(item => item.value === value)?.onPress,
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => undefined,
      // The button's own click toggles it: a press on the button is not one outside.
      RequestedClose: ({ reason }) => (reason === 'trigger-press' ? undefined : WorkMessage.ClosedMenus()),
    },
    view: menu =>
      menu.positioner(h.div.class(headerChip.positioner)).children(
        menu
          .popup(h.div.class(styles.popMenu))
          .attr(input.mark[0], input.mark[1])
          .attr('aria-label', input.label)
          .children(
            input.hint !== undefined && h.p.attr('data-work-lane-hint', input.hint.stage).class(styles.laneHint).children(input.hint.text),
            ...input.items.map(item =>
              menu
                .item({ element: h.div, value: item.value })
                .class(styles.laneMenuItem)
                .attr(item.attr ?? 'data-work-menu-action', item.value)
                .children(item.label),
            ),
          ),
      ),
  })

/** A DOM id from a row's key (`plan:tm000001`): letters, digits and dashes. */
const idPart = (text: string) => text.replace(/[^a-z0-9-]/giu, '-')

const rowView = WorkDef.fragment((h, model: WorkModel, row: BoardRow, columns: MetaColumns) => {
  const key = keyOf(row)
  const menuOpen = model.rowMenu === key
  const threadId = row.threads[0]?.id
  const queued = row.stage === 'queued'
  return (queued ? dragItem(h, model, { key, id: row.id, look: styles.rowItem }) : h.li.key(key).class(styles.rowItem)).children(
    h.button
      .attr('type', 'button')
      .attr('data-work-row', row.id)
      .attr('data-work-stage', row.stage)
      .attr('data-caret', String(model.caret === key))
      .attr('aria-current', String(model.item === key))
      .attr('aria-controls', model.item === key ? domId(model, 'work-detail') : undefined)
      .ref(rowRef(key))
      .class(styles.row)
      .on('click', WorkMessage.Selected({ key }))
      .on('focus', WorkMessage.FocusedRow({ key }))
      .on('keydown', rowKeyHandler(model, key), { preventDefault: true })
      .children(
        // Status leads (council round 13), then the id a person can cite, the title and its chips, then the rail
        // (council round 20). Inside its own group a queued row's glyph says what the header does: the cell stays, empty.
        h.span
          .attr('data-work-status', statusOf(row))
          .class(styles.status)
          .children(queued ? gripOf(h) : h.span.attr('aria-hidden', 'true').class(stageGlyphs[row.stage])),
        h.span.attr('data-work-row-id', row.id).attr('data-tip', `Id ${row.id}`).class(styles.rowId).children(row.id),
        h.span.class(styles.title).children(
          h.span.class(styles.titleLine).children(
            h.span.class(srOnly).children(`${stageWords[row.stage]}:`),
            h.span
              .attr('data-work-text', '')
              .attr('data-tip', row.title)
              .class(styles.titleText)
              .children(...titleWords(h, row)),
            rowChips(h, row, columns),
            ...(row.queue === null ? stoppedOf(h, row, styles.stopped) : []),
          ),
        ),
        rowMeta(h, model, row, columns),
      ),
    // The row's overflow, on hover or focus (Linear's row `…`): the row's own verbs without opening it.
    MenuTrigger(h, {
      element: h.button
        .attr('type', 'button')
        .attr('id', domId(model, `work-row-more-${idPart(key)}`))
        .attr('data-work-row-more', row.id)
        .attr('aria-label', `More for ${row.id}`)
        .attr('data-tip', 'More')
        .class(`${buttonClasses.iconSm} ${styles.rowMore}`),
      props: { open: menuOpen, popupId: 'work-row-menu' },
      onPress: WorkMessage.ToggledRowMenu({ key }),
    }).children(h.span.attr('aria-hidden', 'true').class(iconMasks.dots)),
    menuOpen
      ? workMenu(h, {
          triggerId: domId(model, `work-row-more-${idPart(key)}`),
          popupId: 'work-row-menu',
          label: `${row.id} menu`,
          mark: ['data-work-row-menu', row.id],
          items: [
            { value: 'copy-id', label: 'Copy id', onPress: WorkMessage.ClickedCopy({ text: row.id, what: 'id' }) },
            ...(threadId === undefined ? [] : [{ value: 'open-thread', label: 'Open in thread', onPress: WorkMessage.OpenedThread({ threadId }) }]),
          ],
        })
      : [],
  )
})

const listView = WorkDef.fragment((h, model: WorkModel, rows: ReadonlyArray<BoardRow>, shared: string | null) => {
  // The results' foot says `N items` only when the list hides some of them (a capped or folded group): a count the
  // drawn rows already show is noise (council round 16).
  const drawnCount = drawnOrder(rows, model).length
  return h.div
    .attr('data-work-list', '')
    .attr('data-work-shared-source', shared ?? undefined)
    .children(
      ...BoardStage.literals.flatMap(stage => {
        const inStage = stageRows(rows, stage)
        if (inStage.length === 0) return []
        const drawn = drawnIn({ rows: inStage, expanded: model.expanded.includes(stage), item: model.item })
        const columns = metaColumnsOf(inStage)
        const open = !model.collapsed.includes(stage)
        return [
          h.section
            .key(stage)
            .attr('data-work-group', stage)
            .class(styles.groupSection)
            .children(
              h.h2
                .attr('data-work-group-head', stage)
                .class(styles.groupHead)
                .children(
                  // Linear's group header: a visible fold chevron, the stage, and its count as a badge.
                  h.button
                    .attr('type', 'button')
                    .attr('data-work-collapse', stage)
                    .attr('aria-expanded', String(open))
                    .class(styles.groupToggle)
                    .on('click', WorkMessage.Collapsed({ stage }))
                    .attr('aria-label', `${open ? 'Fold' : 'Unfold'} ${stageWords[stage]}, ${TextKit.plural({ count: inStage.length, one: 'row' })}`)
                    .children(
                      h.span.attr('aria-hidden', 'true').attr('data-work-chevron', '').class(`${iconMasks.chevronDown} ${styles.groupChevron}`),
                      h.span.attr('aria-hidden', 'true').class(stageGlyphs[stage]),
                      stageWords[stage],
                      h.span.attr('data-work-group-count', String(inStage.length)).class(styles.groupCount).children(String(inStage.length)),
                    ),
                  // The header's hover `…` (Linear's group menu): fold, and the stage on its own. No add: no operation adds work.
                  MenuTrigger(h, {
                    element: h.button
                      .attr('type', 'button')
                      .attr('id', domId(model, `work-group-more-${stage}`))
                      .attr('data-work-group-more', stage)
                      .attr('aria-label', `${stageWords[stage]} group menu`)
                      .attr('data-tip', 'More')
                      .class(`${buttonClasses.iconSm} ${styles.groupMore}`),
                    props: { open: model.laneMenu === stage, popupId: 'work-group-menu' },
                    onPress: WorkMessage.ToggledLaneMenu({ stage }),
                  }).children(h.span.attr('aria-hidden', 'true').class(iconMasks.dots)),
                  model.laneMenu === stage
                    ? workMenu(h, {
                        triggerId: domId(model, `work-group-more-${stage}`),
                        popupId: 'work-group-menu',
                        label: `${stageWords[stage]} group`,
                        mark: ['data-work-group-menu', stage],
                        items: [
                          { value: 'fold', label: open ? 'Fold' : 'Unfold', onPress: WorkMessage.Collapsed({ stage }) },
                          { value: 'only', label: `List ${stageWords[stage]} only`, onPress: WorkMessage.Picked({ patch: { stage } }) },
                        ],
                      })
                    : [],
                ),
              open
                ? h.ul.class(styles.group).children(
                    ...drawn.map(row => rowView(h, model, row, columns)),
                    // The group ends on its Show N more as its last row (council round 16), in the rows' own flow.
                    ...(inStage.length > drawn.length ? [h.li.key('more').children(...moreButton(h, stage, inStage.length - drawn.length))] : []),
                  )
                : // A folded group says what it holds and how to get it back, never a bare header over nothing.
                  h.button
                    .attr('type', 'button')
                    .attr('data-work-folded', stage)
                    .ref(groupRestRef(stage))
                    .class(`${styles.more} ${styles.folded}`)
                    .on('click', WorkMessage.Collapsed({ stage }))
                    .children(`${TextKit.plural({ count: inStage.length, one: 'row' })} folded · Show`),
            ),
        ]
      }),
      (filtersSet(model) > 0 || model.q !== '') && drawnCount < rows.length
        ? h.p
            .attr('data-work-results', String(rows.length))
            .class(styles.resultsFoot)
            .children(TextKit.plural({ count: rows.length, one: 'item' }))
        : [],
    )
})

const maskOf = (icon: string) => (isMask(icon) ? iconMasks[icon] : iconMasks.file)

const joinedRowView = WorkDef.fragment((h, model: WorkModel, row: WorkRow) => {
  const key = Joined.keyOf(row)
  const mine = Joined.isOwnRow(row)
  const source = Joined.sourceOf(model, row.source)
  const menuOpen = model.rowMenu === key
  const threadId = mine ? model.board?.rows.find(each => keyOf(each) === key)?.threads[0]?.id : undefined
  const needs = (className: string) =>
    row.attention === null ? [] : h.span.attr('data-tip', row.attention).class(`${panelClasses.chipWarning} ${className}`).children('Needs you')
  const movable = Joined.movable(model, row)
  return (movable ? dragItem(h, model, { key, id: key, look: classes(styles.rowItem, styles.joinedDrag) }) : h.li.key(key).class(styles.rowItem)).children(
    h.button
      .attr('type', 'button')
      .attr('data-work-joined-row', key)
      .attr('data-work-source', row.source)
      .attr('data-caret', String(model.caret === key))
      .attr('aria-current', String(model.item === key))
      .attr('aria-controls', model.item === key ? domId(model, 'work-detail') : undefined)
      .ref(rowRef(key))
      .class(styles.joinedRow)
      .on('click', mine ? WorkMessage.Selected({ key }) : WorkMessage.OpenedRow({ key }))
      .on('focus', WorkMessage.FocusedRow({ key }))
      .on('keydown', rowKeyHandler(model, key), { preventDefault: true })
      .children(
        h.span
          .attr('aria-hidden', 'true')
          .class(styles.joinedGlyph)
          .children(h.span.attr('data-work-dot', '').class(stateGlyphs[row.state]), movable ? gripOf(h) : []),
        h.span
          .class(styles.joinedTitle)
          .children(
            h.span.class(srOnly).children(`${workStateWords[row.state]}:`),
            h.span.attr('data-work-text', '').attr('data-tip', row.title).class(styles.titleText).children(row.title),
            needs(styles.joinedNeedsWide),
          ),
        h.span.class(styles.joinedFrom).children(
          h.span.attr('aria-hidden', 'true').class(`${maskOf(source?.icon ?? '')} ${styles.joinedIcon}`),
          h.span
            .attr('data-work-from', '')
            .class(styles.joinedWords)
            .children(`${source?.title ?? row.source} · `, h.span.class(styles.joinedWord).children(row.word)),
          needs(styles.joinedNeedsNarrow),
        ),
        row.owner === null
          ? []
          : h.span
              .attr('data-work-owner', row.owner)
              .attr('data-tip', row.owner)
              .class(styles.joinedOwner)
              .children(avatarOf(h, row.owner), h.span.class(srOnly).children(row.owner)),
        h.span
          .attr('data-work-age', '')
          .class(styles.joinedAge)
          .children(ageOf(model, row.at, row.dateIs)),
        ...row.lines.map(line =>
          h.span
            .attr('data-work-line', line.by)
            .class(styles.joinedLine)
            .children(
              h.span.attr('aria-hidden', 'true').class(`${maskOf(Joined.sourceOf(model, line.by)?.icon ?? '')} ${styles.joinedLineIcon}`),
              h.span.class(styles.joinedWords).children(line.text),
            ),
        ),
      ),
    MenuTrigger(h, {
      element: h.button
        .attr('type', 'button')
        .attr('id', domId(model, `work-row-more-${idPart(key)}`))
        .attr('data-work-row-more', key)
        .attr('aria-label', `More for ${row.title}`)
        .attr('data-tip', 'More')
        .class(`${buttonClasses.iconSm} ${styles.rowMore}`),
      props: { open: menuOpen, popupId: 'work-row-menu' },
      onPress: WorkMessage.ToggledRowMenu({ key }),
    }).children(h.span.attr('aria-hidden', 'true').class(iconMasks.dots)),
    menuOpen
      ? workMenu(h, {
          triggerId: domId(model, `work-row-more-${idPart(key)}`),
          popupId: 'work-row-menu',
          label: `${row.title} menu`,
          mark: ['data-work-row-menu', key],
          items: [
            { value: 'copy-id', label: 'Copy id', onPress: WorkMessage.ClickedCopy({ text: row.ref, what: 'id' }) },
            ...(threadId === undefined ? [] : [{ value: 'open-thread', label: 'Open in thread', onPress: WorkMessage.OpenedThread({ threadId }) }]),
            ...(mine || row.open === null
              ? []
              : [{ value: 'open', label: `Open in ${source?.title ?? 'its panel'}`, onPress: WorkMessage.OpenedRow({ key }) }]),
          ],
        })
      : [],
  )
})

type WorkNote = { readonly key: string; readonly text: string; readonly action: { readonly _tag: 'Retry' | 'EveryProject' } | null }

/**
 * What the second read still waits for (a note per project, until its answer; not a loading state), and the stages that
 * are still behind after it: the last known ones, with Try again. Both the joined list and the changelog show them.
 */
const commitNotes = (model: WorkModel): ReadonlyArray<WorkNote> => [
  ...model.committing.map(name => ({ key: `reading-commits:${name}`, text: `Reading new commits of ${name}…`, action: null })),
  ...model.lastKnown.map(name => ({
    key: `last-known-${name}`,
    text: `Could not refresh “${name}”. Showing its last known stages.`,
    action: { _tag: 'Retry' as const },
  })),
]

const notesList = (h: Html.H<typeof WorkMessage.Type>, notes: ReadonlyArray<WorkNote>) =>
  notes.length === 0
    ? []
    : h.ul
        .key('notes')
        .attr('data-work-notes', '')
        .attr('role', 'status')
        .class(styles.joinedNotes)
        .children(
          ...notes.map(note =>
            h.li
              .key(note.key)
              .attr('data-work-note', note.key)
              .class(styles.joinedNote)
              .children(
                note.text,
                note.action === null
                  ? []
                  : h.button
                      .attr('type', 'button')
                      .attr('data-work-note-action', note.action._tag)
                      .class(`${buttonClasses.ghostSm} ${phoneTargets}`)
                      .on('click', note.action._tag === 'Retry' ? WorkMessage.ClickedRefresh() : WorkMessage.Picked({ patch: { project: '', thread: '' } }))
                      .children(note.action._tag === 'Retry' ? 'Retry' : 'Show every project'),
              ),
          ),
        )

/** The joined list, then what it still waits for, could not read or leaves out. */
const joinedView = WorkDef.fragment((h, model: WorkModel) => {
  const read = Joined.read(model, kept(model))
  const notes = Joined.notes(model, read, model.now)
  const waits = notes.some(note => note.key === 'reading')
  const empty = () => {
    if (waits) return PanelParts.loading(h, { label: 'Reading work', marker: 'data-work-loading' })
    if (read.total === 0)
      return PanelParts.empty(h, {
        marker: 'data-work-empty',
        icon: panelIcons.list,
        title: 'No work yet',
        text: 'Work items show here: checklist lines with an id in plans/, and items other plugins keep.',
      })
    return PanelParts.empty(h, {
      marker: 'data-work-filtered',
      icon: panelIcons.search,
      title: Joined.nothing(model, threadTitle(model.board, model.thread)),
      action: { label: 'Show all work', onPress: WorkMessage.Picked({ patch: clearedFilters }) },
    })
  }
  return h.div.attr('data-work-joined', '').children(
    ...(read.rows.length === 0 ? [empty()] : []),
    ...Joined.groups(model, read.rows).map(group =>
      h.section
        .key(group.state)
        .attr('data-work-state', group.state)
        .class(styles.groupSection)
        .children(
          h.h2.class(styles.groupHead).children(
            h.button
              .attr('type', 'button')
              .attr('data-work-fold', group.state)
              .attr('aria-expanded', String(group.open))
              .attr(
                'aria-label',
                `${group.open ? 'Fold' : 'Unfold'} ${workStateWords[group.state]}, ${TextKit.plural({ count: group.rows.length, one: 'row' })}`,
              )
              .ref(stateRef(group.state))
              .class(styles.groupToggle)
              .on('click', WorkMessage.FoldedState({ state: group.state, open: !group.open }))
              .children(
                h.span.attr('aria-hidden', 'true').attr('data-work-chevron', '').class(`${iconMasks.chevronDown} ${styles.groupChevron}`),
                h.span.attr('aria-hidden', 'true').class(stateGlyphs[group.state]),
                workStateWords[group.state],
                h.span.attr('data-work-group-count', String(group.rows.length)).class(styles.groupCount).children(String(group.rows.length)),
              ),
          ),
          group.open
            ? h.ul.class(styles.group).children(
                ...group.drawn.map(row => joinedRowView(h, model, row)),
                group.rows.length > group.drawn.length
                  ? h.li.key('more').children(
                      h.button
                        .attr('type', 'button')
                        .attr('data-work-more', group.state)
                        .class(styles.more)
                        .on('click', WorkMessage.ShowedState({ state: group.state }))
                        .children(`Show ${String(group.rows.length - group.drawn.length)} more`),
                    )
                  : [],
              )
            : [],
        ),
    ),
    notesList(h, notes),
  )
})

/** A lane's menu: what the lane waits on (the hint its subtitle used to say), its rest, and the stage on its own. */
const laneMenuView = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, stage: BoardStage) =>
  model.laneMenu !== stage
    ? []
    : workMenu(h, {
        triggerId: domId(model, `work-lane-more-${stage}`),
        popupId: 'work-lane-menu',
        label: `${stageWords[stage]} lane`,
        mark: ['data-work-lane-menu', stage],
        hint: { stage, text: columnWaits[stage] },
        items: [
          {
            value: 'only',
            label: `List ${stageWords[stage]} only`,
            onPress: WorkMessage.Picked({ patch: { stage, state: 'all', view: 'list' } }),
            attr: 'data-work-lane-action',
          },
        ],
      })

const laneRef = (stage: BoardStage) => Html.ref(`WorkLane-${stage}`, 'section')
const laneCardsRef = (stage: BoardStage) => Html.ref(`WorkLaneCards-${stage}`, 'div')

/**
 * Where a lane sits among the lanes, as dots beside its name: a phone sees one lane at a time and knows which, and a tap
 * on a dot scrolls the board to that lane (iOS's page control).
 */
const laneDots = (h: Html.H<typeof WorkMessage.Type>, stage: BoardStage) =>
  h.span
    .attr('role', 'group')
    .attr('aria-label', 'Lanes')
    .attr('data-work-lane-dots', String(BoardStage.literals.indexOf(stage) + 1))
    .class(styles.laneDots)
    .children(
      ...BoardStage.literals.map(each =>
        h.button
          .key(each)
          .attr('type', 'button')
          .attr('data-work-lane-dot', each)
          .attr('aria-label', `Show ${stageWords[each]}`)
          .attr('aria-current', each === stage ? 'true' : undefined)
          .class(styles.laneDot)
          .on('click', WorkMessage.ShowedLane({ stage: each })),
      ),
    )

const boardView = WorkDef.fragment((h, model: WorkModel, rows: ReadonlyArray<BoardRow>) => {
  return h.div
    .attr('data-work-board', '')
    .class(styles.board)
    .children(
      ...BoardStage.literals.map(stage => {
        const inStage = stageRows(rows, stage)
        const measured = model.lanes.find(each => each.stage === stage)
        const below =
          measured === undefined
            ? 0
            : (laneHidden({ heights: measuredHeights(inStage, model.cards), total: inStage.length, top: measured.top, height: measured.height }) ?? 0)
        const empty = inStage.length === 0
        const lane = empty
          ? [
              // An empty lane folds to a strip that still reads as a lane: its glyph, its count, its name turned on its side.
              h.h2
                .attr('data-tip', `${stageWords[stage]}: nothing here`)
                .class(styles.columnEmptyHead)
                .children(
                  h.span.attr('aria-hidden', 'true').class(stageGlyphs[stage]),
                  h.span.attr('data-work-group-count', '0').class(styles.groupCount).children('0'),
                  h.span.class(styles.columnEmptyName).children(stageWords[stage]),
                ),
            ]
          : [
              h.div.class(styles.columnHead).children(
                h.div.class(styles.columnTitles).children(
                  h.h2
                    .class(styles.columnTitle)
                    .children(
                      h.span.attr('aria-hidden', 'true').class(stageGlyphs[stage]),
                      h.span.class(styles.columnName).children(stageWords[stage]),
                      h.span.attr('data-work-group-count', String(inStage.length)).class(styles.groupCount).children(String(inStage.length)),
                    ),
                  // The stage's hint on one muted line (council round 14); it ellipsizes when the lane is narrow, and the
                  // lane menu's tip and its first line still say it whole.
                  h.p.attr('data-work-lane-sub', stage).class(styles.columnHint).children(columnWaits[stage]),
                  laneDots(h, stage),
                ),
                MenuTrigger(h, {
                  element: h.button
                    .attr('type', 'button')
                    .attr('id', domId(model, `work-lane-more-${stage}`))
                    .attr('data-work-lane-menu-button', stage)
                    .attr('aria-label', `${stageWords[stage]} lane menu`)
                    .attr('data-tip', columnWaits[stage])
                    .class(`${buttonClasses.iconSm} ${styles.laneMenuButton}`),
                  props: { open: model.laneMenu === stage, popupId: 'work-lane-menu' },
                  onPress: WorkMessage.ToggledLaneMenu({ stage }),
                }).children(h.span.attr('aria-hidden', 'true').class(iconMasks.dots)),
                laneMenuView(h, model, stage),
              ),
              h.div
                .attr('data-work-cards', '')
                .attr('data-work-more-below', String(below > 0))
                .ref(laneCardsRef(stage))
                .class(styles.columnCards)
                .on('scroll', ({ top }) => WorkMessage.LaneScrolled({ stage, top }))
                .children(
                  ...inStage.map(row => {
                    const key = keyOf(row)
                    const chips = [...tagChip(h, titleParts(row.title).tag), ...cardChips(h, model, row).flat()]
                    return h.button
                      .key(key)
                      .attr('type', 'button')
                      .attr('data-work-card', row.id)
                      .attr('data-caret', String(model.caret === key))
                      .attr('aria-current', String(model.item === key))
                      .ref(rowRef(key))
                      .class(styles.card)
                      .on('click', WorkMessage.Selected({ key }))
                      .on('focus', WorkMessage.FocusedRow({ key }))
                      .on('keydown', rowKeyHandler(model, key), { preventDefault: true })
                      .children(
                        // One anatomy on every card (council round 20): one small muted line of its id and short source with
                        // the owner pinned to the top-right corner, the title as the heaviest line, then the footer.
                        h.span
                          .attr('data-work-card-top', '')
                          .class(styles.cardTop)
                          .children(
                            h.span.attr('data-work-card-id', row.id).class(styles.cardId).children(row.id),
                            h.span.attr('aria-hidden', 'true').children('·'),
                            h.span.attr('data-work-card-source', '').attr('data-tip', sourceTitle(row)).class(styles.cardSource).children(sourceShort(row)),
                            ...cardOwnerOf(h, row),
                          ),
                        h.span
                          .attr('data-work-text', '')
                          .attr('data-tip', row.title)
                          .class(styles.cardTitle)
                          .children(...titleWords(h, row)),
                        chips.length === 0
                          ? []
                          : h.span
                              .attr('data-work-card-meta', '')
                              .class(styles.cardMeta)
                              .children(...chips),
                      )
                  }),
                ),
              // The lane's rest, under its cards and outside their fade, only while some are below its end (council round 19).
              below === 0
                ? []
                : h.p
                    .attr('data-work-lane-rest', String(below))
                    .class(styles.laneRest)
                    .children(`${String(below)} more below`),
            ]
        return h.section
          .key(stage)
          .ref(laneRef(stage))
          .attr('data-work-column', stage)
          .attr('data-work-column-empty', String(empty))
          .attr('aria-label', `${stageWords[stage]}, ${TextKit.plural({ count: inStage.length, one: 'card' })}`)
          .class(empty ? styles.columnEmpty : styles.column)
          .children(...lane)
      }),
    )
})

const dayRef = (day: number) => Html.ref(`WorkDay-${String(day)}`, 'section')

/** The exact landing time, in the person's own zone: the line's details, where the day heading only names the day. */
const landedAt = (at: number) => new Date(at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'long' })

/** A copyable id in a line's details: the first 12 characters, the whole id copied. */
const idCopy = (h: Html.H<typeof WorkMessage.Type>, input: { readonly id: string; readonly what: string }) =>
  h.button
    .attr('type', 'button')
    .class(styles.idCopy)
    .attr('data-tip', `Copy ${input.what} ${input.id}`)
    .attr('data-work-copy', input.id)
    .on('click', WorkMessage.ClickedCopy({ text: input.id, what: input.what }))
    .children(input.id.slice(0, 12), h.span.class(classes(iconMasks.copy, styles.idCopyIcon)).attr('aria-hidden', 'true'))

/**
 * A landed sentence's details, opened under it (GitHub's commit list, Linear's peek, kept in place as the seats asked so
 * the list never loses its scroll): per revision that carries it, its title, commit and change ids, the exact time, the
 * work items it advanced and their threads. What the revision does not record is said, never left blank.
 */
const lineDetails = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, sources: ReadonlyArray<BoardView['changelog'][number]>) =>
  h.div
    .class(styles.lineDetails)
    .attr('data-work-line-details', '')
    .children(
      ...sources.map(entry => {
        const rows = (entry.items ?? []).flatMap(id => model.board?.rows.filter(row => row.id === id && row.project === entry.project) ?? [])
        const threads = [...new Map(rows.flatMap(row => row.threads).map(thread => [thread.id, thread])).values()]
        return h.dl
          .key(entry.commit)
          .class(styles.lineFacts)
          .children(
            h.dt.children('Revision'),
            h.dd.class(styles.wrap).children(entry.title),
            h.dt.children('Ids'),
            h.dd
              .class(styles.ids)
              .children(idCopy(h, { id: entry.commit, what: 'commit id' }), entry.change !== undefined && idCopy(h, { id: entry.change, what: 'change id' })),
            h.dt.children('Landed'),
            h.dd.children(h.time.attr('datetime', new Date(entry.at).toISOString()).children(landedAt(entry.at))),
            h.dt.children('Work'),
            h.dd.children(
              ...(rows.length === 0
                ? [h.span.class(styles.none).children('No work item linked')]
                : rows.map(row =>
                    h.button
                      .key(row.key)
                      .attr('type', 'button')
                      .class(styles.linkButton)
                      .attr('data-work-open-item', row.key)
                      .on('click', WorkMessage.OpenedItem({ key: row.key }))
                      .children(`${row.id} · ${row.title}`),
                  )),
            ),
            h.dt.children('Threads'),
            h.dd.children(
              ...(threads.length === 0
                ? [h.span.class(styles.none).children(rows.length === 0 ? 'None recorded' : 'None on its work items')]
                : threads.map(thread =>
                    Link.on(h.button.key(thread.id).attr('type', 'button').class(styles.linkButton).attr('data-work-open-thread', thread.id), {
                      as: 'button',
                      activate: intent => WorkMessage.OpenedThread({ threadId: thread.id, intent }),
                    }).children(thread.title === '' ? thread.id.slice(0, 8) : thread.title),
                  )),
            ),
          )
      }),
    )

/** One landed sentence: its words, a quiet details toggle, and its details once opened. */
const lineView = (
  h: Html.H<typeof WorkMessage.Type>,
  model: WorkModel,
  line: { readonly key: string; readonly text: string; readonly sources: ReadonlyArray<BoardView['changelog'][number]> },
) => {
  const open = model.openLine === line.key
  const detailsId = domId(model, `work-line-${line.key.replaceAll(/[^A-Za-z0-9_-]/gu, '-').slice(0, 64)}`)
  return [
    h.span.attr('data-work-line', '').children(line.text),
    ' ',
    h.button
      .attr('type', 'button')
      .class(styles.lineToggle)
      .attr('data-work-line-toggle', '')
      .attr('aria-expanded', open ? 'true' : 'false')
      .attr('aria-controls', detailsId)
      .attr('aria-label', `${open ? 'Hide details' : 'Details'}: ${line.text}`)
      .on('click', WorkMessage.ToggledLine({ key: line.key }))
      .children(h.span.class(classes(iconMasks.chevronDown, styles.lineChevron)).attr('aria-hidden', 'true')),
    open ? h.div.attr('id', detailsId).children(lineDetails(h, model, line.sources)) : h.div.attr('id', detailsId).attr('hidden', ''),
  ]
}

/**
 * The day in view: the day at the top of the changelog's scroll, read once per frame, or the day the rail or Jump to
 * day last went to before the first read. The rail keeps the marked mark in its own scroll (over 90 days the marked
 * day can sit outside it), and the phone's Jump to day select reads the same day. Mounted even while the rail is
 * hidden on a phone, so the select stays current there too.
 */
export const WatchDays = Mount.makeStream('WatchDays', { args: {} }, (rail: HTMLElement) =>
  watchInView(rail, {
    scroller: () => rail.parentElement?.querySelector<HTMLElement>(':scope > [data-work-changelog-scroller]') ?? null,
    marks: '[data-work-day-mark]',
    targetOf: m => rail.parentElement?.querySelector<HTMLElement>(`[data-work-day="${m.dataset['workDayMark'] ?? ''}"]`) ?? null,
    idOf: m => m.dataset['workDayMark'] ?? '',
    // The phone's 52 px sticky Jump to day select covers the top of the scroller; a desktop's line is a third down.
    line: s => s.getBoundingClientRect().top + Math.min(80, s.clientHeight / 3),
  }),
)

/**
 * The day rail (the thread's minimap, Google Photos' scrubber, a contribution strip): one mark per day, newest on top,
 * its length the number of sentences that day, so busy days stand out; a press jumps to the day, the day in view
 * stays marked as the changelog scrolls, the marked mark stays in the rail's own scroll, and a hover names the day
 * and its count. On a phone a Jump to day select stands in for it.
 */
const dayRail = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, days: ReadonlyArray<ReturnType<typeof changelogDays>[number]>) => {
  const counts = days.map(dayCount)
  const most = Math.max(1, ...counts)
  const current = model.dayInView === 0 ? model.jumpedDay : model.dayInView
  return h.nav
    .class(styles.dayRail)
    .attr('aria-label', 'Days')
    .attr('data-work-day-rail', '')
    .onMount(WatchDays({}).pipe(Mount.map(day => WorkMessage.ScrolledToDay({ day: Number(day) }))))
    .children(
      h.ol.class(styles.dayRailList).children(
        ...days.map((each, index) => {
          const count = counts[index] ?? 0
          const label = `${dayTitle(each.day)} · ${String(count)} ${count === 1 ? 'change' : 'changes'}`
          const month = new Date(each.day).getMonth()
          const firstOfMonth = index === 0 || new Date(days[index - 1]?.day ?? 0).getMonth() !== month
          return h.li.key(String(each.day)).children(
            firstOfMonth &&
              h.span
                .class(styles.dayRailMonth)
                .attr('aria-hidden', 'true')
                .children(new Date(each.day).toLocaleDateString('en', { month: 'short' })),
            h.button
              .attr('type', 'button')
              .class(styles.dayMark)
              .attr('data-work-day-mark', String(each.day))
              .attr('aria-label', label)
              .attr('data-tip', label)
              .attr('aria-current', current === each.day ? 'true' : undefined)
              .on('click', WorkMessage.JumpedToDay({ day: each.day }))
              .children(
                h.span
                  .class(styles.dayMarkDate)
                  .attr('aria-hidden', 'true')
                  .children(String(new Date(each.day).getDate())),
                h.span.class(styles.dayMarkBar).attr('style', `width: ${String(Math.max(4, Math.round((count / most) * 32)))}px`),
              ),
          )
        }),
      ),
    )
}

const changelogView = WorkDef.fragment((h, model: WorkModel) => {
  const weeks = changelogDays(model.board?.changelog ?? [], model.project)
  if (weeks.length === 0)
    return PanelParts.empty(h, {
      marker: 'data-work-changelog-empty',
      icon: panelIcons.list,
      title: 'Nothing landed for people in this window',
      text: 'A landed revision names what changed in a Changelog: line.',
    })
  const linesOnly = model.revs !== 'yes'
  const current = model.dayInView === 0 ? model.jumpedDay : model.dayInView
  return h.div
    .attr('data-work-changelog', '')
    .attr('data-work-changelog-revs', String(!linesOnly))
    .class(styles.changelog)
    .children(
      !(weeks.length < 2) &&
        h.div
          .class(styles.dayJump)
          .attr('data-work-day-jump', '')
          .children(
            SelectField(h, {
              key: 'day-jump',
              props: {
                id: domId(model, 'work-day-jump'),
                label: 'Jump to day',
                value: current === 0 ? '' : String(current),
                placeholder: 'Jump to day',
                options: weeks.map(each => ({ value: String(each.day), label: `${dayTitle(each.day)} · ${String(dayCount(each))}` })),
              },
              onEmit: ({ value }) => WorkMessage.JumpedToDay({ day: Number(value) }),
            }),
          ),
      ...weeks.map(week =>
        h.section
          .key(String(week.day))
          .ref(dayRef(week.day))
          .attr('data-work-day', String(week.day))
          .class(styles.week)
          .children(
            h.h2
              .class(classes(panelClasses.sectionTitle, styles.dayHead))
              .children(dayTitle(week.day), h.span.class(styles.dayCount).children(` · ${String(dayCount(week))}`)),
            ...week.projects.map(group =>
              h.div.key(group.root).children(
                (!linesOnly || week.projects.length > 1) && h.h3.class(styles.projectHead).children(projectName(model.board?.projects ?? [], group.root)),
                linesOnly
                  ? h.ol
                      .attr('data-work-entry-lines', group.root)
                      .class(styles.areaList)
                      .children(
                        ...changelogAreas(group.entries).map(({ area, lines }) =>
                          h.li
                            .key(area)
                            .attr('data-work-area', area)
                            .children(
                              h.strong.children(lines.length === 1 ? `${area}:` : area),
                              lines.length === 1
                                ? h.span.children(
                                    ' ',
                                    ...lineView(h, model, {
                                      key: `${String(week.day)}|${group.root}|${area}|${lines[0]?.text ?? ''}`,
                                      text: lines[0]?.text ?? '',
                                      sources: lines[0]?.sources ?? [],
                                    }),
                                  )
                                : h.ol
                                    .class(styles.areaLines)
                                    .children(
                                      ...lines.map(line =>
                                        h.li
                                          .key(line.text)
                                          .children(...lineView(h, model, { key: `${String(week.day)}|${group.root}|${area}|${line.text}`, ...line })),
                                      ),
                                    ),
                            ),
                        ),
                      )
                  : h.ul.class(panelClasses.list).children(
                      ...group.entries.map(entry =>
                        h.li
                          .key(entry.commit)
                          .attr('data-work-entry', entry.commit)
                          .class(styles.entry)
                          .children(
                            h.ul.class(styles.entryLines).children(...entry.lines.map(line => h.li.children(line))),
                            h.div.class(styles.entryMeta).children(
                              h.span.class(truncate).children(entry.title),
                              h.button
                                .attr('type', 'button')
                                .attr('data-tip', `Copy ${entry.commit}`)
                                .attr('data-work-copy', entry.commit)
                                .class(styles.linkButton)
                                .on('click', WorkMessage.ClickedCopy({ text: entry.commit, what: 'commit id' }))
                                .children(entry.commit.slice(0, 8)),
                            ),
                          ),
                      ),
                    ),
              ),
            ),
          ),
      ),
    )
})

/** A foldable sheet section's head: chevron, name and count, one button (council round 16: Related 3, Activity 2). */
const sectionHead = (
  h: Html.H<typeof WorkMessage.Type>,
  model: WorkModel,
  input: { readonly section: typeof SheetSection.Type; readonly label: string; readonly count: number },
) => {
  const open = !model.foldedSections.includes(input.section)
  return h.h3.class(styles.peekSectionTitle).children(
    h.button
      .attr('type', 'button')
      .attr('data-work-section-toggle', input.section)
      .attr('aria-expanded', String(open))
      .class(styles.sectionToggle)
      .on('click', WorkMessage.ToggledSection({ section: input.section }))
      .children(
        h.span.attr('aria-hidden', 'true').attr('data-work-chevron', '').class(`${iconMasks.chevronDown} ${styles.groupChevron}`),
        input.label,
        h.span.attr('data-work-section-count', String(input.count)).class(styles.sectionCount).children(String(input.count)),
      ),
  )
}

/** How much of a long description a folded sheet shows before its `Show all`. */
const excerptChars = 320
const excerptLines = 4

/** The item's description: the indented prose under its line, then its line's own prose; empty when it has neither. */
const descriptionOf = (row: BoardRow) => {
  const note = sheetNote(row)
  return [row.body?.trim() ?? '', note === '' || ledgerNote(note) ? '' : note].filter(part => part !== '').join('\n')
}

/** The first lines of a description, clipped to `excerptChars`; `whole` when nothing was left out. */
const excerptOf = (text: string) => {
  const lines = text.split('\n')
  const kept: Array<string> = []
  let budget = excerptChars
  for (const line of lines.slice(0, excerptLines)) {
    if (budget <= 0) break
    kept.push(line.length > budget ? TextKit.clip({ text: line, max: budget }) : line)
    budget -= line.length
  }
  return { lines: kept, whole: kept.length === lines.length && kept.at(-1) === lines.at(-1) }
}

const descriptionView = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, row: BoardRow) => {
  const text = descriptionOf(row)
  if (text === '') return [h.p.attr('data-work-detail-body', 'none').class(styles.noDescription).children('No description')]
  const excerpt = excerptOf(text)
  const open = !model.foldedSections.includes('description')
  const lines = open || excerpt.whole ? text.split('\n') : excerpt.lines
  return [
    ...lines.map((line, index) => h.p.key(String(index)).attr('data-work-detail-body', '').class(styles.note).children(line)),
    excerpt.whole
      ? []
      : h.button
          .attr('type', 'button')
          .attr('data-work-section-toggle', 'description')
          .attr('aria-expanded', String(open))
          .class(`${styles.linkButton} ${styles.showAll}`)
          .on('click', WorkMessage.ToggledSection({ section: 'description' }))
          .children(open ? 'Show less' : 'Show all'),
  ]
}

const agoOf = (model: Pick<WorkModel, 'now'>, at: number) => TextKit.age({ now: model.now, at, style: 'detail' })

/** A quiet line under the strip: when the item last changed, from its newest commit, else since when it waits. */
const changedLine = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, row: BoardRow) => {
  const date = rowDate(row)
  if (date === null) return []
  return [
    h.p
      .attr('data-work-changed', '')
      .attr('data-tip', TextKit.timestamp({ at: date.at }))
      .class(styles.changed)
      .children(date.waiting ? `waiting ${ageOf(model, date.at)}` : `last changed ${agoOf(model, date.at)}`),
  ]
}

/** Who made a change, as a row names them: the person at this machine is You, an agent its name, a commit its author. */
const actorName = (entry: HistoryEntry) => {
  if (entry.actor.kind === 'human' && entry.actor.id === 'local') return 'You'
  return entry.actor.kind === 'agent' ? entry.actor.name.replace(/^agent:/u, '') : entry.actor.name
}

const fileName = (path: string | null) => (path === null ? null : (path.split('/').at(-1) ?? path))

/** A change in words (Linear: `changed status from In progress to Done`): the verb, then old → new when it has them. */
interface ChangeWords {
  readonly verb: string
  readonly before: string | null
  readonly after: string | null
  readonly mask: string
  /** Long values fold under the row instead of running inline. */
  readonly long: boolean
}

const changeWords = (entry: HistoryEntry, threadTitle: (id: string) => string): ChangeWords => {
  const field = entry.field
  if (field === 'created') return { verb: 'added it', before: null, after: null, mask: iconMasks.plus, long: false }
  if (field === 'removed') return { verb: 'dropped it', before: null, after: null, mask: iconMasks.trash, long: false }
  if (field === 'file') return { verb: 'moved it', before: fileName(entry.before), after: fileName(entry.after), mask: iconMasks.file, long: false }
  if (field === 'done')
    return { verb: entry.after === 'yes' ? 'checked it' : 'unchecked it', before: null, after: null, mask: iconMasks.circleCheck, long: false }
  if (field === 'thread')
    return entry.after === null
      ? { verb: 'unlinked', before: null, after: threadTitle(entry.before ?? ''), mask: iconMasks.chat, long: false }
      : { verb: 'linked', before: null, after: threadTitle(entry.after), mask: iconMasks.chat, long: false }
  if (field === 'text') return { verb: 'reworded it', before: entry.before, after: entry.after, mask: iconMasks.pencil, long: true }
  const fieldMask = field === 'status' || field === 'state' ? iconMasks.activity : iconMasks.pencil
  if (entry.before === null) return { verb: `set ${field}`, before: null, after: entry.after, mask: fieldMask, long: (entry.after?.length ?? 0) > 48 }
  if (entry.after === null) return { verb: `cleared ${field}`, before: null, after: null, mask: fieldMask, long: false }
  return { verb: `changed ${field}`, before: entry.before, after: entry.after, mask: fieldMask, long: entry.before.length + entry.after.length > 64 }
}

/**
 * The sheet's Activity: one timeline newest first (Linear's activity rows, GitHub's event glyphs on one connector) of
 * what changed on the item, the threads linked to it and the commits that name it. A link row opens its thread; a
 * change read from a commit carries that commit's short id, so it reads apart from one an operation recorded.
 */
const activityView = WorkDef.fragment((h, model: WorkModel, row: BoardRow) => {
  const changes = model.historyKey === keyOf(row) ? model.history : []
  const changeCommits = new Set(changes.flatMap(entry => (entry.commit === null ? [] : [entry.commit.id])))
  const linkedThreads = new Set(changes.flatMap(entry => (entry.field === 'thread' && entry.after !== null ? [entry.after] : [])))
  const threadTitle = (id: string) => row.threads.find(thread => thread.id === id)?.title ?? id
  const timeline = [
    ...changes.map(entry => ({ _tag: 'change' as const, at: entry.at, key: `change-${entry.id}`, entry })),
    ...row.threads
      .filter(thread => !linkedThreads.has(thread.id))
      .map(thread => ({ _tag: 'thread' as const, at: thread.at ?? null, key: `thread-${thread.id}`, thread })),
    ...row.commits
      .filter(commit => !changeCommits.has(commit.id))
      .map(commit => ({ _tag: 'commit' as const, at: commit.at, key: `commit-${commit.id}`, commit })),
  ].toSorted((left, right) => (right.at ?? 0) - (left.at ?? 0))
  const failed = model.historyKey === keyOf(row) && model.historyState === 'failed'
  if (timeline.length === 0 && !failed) return []
  const glyphOf = (mask: string) =>
    h.span
      .attr('aria-hidden', 'true')
      .class(styles.eventMark)
      .children(h.span.class(`${mask} ${styles.factGlyph}`))
  const ageView = (at: number | null) =>
    at === null ? [] : h.span.attr('data-tip', TextKit.fullDate({ at })).class(`${styles.activityAge} ${styles.eventAge}`).children(ageOf(model, at))
  const threadRow = (input: {
    readonly key: string
    readonly threadId: string
    readonly words: ReadonlyArray<UiView.Children<typeof WorkMessage.Type>[number]>
    readonly at: number | null
  }) =>
    h.li
      .key(input.key)
      .class(styles.eventItem)
      .children(
        Link.on(h.button.attr('type', 'button').attr('data-work-thread', input.threadId).class(`${styles.eventRow} ${styles.eventButton}`), {
          as: 'button',
          activate: intent => WorkMessage.OpenedThread({ threadId: input.threadId, intent }),
        }).children(glyphOf(iconMasks.chat), h.span.class(styles.eventText).children(...input.words), ageView(input.at)),
      )
  return h.section
    .key('activity')
    .attr('data-work-activity-section', '')
    .attr('data-work-section', 'activity')
    .attr('aria-busy', String(model.historyKey === keyOf(row) && model.historyState === 'loading'))
    .class(styles.peekSection)
    .children(
      sectionHead(h, model, { section: 'activity', label: 'Activity', count: timeline.length }),
      model.foldedSections.includes('activity')
        ? []
        : h.ul.class(styles.peekList).children(
            ...timeline.map(event => {
              if (event._tag === 'thread')
                return threadRow({
                  key: event.key,
                  threadId: event.thread.id,
                  words: ['Linked ', h.span.class(styles.eventValue).children(event.thread.title)],
                  at: event.at,
                })
              if (event._tag === 'commit') {
                const commit = event.commit
                return h.li
                  .key(event.key)
                  .class(styles.eventItem)
                  .children(
                    h.button
                      .attr('type', 'button')
                      .attr('data-work-commit', commit.id)
                      .attr('data-tip', `Copy ${commit.id}`)
                      .class(`${styles.eventRow} ${styles.eventButton}`)
                      .on('click', WorkMessage.ClickedCopy({ text: commit.id, what: 'commit id' }))
                      .children(
                        glyphOf(iconMasks.commit),
                        h.span.class(styles.eventText).children(
                          h.span.class(styles.mono).children(commit.id.slice(0, 8)),
                          ' ',
                          h.span
                            .attr('data-work-on-trunk', String(commit.onTrunk))
                            .class(commit.onTrunk ? panelClasses.chipSuccess : panelClasses.chip)
                            .children(commit.onTrunk ? 'on trunk' : 'not on trunk'),
                        ),
                        ageView(commit.at),
                      ),
                  )
              }
              const entry = event.entry
              const words = changeWords(entry, threadTitle)
              const said = [
                h.span.attr('data-work-change-actor', entry.actor.kind).class(styles.eventActor).children(actorName(entry)),
                ` ${words.verb}`,
                ...(words.long || (words.before === null && words.after === null)
                  ? []
                  : [
                      ' ',
                      // The pair wraps as one: never between the old value and the new one.
                      h.span
                        .class(styles.eventPair)
                        .children(
                          ...(words.before === null ? [] : [h.span.class(styles.eventOld).children(words.before), ' → ']),
                          h.span.class(styles.eventValue).children(words.after ?? '—'),
                        ),
                    ]),
              ]
              if (entry.field === 'thread' && entry.after !== null) return threadRow({ key: event.key, threadId: entry.after, words: said, at: entry.at })
              const line = [
                glyphOf(words.mask),
                h.span.class(styles.eventText).children(...said),
                // Read from a commit, not recorded by an operation: a small mark whose tip names the commit.
                entry.commit === null
                  ? []
                  : h.span
                      .attr('data-work-change-commit', entry.commit.id)
                      .attr('data-tip', `From ${entry.commit.id.slice(0, 8)}: ${entry.commit.title}`)
                      .attr('aria-label', `from commit ${entry.commit.id.slice(0, 8)}`)
                      .class(styles.eventFrom)
                      .children(h.span.attr('aria-hidden', 'true').class(`${iconMasks.commit} ${styles.eventFromGlyph}`)),
                ageView(entry.at),
              ]
              return h.li
                .key(event.key)
                .attr('data-work-change', entry.field)
                .attr('data-work-change-source', entry.source)
                .class(styles.eventItem)
                .children(
                  words.long
                    ? h.details
                        .class(styles.eventFold)
                        .children(
                          h.summary.class(styles.eventRow).children(...line),
                          h.div
                            .class(styles.eventDiff)
                            .children(
                              words.before === null ? [] : h.del.class(styles.eventOld).children(words.before),
                              h.ins.class(styles.eventValue).children(words.after ?? ''),
                            ),
                        )
                    : h.div.class(styles.eventRow).children(...line),
                )
            }),
            failed ? h.li.children(h.p.attr('role', 'status').class(styles.changed).children('Its changes could not be read; Refresh tries again.')) : [],
          ),
    )
})

/** What other plugins add to an item's sheet (`workstream.item`): their own rows and buttons, nothing while none is on. */
const itemPlace = (h: Html.H<typeof WorkMessage.Type>, row: BoardRow) => {
  const items = slotItems(h, {
    slot: 'workstream.item',
    params: { id: row.id, project: row.project, kind: row.kind },
    key: `place:${keyOf(row)}`,
    onEmit: event => WorkMessage.ItemAsked({ event }),
  })
  return items.length === 0
    ? []
    : [
        h.div
          .key('place')
          .attr('data-work-item-slot', '')
          .class(styles.peekPlace)
          .children(...items),
      ]
}

const detailView = WorkDef.fragment((h, model: WorkModel, row: BoardRow) => {
  const resolvable = row.kind === 'ask' && row.stage !== 'closed'
  const facts = sheetFacts(row)
  const keyFacts = facts.filter(fact => stripKeys.has(fact.key))
  const details = facts.filter(fact => !stripKeys.has(fact.key))
  const previous = stepped(model, keyOf(row), -1)
  const next = stepped(model, keyOf(row), 1)
  const related = relatedOf(model.board?.rows ?? [], row)
  const resolveActions = () =>
    resolvable && model.resolving === ''
      ? h.span
          .attr('data-work-actions', 'footer')
          // It owns the phone's bottom right corner: the shell's New button would cover the last verb.
          .attr('data-panel-bottom-bar', '')
          .class(styles.peekFooter)
          .children(
            Button(h, { props: { type: 'button' }, onPress: WorkMessage.ClickedResolve({ state: 'closed-by-owner' }) })
              .attr('data-work-footer-action', 'close-ask')
              .class(`${row.attention?.action === 'decide' ? buttonClasses.secondarySm : buttonClasses.primarySm} ${styles.footerButton}`)
              .children('Close ask…'),
            Button(h, { props: { type: 'button' }, onPress: WorkMessage.ClickedResolve({ state: 'declined' }) })
              .attr('data-work-footer-action', 'decline-ask')
              .class(`${buttonClasses.secondarySm} ${styles.footerButton}`)
              .children('Decline…'),
          )
      : []
  return h.aside
    .key(keyOf(row))
    .attr('id', domId(model, 'work-detail'))
    .attr('data-work-detail', row.id)
    .attr('data-work-sheet', 'true')
    .attr('aria-label', row.title)
    .class(classes(styles.peek, phoneTargets))
    .children(
      h.div.class(styles.peekBar).children(
        h.button
          .attr('type', 'button')
          .attr('data-work-action', 'back')
          .class(`${buttonClasses.ghostSm} ${styles.back}`)
          .on('click', WorkMessage.ClosedDetail())
          .children(h.span.attr('aria-hidden', 'true').class(`${iconMasks.arrowLeft} ${styles.backGlyph}`), 'Workstreams'),
        // The bar holds verbs only: the id is a copyable property under the title (council round 18).
        h.span.attr('aria-hidden', 'true').class(styles.peekStage),
        // Copy link reopens the panel on this item: the panel's URL already names it.
        h.button
          .attr('type', 'button')
          .attr('data-work-action', 'copy-link')
          .attr('aria-label', 'Copy link')
          .attr('data-tip', 'Copy link')
          .class(buttonClasses.iconSm)
          .on('click', WorkMessage.ClickedCopyLink())
          .children(h.span.attr('aria-hidden', 'true').class(iconMasks.link)),
        // Previous and next step through the rows without closing the sheet: the same move as k and j.
        h.span
          .attr('data-work-stepper', '')
          .class(styles.stepper)
          .children(
            h.button
              .attr('type', 'button')
              .attr('data-work-action', 'previous')
              .attr('aria-label', 'Previous item')
              .attr('data-tip', 'Previous item (k)')
              .attr('disabled', previous === '' || previous === keyOf(row) ? '' : undefined)
              .class(buttonClasses.iconSm)
              .on('click', WorkMessage.Keyed({ key: 'k', row: model.item }))
              .children(h.span.attr('aria-hidden', 'true').class(`${iconMasks.chevronDown} ${styles.chevronUp}`)),
            h.button
              .attr('type', 'button')
              .attr('data-work-action', 'next')
              .attr('aria-label', 'Next item')
              .attr('data-tip', 'Next item (j)')
              .attr('disabled', next === '' || next === keyOf(row) ? '' : undefined)
              .class(buttonClasses.iconSm)
              .on('click', WorkMessage.Keyed({ key: 'j', row: model.item }))
              .children(h.span.attr('aria-hidden', 'true').class(iconMasks.chevronDown)),
          ),
        h.span
          .attr('data-work-action', 'close-detail')
          .class(styles.closeX)
          .children(closeButton(h, { onPress: WorkMessage.ClosedDetail(), label: 'Close (Esc)' })),
      ),
      h.div.class(styles.peekBody).children(
        // The kind's glyph and the title head the sheet (council round 18), never the id and a kind word.
        h.div.class(styles.peekHead).children(
          h.span
            .attr('data-work-detail-kind', row.kind)
            .attr('data-tip', row.kind === 'ask' ? 'Ask' : 'Item')
            .class(`${row.kind === 'ask' ? iconMasks.at : iconMasks.listChecks} ${styles.kindGlyph}`),
          h.span.class(srOnly).children(row.kind === 'ask' ? 'Ask:' : 'Item:'),
          h.h2
            .attr('data-work-detail-title', '')
            .class(styles.peekTitle)
            .children(...titleWords(h, row)),
        ),
        // The key properties under the title on one strip (council round 19): Stage · Owner · Age, each value after its icon.
        h.dl
          .attr('data-work-props', '')
          .class(styles.strip)
          .children(
            ...tagChip(h, titleParts(row.title).tag),
            ...keyFacts.map(fact =>
              h.div
                .key(fact.key)
                .attr('data-work-prop', fact.key)
                .class(styles.stripItem)
                .children(h.dt.class(srOnly).children(fact.label), factValue(h, row, fact)),
            ),
          ),
        ...changedLine(h, model, row),
        // Each section has a key: they come and go as reads answer, and without one the next section's button would become
        // the arriving one's under the person's finger (a press on Details folded Activity).
        // The body first (council round 20): the item's description, else an explicit quiet `No description`, never a void.
        h.section
          .key('description')
          .attr('data-work-section', 'description')
          .class(styles.peekSection)
          .children(...descriptionView(h, model, row)),
        row.kind === 'ask' && row.questions.length > 0
          ? h.section
              .key('questions')
              .attr('data-work-questions', '')
              .class(styles.questions)
              .children(
                ...row.questions.map((question, index) =>
                  h.div
                    .key(String(index))
                    .attr('data-work-question', String(index + 1))
                    .class(styles.question)
                    .children(
                      h.p.class(styles.questionText).children(question.question),
                      h.ul.class(styles.optionList).children(
                        ...question.options.map(option =>
                          h.li
                            .key(option.label)
                            .attr('data-work-option', option.label)
                            .class(styles.option)
                            .children(
                              h.span.class(styles.optionLabel).children(`${option.label}.`),
                              h.span.class(styles.optionText).children(option.text),
                              question.recommended === option.label ? h.span.class(styles.optionMark).children('recommended') : [],
                              question.decision?.option === option.label ? h.span.class(styles.optionMark).children('chosen') : [],
                            ),
                        ),
                      ),
                      question.decision === null
                        ? []
                        : h.p
                            .attr('data-work-decision', question.decision.option)
                            .class(styles.decision)
                            .children(`Decided ${question.decision.option} on ${question.decision.date} by ${question.decision.by}`),
                    ),
                ),
              )
          : [],
        h.section
          .key('threads')
          .attr('data-work-section', 'threads')
          .class(styles.peekSection)
          .children(
            WorkThreads(h, {
              key: `threads:${keyOf(row)}`,
              props: {
                id: row.id,
                root: row.project,
                text: [row.text.trim(), row.body?.trim() ?? ''].filter(part => part !== '').join('\n\n'),
                threads: row.threads.map(({ id, title }) => ({ id, title })),
                lead: row.kind === 'item' && row.stage === 'queued',
              },
              onEmit: {
                Opened: ({ threadId, intent }) => WorkMessage.OpenedThread({ threadId, intent }),
                Started: ({ threadId, text }) => WorkMessage.StartedThread({ threadId, text }),
                Changed: () => WorkMessage.LinksChanged(),
              },
            }),
          ),
        ...itemPlace(h, row),
        // The questions the item waits on, before Related: the person's answer is what unblocks it, and the words are
        // enough to answer from. The ids come from the Questions record's own links, never from a field on the ledger.
        row.waitingQuestions.length === 0
          ? []
          : h.section
              .key('waiting-questions')
              .attr('data-work-section', 'waiting-questions')
              .attr('data-work-waiting', '')
              .class(styles.peekSection)
              .children(
                h.h3
                  .class(styles.peekSectionTitle)
                  .children(
                    'Waiting on your answer',
                    h.span
                      .attr('data-work-section-count', String(row.waitingQuestions.length))
                      .class(styles.sectionCount)
                      .children(String(row.waitingQuestions.length)),
                  ),
                h.ul.class(styles.peekList).children(
                  ...row.waitingQuestions.map(each =>
                    h.li.key(each.id).children(
                      h.button
                        .attr('type', 'button')
                        .attr('data-work-waiting-question', each.id)
                        .attr('data-tip', `Copy ${each.id}`)
                        .class(styles.linkRow)
                        .on('click', WorkMessage.ClickedCopy({ text: each.id, what: 'question id' }))
                        .children(
                          h.span.attr('aria-hidden', 'true').class(`${iconMasks.at} ${styles.factGlyph}`),
                          h.span.class(truncate).children(each.question),
                          h.span.class(styles.mono).children(each.id.slice(0, 8)),
                        ),
                    ),
                  ),
                ),
              ),
        // The rest of the item's plan (or file) in reach: three rows that fill the sheet instead of leaving it empty.
        related.length === 0
          ? []
          : h.section
              .key('related')
              .attr('data-work-section', 'related')
              .class(styles.peekSection)
              .children(
                sectionHead(h, model, { section: 'related', label: 'Related', count: related.length }),
                model.foldedSections.includes('related')
                  ? []
                  : h.ul.class(styles.peekList).children(
                      ...related.map(each =>
                        h.li
                          .key(each.key)
                          .class(styles.relatedRow)
                          .children(
                            // The glyph, the title on up to two lines, then the stage as a tinted dot and its word.
                            h.button
                              .attr('type', 'button')
                              .attr('data-work-related', each.id)
                              .class(styles.relatedOpen)
                              .on('click', WorkMessage.Selected({ key: each.key }))
                              .children(
                                h.span.attr('aria-hidden', 'true').class(`${stageGlyphs[each.stage]} ${styles.relatedGlyph}`),
                                h.span
                                  .attr('data-work-related-title', '')
                                  .attr('data-tip', each.title)
                                  .class(styles.relatedTitle)
                                  .children(...titleWords(h, each)),
                                // One neutral chip for every stage (council round 20): the glyph before the title carries the hue.
                                h.span
                                  .attr('data-work-related-stage', each.stage)
                                  .class(`${panelClasses.chip} ${styles.relatedStage}`)
                                  .children(stageWords[each.stage]),
                              ),
                            each.threads.length === 0
                              ? []
                              : Link.on(
                                  h.button
                                    .attr('type', 'button')
                                    .attr('data-work-related-thread', each.id)
                                    .attr('aria-label', `Open ${each.title} in its thread`)
                                    .attr('data-tip', 'Open in thread')
                                    .class(buttonClasses.iconSm),
                                  { as: 'button', activate: intent => WorkMessage.OpenedThread({ threadId: each.threads[0]?.id ?? '', intent }) },
                                ).children(h.span.attr('aria-hidden', 'true').class(iconMasks.chat)),
                          ),
                      ),
                    ),
              ),
        resolvable && model.resolving !== ''
          ? h.div
              .key('resolve')
              .class(styles.words)
              .children(
                h.label
                  .attr('for', domId(model, 'work-words'))
                  .class(panelClasses.filterLabel)
                  .children(model.resolving === 'declined' ? 'Why you decline it' : 'Why it is done'),
                h.input
                  .attr('id', domId(model, 'work-words'))
                  .attr('data-work-words', '')
                  .attr('autocomplete', 'off')
                  .class(panelClasses.input)
                  .value(model.words)
                  .on('input', ({ value }) => WorkMessage.TypedWords({ value })),
                h.div.class(styles.actions).children(
                  Button(h, { props: { type: 'button', disabled: model.words.trim() === '' || model.busy }, onPress: WorkMessage.ConfirmedResolve() })
                    .attr('data-work-action', 'confirm-resolve')
                    .class(buttonClasses.primarySm)
                    .children(model.resolving === 'declined' ? 'Decline ask' : 'Close ask'),
                  Button(h, { props: { type: 'button' }, onPress: WorkMessage.CancelledResolve() })
                    .attr('data-work-action', 'cancel-resolve')
                    .class(buttonClasses.secondarySm)
                    .children('Cancel'),
                ),
              )
          : [],
        // Under Related, the item's real activity when it has some: the threads on it, then one timeline newest first of
        // what changed on it (Linear's activity rows, GitHub's event glyphs) and the commits that name it, each with its
        // age; an item with none of these ends at Related (council round 12).
        activityView(h, model, row),
        // The plumbing last, folded (council round 19): Source, File, Id and Note under Details.
        h.section
          .key('details')
          .attr('data-work-section', 'details')
          .class(styles.peekSection)
          .children(
            sectionHead(h, model, { section: 'details', label: 'Details', count: details.length }),
            model.foldedSections.includes('details')
              ? []
              : h.dl
                  .attr('data-work-details', '')
                  .class(styles.props)
                  .children(
                    ...details.map(fact =>
                      h.div
                        .key(fact.key)
                        .attr('data-work-prop', fact.key)
                        .class(styles.prop)
                        .children(h.dt.class(styles.propLabel).children(fact.label), factValue(h, row, fact)),
                    ),
                  ),
          ),
      ),
      row.kind === 'ask' ? resolveActions() : [],
    )
})

/** How many of the sheet's filters differ from their defaults: the phone's Filters button says it (`Filters 2`). */
const filtersSet = (model: Pick<WorkModel, 'stage' | 'kind' | 'needs' | 'project' | 'thread' | 'state' | 'source'>) =>
  [
    model.stage !== 'all' || model.state !== 'all',
    model.kind !== 'all' || model.source !== '',
    model.needs !== '',
    model.project !== '',
    model.thread !== '',
  ].filter(Boolean).length

/** The filters Reset clears: every one the Filters sheet holds, and the query. */
const clearedFilters = { q: '', stage: 'all', kind: 'all', state: 'all', source: '', needs: '', thread: '', project: '' }

const threadTitle = (board: BoardView | null, id: string) => board?.threads.find(thread => thread.id === id)?.title

const quoted = (text: string) => `“${TextKit.clip({ text, max: 60 })}”`

/**
 * Why the filters leave nothing: the ones that alone empty the project, or every one set when only their mix does. The
 * way out keeps the project, unless the project itself holds no work.
 */
const nothingLeft = (board: BoardView, model: WorkFilters) => {
  const whole: WorkFilters = { q: '', stage: 'all', kind: 'all', needs: '', thread: '', project: model.project }
  const project = model.project === '' ? (board.projects.length === 1 ? board.projects[0]?.root : undefined) : model.project
  const name = project === undefined ? undefined : projectName(board.projects, project)
  if (visible(board, whole).length === 0) return { title: `No work in ${name ?? 'this project'} yet`, label: 'Show all work', patch: clearedFilters }
  const query = model.q.trim()
  const thread = threadTitle(board, model.thread)
  const set = [
    { on: model.thread !== '', filters: { ...whole, thread: model.thread }, words: thread === undefined ? 'this thread' : `the thread ${quoted(thread)}` },
    { on: query !== '', filters: { ...whole, q: query }, words: quoted(query) },
    { on: model.stage !== 'all', filters: { ...whole, stage: model.stage }, words: model.stage === 'all' ? '' : `the stage ${stageWords[model.stage]}` },
    {
      on: model.kind !== 'all',
      filters: { ...whole, kind: model.kind },
      words: `the kind ${kindOptions.find(option => option.value === model.kind)?.label ?? ''}`,
    },
    { on: model.needs !== '', filters: { ...whole, needs: model.needs }, words: 'Needs you' },
  ].filter(filter => filter.on)
  const alone = set.filter(filter => visible(board, filter.filters).length === 0)
  const words = (alone.length > 0 ? alone : set).map(filter => filter.words)
  return {
    title: `No work matches ${words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1) ?? ''}`}`,
    label: name === undefined ? 'Show all work' : `Show all work in ${name}`,
    patch: { ...clearedFilters, project: model.project },
  }
}

const viewIcons = { list: iconMasks.listChecks, board: iconMasks.kanban, changelog: iconMasks.history } as const

const toolbarView = WorkDef.fragment((h, model: WorkModel) => {
  const board = model.board
  const projects = board?.projects ?? []
  // One control language (council round 12): the view is an icon switch with its names in tips, beside the quiet Filter.
  const viewSwitch = h.div
    .attr('role', 'group')
    .attr('aria-label', 'How work is shown')
    .attr('data-work-views', '')
    .class(`${panelClasses.segmented} ${styles.views}`)
    .children(
      ...(['list', 'board', 'changelog'] as const).map(view => {
        const label = view === 'list' ? 'List' : view === 'board' ? 'Board' : 'Changelog'
        return h.button
          .key(view)
          .attr('type', 'button')
          .attr('aria-pressed', String(model.view === view))
          .attr('aria-label', label)
          .attr('data-tip', label)
          .attr('data-work-view', view)
          .class(`${panelClasses.segment} ${styles.viewSegment}`)
          .on('click', WorkMessage.Picked({ patch: { view } }))
          .children(h.span.attr('aria-hidden', 'true').class(viewIcons[view]))
      }),
    )
  const needsYou = needsYouOf(model)
  const joined = Joined.on(model)
  const needsButton = (className: string) =>
    h.button
      .attr('type', 'button')
      .attr('aria-pressed', String(model.needs === 'yes'))
      .class(`${buttonClasses.secondarySm} ${styles.needsToggle} ${className}`)
      .on('click', WorkMessage.Picked({ patch: { needs: model.needs === 'yes' ? '' : 'yes' } }))
      .children(
        'Needs you',
        needsYou === 0 ? [] : h.span.attr('data-work-needs-count', String(needsYou)).class(CountBadge.pill).children(CountBadge.text(needsYou)),
      )
  // The list by stage filters by its own stage and kind; the joined list by the state and source every row has.
  const ownFilters = (wide: boolean) => [
    SelectField(h, {
      key: 'stage',
      props: {
        id: 'work-stage',
        label: 'Stage',
        value: model.stage,
        wide,
        options: [{ value: 'all', label: 'Every stage' }, ...BoardStage.literals.map(stage => ({ value: stage, label: stageWords[stage] }))],
      },
      onEmit: ({ value }) => WorkMessage.Picked({ patch: { stage: value } }),
    }),
    SelectField(h, {
      key: 'kind',
      props: {
        id: 'work-kind',
        label: 'Kind',
        value: model.kind,
        wide,
        options: kindOptions,
      },
      onEmit: ({ value }) => WorkMessage.Picked({ patch: { kind: value } }),
    }),
  ]
  const { state, source } = Joined.filters(model)
  const joinedFilters = (wide: boolean) => [
    SelectField(h, {
      key: 'state',
      props: {
        id: 'work-state',
        label: 'State',
        value: state,
        wide,
        options: [{ value: 'all', label: 'Every state' }, ...WorkState.literals.map(each => ({ value: each, label: workStateWords[each] }))],
      },
      onEmit: ({ value }) => WorkMessage.Picked({ patch: { state: value, stage: 'all' } }),
    }),
    SelectField(h, {
      key: 'source',
      props: {
        id: 'work-source',
        label: 'Source',
        value: source,
        wide,
        options: [{ value: '', label: 'Every source' }, ...Joined.sourcesOf(model).map(each => ({ value: each.id, label: each.title }))],
      },
      onEmit: ({ value }) => WorkMessage.Picked({ patch: { source: value, kind: 'all' } }),
    }),
  ]
  // The filters, desktop toolbar or phone sheet (`wide`: full width, every control the same height).
  const filters = (wide: boolean) =>
    model.view === 'changelog'
      ? [
          PanelParts.segmented(h, {
            label: 'Window',
            value: model.window,
            marker: 'data-work-window',
            options: [
              { value: '7d', label: '7 days' },
              { value: '30d', label: '30 days' },
              { value: '90d', label: '90 days' },
            ],
            onPick: value => WorkMessage.Picked({ patch: { window: value } }),
          }),
          // The changelog's display option (Linear's Display): the landed lines first, each revision on request.
          Button(h, { props: { type: 'button' }, onPress: WorkMessage.Picked({ patch: { revs: model.revs === 'yes' ? '' : 'yes' } }) })
            .attr('data-work-revs', String(model.revs === 'yes'))
            .attr('aria-pressed', String(model.revs === 'yes'))
            .attr('data-tip', 'Show each revision and its lines')
            .class(buttonClasses.secondarySm)
            .children('Revision lines'),
        ]
      : [
          wide
            ? // The Filters sheet's Needs you is a real switch (council round 13): its words and count, then the settings switch.
              // The row is the switch's label: a tap anywhere on it flips the switch, as an iOS settings row does.
              h.label
                .attr('for', domId(model, 'work-needs'))
                .attr('data-work-needs-row', '')
                .class(`${styles.switchRow} ${styles.needsRow}`)
                .children(
                  h.span
                    .class(styles.needsToggle)
                    .children(
                      'Needs you',
                      needsYou === 0 ? [] : h.span.attr('data-work-needs-count', String(needsYou)).class(CountBadge.pill).children(CountBadge.text(needsYou)),
                    ),
                  switchControl(h, {
                    id: domId(model, 'work-needs'),
                    label: 'Needs you',
                    checked: model.needs === 'yes',
                    showLabel: false,
                    onToggle: WorkMessage.Picked({ patch: { needs: model.needs === 'yes' ? '' : 'yes' } }),
                  }).attr('data-work-needs-filter', ''),
                )
            : needsButton('').attr('data-work-needs-filter', ''),
          ...(joined ? joinedFilters(wide) : ownFilters(wide)),
        ]
  const set = filtersSet(model)
  const filtersToggle = (className: string, words: boolean) =>
    h.button
      .attr('type', 'button')
      .attr('data-work-filters', String(set))
      .attr('aria-expanded', String(model.filtersOpen))
      .attr('aria-controls', domId(model, 'work-filters'))
      .attr('aria-label', set === 0 ? 'Filters' : `Filters, ${String(set)} set`)
      .attr('data-tip', 'Filters')
      .class(className)
      .on('click', WorkMessage.ToggledFilters())
      .children(
        h.span.attr('aria-hidden', 'true').class(iconMasks.filter),
        words ? 'Filters' : [],
        set === 0
          ? []
          : h.span
              .attr('data-work-filters-count', String(set))
              .class(words ? CountBadge.pill : `${CountBadge.pill} ${styles.searchFiltersCount}`)
              .children(String(set)),
      )
  const search =
    model.view === 'changelog'
      ? []
      : h.div.class(joined ? `${styles.searchBox} ${styles.searchJoined}` : styles.searchBox).children(
          h.label.class(styles.searchLabel).children(
            h.span.class(srOnly).children('Filter work'),
            h.span.attr('aria-hidden', 'true').class(`${panelIcons.search} ${styles.searchGlyph}`),
            h.input
              .attr('data-work-search', '')
              .attr('type', 'search')
              .attr('autocomplete', 'off')
              .attr('placeholder', 'Filter')
              .class(`${panelClasses.search} ${styles.searchInput}`)
              .value(model.q)
              .on('input', ({ value }) => WorkMessage.Picked({ patch: { q: value } })),
          ),
          filtersToggle(styles.searchFilters, false),
        )
  const extras = [
    projects.length > 1
      ? SelectField(h, {
          key: 'project',
          props: {
            id: 'work-project',
            label: 'Project',
            value: model.project,
            wide: model.filtersOpen,
            options: [
              { value: '', label: 'All projects' },
              ...projects.map(project => ({ value: project.root, label: project.name, title: project.repository ?? project.root })),
            ],
          },
          onEmit: ({ value }) => WorkMessage.Picked({ patch: { project: value } }),
        })
      : [],
    model.thread === ''
      ? []
      : h.button
          .attr('type', 'button')
          .attr('data-work-thread-filter', model.thread)
          .attr('data-tip', 'Show every thread')
          .class(buttonClasses.secondarySm)
          .on('click', WorkMessage.Picked({ patch: { thread: '' } }))
          .children(`Thread: ${threadTitle(board, model.thread) ?? 'this thread'} ×`),
  ]
  return h.div
    .attr('data-work-toolbar', '')
    .class(`${panelClasses.toolbar} ${styles.toolbar}`)
    .children(
      viewSwitch,
      search,
      joined && model.view !== 'changelog' ? needsButton(styles.needsBeside).attr('data-work-needs-beside', '') : [],
      // A phone keeps one row of controls: the view switch and the Filter field with its filter button inside (council
      // round 16); the changelog, which has no Filter field, keeps a Filters button. The filters open in a bottom sheet.
      model.view === 'changelog' ? filtersToggle(`${buttonClasses.secondarySm} ${styles.filtersButton}`, true) : [],
      model.filtersOpen
        ? Drawer(h, {
            key: 'work-filters',
            props: { open: true, swipeDirection: 'down' },
            onEmit: { RequestedOpen: () => undefined, RequestedClose: () => WorkMessage.ClosedFilters(), Settled: () => undefined, Snapped: () => undefined },
            view: drawer =>
              h.div.attr('data-work-filters-layer', '').children(
                drawer.portal(h.dialog.attr('role', 'presentation'))?.children(
                  drawer.backdrop(h.div.class(styles.filtersBackdrop)),
                  drawer.viewport(h.div.class(dialogClasses.layer)).children(
                    drawer
                      .popup(
                        h.div
                          .attr('role', 'dialog')
                          .attr('aria-modal', 'true')
                          .attr('aria-labelledby', domId(model, 'work-filters-title'))
                          .attr('data-work-filters-sheet', 'true')
                          .class(`${dialogClasses.sheet} ${phoneTargets} ${styles.filtersSheet}`),
                      )
                      .children(
                        h.div
                          .attr('id', domId(model, 'work-filters'))
                          .class(styles.filtersContents)
                          .children(
                            h.div.attr('aria-hidden', 'true').attr('data-work-sheet-handle', '').class(styles.sheetHandle),
                            // iOS's sheet head: Reset on the left, the title, Done on the right.
                            h.div.class(styles.filtersHead).children(
                              h.button
                                .attr('type', 'button')
                                .attr('data-work-filters-reset', '')
                                .attr('disabled', set === 0 && model.q === '' ? '' : undefined)
                                .class(buttonClasses.ghostSm)
                                .on('click', WorkMessage.Picked({ patch: clearedFilters }))
                                .children('Reset'),
                              h.h2.attr('id', domId(model, 'work-filters-title')).class(`${dialogClasses.title} ${styles.filtersTitle}`).children('Filters'),
                              h.button
                                .attr('type', 'button')
                                .attr('data-work-filters-done', '')
                                .class(buttonClasses.ghostSm)
                                .on('click', WorkMessage.ToggledFilters())
                                .children('Done'),
                            ),
                            // A swipe starts from the handle and the head: one from the controls would swallow a press on a select's option.
                            h.div
                              .attr('data-swipe-ignore', '')
                              .class(styles.filtersBody)
                              .children(...filters(true), ...extras),
                          ),
                      ),
                  ),
                ),
              ),
          })
        : h.div
            .attr('id', domId(model, 'work-filters'))
            .attr('data-work-filters-sheet', 'false')
            .class(styles.filtersClosed)
            .children(...filters(false), ...extras),
    )
})

/** Refresh, an icon with its name in the tooltip (Linear's view header), in the page header on a desktop. */
const refreshButton = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel) =>
  h.button
    .attr('type', 'button')
    .attr('data-work-action', 'refresh')
    .attr('aria-label', model.busy && model.loaded ? 'Reading…' : 'Refresh')
    .attr('data-tip', 'Refresh')
    .attr('disabled', model.busy ? '' : undefined)
    .class(buttonClasses.iconSm)
    .on('click', WorkMessage.ClickedRefresh())
    .children(h.span.attr('aria-hidden', 'true').class(iconMasks.refresh))

/** The sheet of the open row, over the list's right: it is out of the list's flow, so opening an item never moves a row. */
const peekSlot = WorkDef.fragment((h, model: WorkModel) => {
  const selected = model.board?.rows.find(row => keyOf(row) === model.item)
  return h.div.key('peek-slot').children(...(selected === undefined ? [] : [detailView(h, model, selected)]))
})

const bodyView = WorkDef.fragment((h, model: WorkModel) => {
  // Every source answers on its own: the joined list draws what has come, without waiting for the board.
  if (joins(model))
    return h.div
      .attr('data-work-body', 'list')
      .class(styles.body)
      .children(h.div.key('list').class(styles.scroller).children(joinedView(h, model)), peekSlot(h, model))
  if (model.error !== '' && model.board === null)
    return PanelParts.error(h, {
      id: domId(model, 'work-error'),
      message: model.error,
      recovery: 'Check that jj can read the repository, then retry.',
      action: { label: 'Retry', onPress: WorkMessage.ClickedRefresh() },
    })
  if (!model.loaded || !model.sourcesRead || model.board === null) return PanelParts.loading(h, { label: 'Reading work', marker: 'data-work-loading' })
  if (model.view === 'changelog')
    return h.div
      .class(styles.body)
      .attr('data-work-body', model.revs === 'yes' ? 'changelog' : 'compact-changelog')
      .children(
        h.div
          .class(styles.changelogBody)
          .children(
            h.div.class(styles.scroller).attr('data-work-changelog-scroller', '').children(changelogView(h, model)),
            !(changelogDays(model.board.changelog, model.project).length < 2) && dayRail(h, model, changelogDays(model.board.changelog, model.project)),
          ),
      )
  if (model.board.rows.length === 0)
    return PanelParts.empty(h, {
      marker: 'data-work-empty',
      icon: panelIcons.list,
      title: 'No work items or asks yet',
      text: 'Work items show here: checklist lines with an id in plans/.',
    })
  const rows = kept(model)
  if (rows.length === 0 && Joined.on(model))
    return PanelParts.empty(h, {
      marker: 'data-work-filtered',
      icon: panelIcons.search,
      title: Joined.nothing(model, threadTitle(model.board, model.thread)),
      text: 'The board shows work files and asks; the list shows every source.',
      action: { label: 'Show the list', onPress: WorkMessage.Picked({ patch: { view: 'list' } }) },
      other: { label: 'Show all work', onPress: WorkMessage.Picked({ patch: clearedFilters }) },
    })
  if (rows.length === 0) {
    const { title, label, patch } = nothingLeft(model.board, model)
    return PanelParts.empty(h, { marker: 'data-work-filtered', icon: panelIcons.search, title, action: { label, onPress: WorkMessage.Picked({ patch }) } })
  }
  const shared = majoritySource(model.board.rows)
  return h.div
    .attr('data-work-body', model.view)
    .class(styles.body)
    .children(
      model.view === 'board'
        ? h.div
            .key('board')
            .class(styles.boardFrame)
            .children(
              h.div.class(styles.scroller).children(boardView(h, model, rows)),
              // The lane the right edge cuts fades out over 24 px, so the sideways scroll reads as more board.
              h.div.attr('data-work-board-fade', '').class(styles.boardFade),
            )
        : h.div
            .key('list')
            .class(styles.scroller)
            .children(listView(h, model, rows, shared)),
      peekSlot(h, model),
    )
})

/** Keys a focused row or card answers; any other keeps its default (tabbing, scrolling). */
const rowKeys = new Set(['j', 'k', 'ArrowDown', 'ArrowUp', 'Enter', 'Escape'])

/** Whether Escape has something to close: a menu, the Filters sheet, a resolve step or the item sheet. */
const escapable = (model: WorkModel) =>
  model.item !== '' || model.resolving !== '' || model.filtersOpen || model.laneMenu !== '' || model.rowMenu !== '' || model.headerMenu

/** Whether a sheet or menu above the rows has the keys: j/k never walk the rows behind it. */
const covered = (model: WorkModel) => model.filtersOpen || model.laneMenu !== '' || model.rowMenu !== '' || model.headerMenu

/**
 * The panel's own keys: Escape, and j/k outside a text field while nothing covers the rows (the sheet's stepper says
 * `Next item (j)`). Enter and the arrows stay a focused row's: Enter on any other button (Close ask…, Show N more,
 * Done) presses that button, and an arrow scrolls the sheet.
 */
const panelKeys =
  (model: WorkModel) =>
  ({ key, editable, ctrl, meta, alt }: Html.KeyPayload): typeof WorkMessage.Type | undefined => {
    if (ctrl || meta || alt) return undefined
    if (key === 'Escape') return escapable(model) ? WorkMessage.Keyed({ key, row: '' }) : undefined
    if ((key === 'j' || key === 'k') && !editable && !covered(model) && (model.caret !== '' || model.item !== '')) return WorkMessage.Keyed({ key, row: '' })
    return undefined
  }

/** A row's or card's keys: j/k step from it, Enter opens it, Escape closes what is open (the browser sends it no further). */
const rowKeyHandler =
  (model: WorkModel, row: string) =>
  ({ key, ctrl, meta, alt }: Html.KeyPayload): typeof WorkMessage.Type | undefined => {
    if (!rowKeys.has(key) || ctrl || meta || alt) return undefined
    if (key === 'Escape') return escapable(model) ? WorkMessage.Keyed({ key, row }) : undefined
    if (covered(model)) return undefined
    return WorkMessage.Keyed({ key, row })
  }

const focusRow = (key: string) => HtmlCommand.focus(rowRef(key), () => WorkMessage.Focused())

/**
 * Where focus goes back to once the sheet of `back` closes: its row, or, when its group drew it only while it was open
 * (past the cap) or is folded, the group's Show N more or Show, so the keyboard never lands on nothing.
 */
const focusBack = (model: WorkModel, back: string) => {
  if (joins(model)) {
    const groups = Joined.groups({ ...model, item: '' }, Joined.read(model, kept(model)).rows)
    const group = groups.find(each => each.rows.some(row => Joined.keyOf(row) === back))
    return group === undefined || group.drawn.some(row => Joined.keyOf(row) === back)
      ? focusRow(back)
      : HtmlCommand.focus(stateRef(group.state), () => WorkMessage.Focused())
  }
  const rows = kept(model)
  if (drawnOrder(rows, { ...model, item: '' }).some(row => keyOf(row) === back)) return focusRow(back)
  const stage = rows.find(row => keyOf(row) === back)?.stage
  return stage === undefined ? focusRow(back) : HtmlCommand.focus(groupRestRef(stage), () => WorkMessage.Focused())
}

/** A lane's measure as a message; a lane not drawn (the list view, an empty lane) measures as nothing. */
const laneMeasured = (stage: BoardStage, top: number, rect: Option.Option<{ readonly height: number; readonly width: number }>) =>
  Option.isNone(rect) ? WorkMessage.Focused() : WorkMessage.LaneMeasured({ stage, top, height: rect.value.height, width: rect.value.width })

/**
 * Measures of every drawn lane, run after the render a board read or a filter commits: each lane's `N more below`. A
 * lane's element outlives the read and keeps its `scrollTop`, so it measures from the top its last scroll reported.
 */
const laneMeasures = (model: WorkModel) => {
  if (model.view !== 'board') return []
  const rows = kept(model)
  return BoardStage.literals
    .filter(stage => rows.some(row => row.stage === stage))
    .map(stage => {
      const top = model.lanes.find(lane => lane.stage === stage)?.top ?? 0
      return HtmlCommand.measure(laneCardsRef(stage), rect => laneMeasured(stage, top, rect))
    })
}

/**
 * Measures of the lane's next unmeasured cards, enough to reach `end` (its scrolled box's bottom) at the least a card is
 * tall, plus one to find the first card past it; none once its measured cards already reach past its end.
 */
const cardMeasures = (model: WorkModel, stage: BoardStage, end: number) => {
  const inStage = stageRows(kept(model), stage)
  const heights = measuredHeights(inStage, model.cards)
  const reached = heights.reduce((offset, height) => offset + height + cardGap, 0)
  if (heights.length >= inStage.length || reached >= end) return []
  return inStage
    .slice(heights.length, heights.length + Math.ceil((end - reached) / cardFloor) + 1)
    .map(row =>
      HtmlCommand.measure(rowRef(keyOf(row)), rect =>
        Option.isNone(rect) ? WorkMessage.Focused() : WorkMessage.CardMeasured({ key: keyOf(row), height: rect.value.height }),
      ),
    )
}

/**
 * Refresh reads again while the same item's changes stay visible. A different item or time window starts empty.
 */
const followHistory = (model: WorkModel, refresh = false) => {
  const row = model.item === '' ? undefined : model.board?.rows.find(each => keyOf(each) === model.item)
  const sameItem = model.historyKey === model.item
  if (row === undefined || (sameItem && !refresh)) return { fields: {}, commands: [] }
  return {
    fields: {
      historyKey: model.item,
      historyWindow: model.window,
      historyState: 'loading' as const,
      history: sameItem && model.historyWindow === model.window ? model.history : [],
    },
    commands: [LoadHistory.make({ root: row.project, item: row.id, key: model.item, window: model.window })],
  }
}

/** The sources as just answered: a plugin that is off now takes its rows with it, and every other one is read. */
const readSources = (model: WorkModel, sources: ReadonlyArray<WorkSource>) => {
  const ids = new Set(sources.map(source => source.id))
  return {
    fields: {
      sources,
      sourcesRead: true,
      sourcesError: '',
      parts: model.parts.filter(part => ids.has(part.source)),
      reading: [...ids],
    },
    commands: sources.map(source => LoadRows.make({ source: source.id, title: source.title })),
  }
}

/** Another plugin's row, opened in that plugin's own panel. */
const openedElsewhere = (model: WorkModel, key: string) => {
  const open = Joined.foreignRow(model, key)?.open ?? null
  return open === null ? [] : [IslandEvents.OpenPanel({ kind: open.kind, params: open.params })]
}

/**
 * A `workstream.pages` item's way in, in the header beside Refresh: its title, its own words and one arrow, on desktop
 * and phone alike. Borrowed: Linear's My Issues and Triage, separate views one step inside Issues (placement council,
 * 2026-12-31).
 *
 * The item's own words come from the island it declared, mounted a second time with `place: 'entry'` (Shared · 3 free):
 * a count that only its plugin knows how to read, drawn in the entry instead of a page nobody opened. An island that
 * draws nothing for that place leaves the title alone, so a header never holds an empty row or a second icon.
 */
const pageEntry = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, page: SlotEntry) =>
  Button(h, { props: { type: 'button' }, onPress: WorkMessage.Picked({ patch: { page: page.id, item: '' } }) })
    .attr('data-work-page-entry', page.id)
    .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
    .children(
      page.title ?? page.id,
      ...slotItems(h, {
        slot: 'workstream.pages',
        params: { project: model.project, place: 'entry' },
        key: `work-page-entry:${page.id}:${model.instance}`,
        only: page.id,
        inline: true,
      }),
      h.span.attr('aria-hidden', 'true').class(iconMasks.arrowRight),
    )

/**
 * A `workstream.pages` item in the list's place: a back arrow to Workstreams, its title, then what the plugin draws.
 * Its plugin switched off takes the item away, and the list comes back on its own.
 */
const subPageView = (h: Html.H<typeof WorkMessage.Type>, model: WorkModel, page: SlotEntry) =>
  h.section
    .attr('id', domId(model, 'work-panel'))
    .attr('data-panel-page', '')
    .attr('data-work-page', page.id)
    .class(`${panelClasses.page} ${styles.fill}`)
    .children(
      h.div.class(styles.pageBar).children(
        Button(h, { props: { type: 'button' }, onPress: WorkMessage.Picked({ patch: { page: '' } }) })
          .attr('data-work-page-back', '')
          .attr('aria-label', 'Back to Workstreams')
          .class(`${buttonClasses.iconSm} ${phoneTargets}`)
          .children(h.span.attr('aria-hidden', 'true').class(iconMasks.arrowLeft)),
        h.h2.class(styles.pageTitle).children(page.title ?? page.id),
      ),
      h.div.class(styles.pageBody).children(
        slotItems(h, {
          slot: 'workstream.pages',
          params: { project: model.project },
          key: `work-page:${page.id}:${model.instance}`,
          only: page.id,
          onEmit: event => WorkMessage.ItemAsked({ event }),
        }),
      ),
    )

export const WorkNoDeps = WorkDef.make({
  init: $ =>
    $.set({
      ...workUrl.defaults,
      board: null,
      now: 0,
      loaded: false,
      dirty: false,
      busy: true,
      error: '',
      notice: '',
      instance: '',
      caret: '',
      expanded: [],
      collapsed: [],
      filtersOpen: false,
      // The plumbing (Source, File, Id, Note) starts folded under Details (council round 19).
      foldedSections: ['description', 'details'],
      registry: 0,
      lanes: [],
      cards: [],
      laneMenu: '',
      rowMenu: '',
      headerMenu: false,
      resolving: '',
      words: '',
      openLine: '',
      jumpedDay: 0,
      dayInView: 0,
      historyKey: '',
      historyWindow: workUrl.defaults.window,
      historyState: 'loading',
      history: [],
      drag: DragPreviews.idle,
      unmoved: null,
      boardAt: 0,
      committing: [],
      lastKnown: [],
      moves: 0,
      ...joinedStart,
    }).run(
      workUrl.load(values => WorkMessage.ReadUrl({ values })),
      ReadOpening.make({}),
      LoadSources.make({}),
    ),
  update: {
    ReadUrl: ($, { values }) => {
      const windowMoved = values.window !== $.model.window || !$.model.loaded
      const follow = followHistory({ ...$.model, ...values, historyKey: windowMoved ? '' : $.model.historyKey })
      const next = $.evolve({ ...values, ...follow.fields }).run(...follow.commands)
      return windowMoved ? next.evolve({ busy: true }).run(LoadBoard.make({ window: values.window })) : next
    },
    Opened: ($, { thread, item, project, instance, asked }) => {
      // Opened without a thread, the panel is not the thread's any more, nor on the item that thread's card opened.
      const left = asked === true && thread === '' && $.model.thread !== ''
      if (thread === '' && item === '' && project === '' && !left) return $.evolve({ instance })
      const values = {
        ...workUrlValues($.model),
        thread: thread === '' && !left ? $.model.thread : thread,
        item: item === '' && !left ? $.model.item : item,
        project: project === '' ? $.model.project : project,
      }
      const follow = followHistory({ ...$.model, ...values })
      return $.evolve({ ...values, instance, caret: values.item, ...follow.fields }).run(workUrl.save(values), ...follow.commands)
    },
    Loaded: ($, { board, now, settled = false, moves }) => {
      // An answer read before the one on screen is older than it: it never replaces it.
      if (now < $.model.boardAt) return $
      // A second read begun before a local move would put the old order back: it is not used, the move read again. While a
      // drop is still unsaved (`unmoved`), a settled read is not used either: it would show the order before the drop.
      if (settled && (moves !== $.model.moves || $.model.unmoved !== null)) return $
      // An item opened by its id alone (a message's ask chip) settles on its row's key once the board names its project.
      const byId = $.model.item === '' || $.model.item.includes(':') ? undefined : board.rows.find(row => row.id === $.model.item)
      const item = byId === undefined ? $.model.item : keyOf(byId)
      // A fresh board (a refresh, another window, a close) reads the open item's history again.
      const follow = followHistory({ ...$.model, item, board }, true)
      // A project whose commits are behind gets one second read, which waits for them and says `settled`.
      const behind = board.projects.filter(project => project.commits !== 'current').map(project => project.name)
      // The first answer names the projects to read again; the second one says which are still behind, as the last known stages.
      const committing = settled ? [] : behind
      const lastKnown = settled ? behind : []
      return $.evolve({
        board,
        now,
        boardAt: now,
        committing,
        lastKnown,
        item,
        loaded: true,
        dirty: false,
        busy: $.model.dirty,
        error: '',
        cards: [],
        ...follow.fields,
      })
        .evolve(byId === undefined ? {} : { caret: item })
        .run(
          ...($.model.dirty ? [LoadBoard.make({ window: $.model.window })] : []),
          ...laneMeasures({ ...$.model, board }),
          ...follow.commands,
          ...(byId === undefined ? [] : [workUrl.save({ ...workUrlValues($.model), item })]),
          ...(settled || behind.length === 0 ? [] : [LoadCommits.make({ window: $.model.window, moves: $.model.moves })]),
        )
    },
    Failed: ($, { message }) => $.evolve({ busy: false, loaded: true, error: message, committing: [], lastKnown: [] }),
    Picked: ($, { patch }) => {
      const decoded = Schema.decodeUnknownOption(WorkUrlValues)({ ...workUrlValues($.model), ...patch })
      if (Option.isNone(decoded)) return $
      const values = decoded.value
      const follow = followHistory({ ...$.model, ...values })
      // The panel keeps its own project and thread in its params too, so a reload or a reopen shows the ones picked here,
      // not what it was opened on (VP21: each panel keeps its own).
      const moved = {
        ...(values.project === $.model.project ? {} : { project: values.project }),
        ...(values.thread === $.model.thread ? {} : { thread: values.thread }),
      }
      const kept = Object.keys(moved).length === 0 ? $ : $.emit(IslandEvents.PanelMoved({ params: moved }))
      const next = kept
        .evolve({ ...values, laneMenu: '', rowMenu: '', ...follow.fields })
        .run(workUrl.save(values), ...laneMeasures({ ...$.model, ...values }), ...follow.commands)
      return values.window === $.model.window ? next : next.evolve({ busy: true }).run(LoadBoard.make({ window: values.window }))
    },
    BoardChanged: $ =>
      $.model.busy || $.model.unmoved !== null ? $.evolve({ dirty: true }) : $.evolve({ busy: true }).run(LoadBoard.make({ window: $.model.window })),
    ClickedRefresh: $ =>
      $.evolve({ busy: true, error: '', notice: '', headerMenu: false }).run(LoadBoard.make({ window: $.model.window }), LoadSources.make({})),
    ToggledHeaderMenu: $ => $.evolve({ headerMenu: !$.model.headerMenu }),
    ClosedMenus: $ => $.evolve({ laneMenu: '', rowMenu: '', headerMenu: false }),
    Selected: ($, { key }) => {
      const item = key === $.model.item ? '' : key
      const follow = followHistory({ ...$.model, item })
      return $.evolve({ item, caret: key, resolving: '', words: '', ...follow.fields }).run(
        workUrl.save({ ...workUrlValues($.model), item }),
        ...follow.commands,
      )
    },
    FocusedRow: ($, { key }) => (key === $.model.caret ? $ : $.evolve({ caret: key })),
    Focused: $ => $,
    Expanded: ($, { stage }) => $.evolve({ laneMenu: '', expanded: $.model.expanded.includes(stage) ? $.model.expanded : [...$.model.expanded, stage] }),
    Collapsed: ($, { stage }) =>
      $.evolve({
        laneMenu: '',
        collapsed: $.model.collapsed.includes(stage) ? $.model.collapsed.filter(each => each !== stage) : [...$.model.collapsed, stage],
      }),
    ToggledFilters: $ => $.evolve({ filtersOpen: !$.model.filtersOpen }),
    ClosedFilters: $ => $.evolve({ filtersOpen: false }),
    ToggledSection: ($, { section }) =>
      $.evolve({
        foldedSections: $.model.foldedSections.includes(section)
          ? $.model.foldedSections.filter(each => each !== section)
          : [...$.model.foldedSections, section],
      }),
    ToggledLaneMenu: ($, { stage }) => $.evolve({ rowMenu: '', laneMenu: $.model.laneMenu === stage ? '' : stage }),
    LaneScrolled: ($, { stage, top }) => $.run(HtmlCommand.measure(laneCardsRef(stage), rect => laneMeasured(stage, top, rect))),
    LaneMeasured: ($, { stage, top, height, width }) => {
      const before = $.model.lanes.find(each => each.stage === stage)
      // A lane of another width wraps its titles again: its cards' measured heights no longer hold.
      const resized = before !== undefined && before.width !== width
      const stale = new Set(resized ? ($.model.board?.rows ?? []).filter(row => row.stage === stage).map(keyOf) : [])
      const cards = $.model.cards.filter(card => !stale.has(card.key))
      const lanes = [...$.model.lanes.filter(each => each.stage !== stage), { stage, top, height, width }]
      return $.evolve({ lanes, cards }).run(...cardMeasures({ ...$.model, cards }, stage, top + height))
    },
    CardMeasured: ($, { key, height }) => $.evolve({ cards: [...$.model.cards.filter(each => each.key !== key), { key, height }] }),
    ShowedLane: ($, { stage }) => $.run(HtmlCommand.scrollIntoView(laneRef(stage), () => WorkMessage.Focused(), { block: 'nearest', inline: 'start' })),
    ToggledRowMenu: ($, { key }) => $.evolve({ laneMenu: '', rowMenu: $.model.rowMenu === key ? '' : key }),
    ClickedCopyLink: $ => $.run(CopyLink.make({})),
    Keyed: ($, { key, row }) => {
      if (key === 'Escape') {
        if ($.model.filtersOpen) return $.evolve({ filtersOpen: false })
        if ($.model.laneMenu !== '') return $.evolve({ laneMenu: '' })
        if ($.model.rowMenu !== '') return $.evolve({ rowMenu: '' })
        if ($.model.headerMenu) return $.evolve({ headerMenu: false })
        if ($.model.resolving !== '') return $.evolve({ resolving: '', words: '' })
        const back = $.model.item
        const closed = $.evolve({ item: '', resolving: '', words: '' }).run(workUrl.save({ ...workUrlValues($.model), item: '' }))
        return back === '' ? closed : closed.run(focusBack($.model, back))
      }
      if (key === 'Enter') {
        if (Joined.foreignRow($.model, row) !== undefined) return $.emit(...openedElsewhere($.model, row))
        const follow = followHistory({ ...$.model, item: row })
        return $.evolve({ item: row, resolving: '', words: '', ...follow.fields }).run(
          workUrl.save({ ...workUrlValues($.model), item: row }),
          ...follow.commands,
        )
      }
      const from = row === '' ? ($.model.caret === '' ? $.model.item : $.model.caret) : row
      const caret = stepped($.model, from, key === 'j' || key === 'ArrowDown' ? 1 : -1)
      if (caret === '') return $
      // An open peek follows the caret (Linear's peek under j/k): the next item opens in its place.
      if ($.model.item === '') return $.evolve({ caret }).run(...KeyboardList.focusRow(rowRef(caret)))
      const follow = followHistory({ ...$.model, item: caret })
      return $.evolve({ caret, item: caret, resolving: '', words: '', ...follow.fields }).run(
        workUrl.save({ ...workUrlValues($.model), item: caret }),
        ...KeyboardList.focusRow(rowRef(caret)),
        ...follow.commands,
      )
    },
    ClosedDetail: $ => {
      const back = $.model.item
      const closed = $.evolve({ item: '', resolving: '', words: '' }).run(workUrl.save({ ...workUrlValues($.model), item: '' }))
      return back === '' ? closed : closed.run(focusBack($.model, back))
    },
    JumpedToDay: ($, { day }) =>
      Number.isFinite(day) && day > 0
        ? $.evolve({ jumpedDay: day, dayInView: day }).run(HtmlCommand.scrollIntoView(dayRef(day), () => WorkMessage.Focused(), { block: 'start' }))
        : $,
    ScrolledToDay: ($, { day }) => (Number.isFinite(day) && day > 0 && day !== $.model.dayInView ? $.evolve({ dayInView: day }) : $),
    ToggledLine: ($, { key }) => $.evolve({ openLine: $.model.openLine === key ? '' : key }),
    OpenedItem: ($, { key }) =>
      $.evolve({ view: 'list', item: key, caret: key, openLine: '' }).run(workUrl.save({ ...workUrlValues($.model), view: 'list', item: key })),
    RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
    // Opening something is the page's; the panel's own title and params are not another plugin's to change.
    ItemAsked: ($, { event }) => (event._tag === 'OpenPanel' || event._tag === 'RunCommand' ? $.emit(event) : $),
    OpenedThread: ($, { threadId, intent }) => {
      const base = { threadId, newTab: true }
      return $.evolve({ rowMenu: '' }).emit(
        intent === 'newTab'
          ? IslandEvents.RunCommand({ command: 'thread.open', input: { ...base, background: true } })
          : intent === 'split'
            ? IslandEvents.OpenPanel({ kind: 'thread', params: { threadId }, beside: true })
            : IslandEvents.RunCommand({ command: 'thread.open', input: base }),
      )
    },
    // The thread opens in front with the task's words in its message box: nothing is sent until the person sends it. One
    // command does both, so a page that has not loaded its commands yet cannot run only half of it.
    StartedThread: ($, { threadId, text }) => $.emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId, newTab: true, draft: text } })),
    LinksChanged: $ => $.run(LoadBoard.make({ window: $.model.window })),
    ClickedCopy: ($, { text, what }) => $.evolve({ rowMenu: '' }).run(CopyValue.make({ text, what })),
    Copied: ($, { what, ok }) => {
      // A transient receipt takes no layout space (owner round D8 item 2): the page's one toast says it, and the list
      // never moves a row down for a line that disappears a few seconds later.
      if (ok) {
        toasts.show({ message: `Copied the ${what}.` })
        return $
      }
      return $.evolve({ notice: `Copy the ${what} by hand: the clipboard is not available here.` })
    },
    ClickedResolve: ($, { state }) => $.evolve({ resolving: state, words: '' }),
    TypedWords: ($, { value }) => $.evolve({ words: value }),
    CancelledResolve: $ => $.evolve({ resolving: '', words: '' }),
    ConfirmedResolve: $ => {
      const row = $.model.board?.rows.find(each => keyOf(each) === $.model.item)
      if (row === undefined || $.model.resolving === '' || $.model.words.trim() === '') return $
      return $.evolve({ busy: true }).run(ResolveAsk.make({ root: row.project, id: row.id, state: $.model.resolving, words: $.model.words.trim() }))
    },
    Resolved: ($, { state }) => {
      toasts.show({ message: state === 'declined' ? 'Declined the ask.' : 'Closed the ask.' })
      return $.evolve({ resolving: '', words: '', notice: '' }).run(LoadBoard.make({ window: $.model.window }))
    },
    HistoryLoaded: ($, { key, entries }) => (key === $.model.historyKey ? $.evolve({ historyState: 'ready', history: entries }) : $),
    HistoryFailed: ($, { key }) => (key === $.model.historyKey ? $.evolve({ historyState: 'failed', history: [] }) : $),
    DraggedRow: ($, { key }) => $.evolve({ drag: DragPreviews.started(key) }),
    DraggedOver: ($, { key, edge }) =>
      droppable($.model, $.model.drag.dragging, key) ? $.evolve({ drag: DragPreviews.pointed($.model.drag, { id: key, edge }) }) : $,
    DragLeft: ($, { key }) => $.evolve({ drag: DragPreviews.left($.model.drag, key) }),
    DragEnded: $ => $.evolve({ drag: DragPreviews.idle }),
    DroppedRow: ($, { key, target, edge }) => {
      const other = Joined.moved($.model, { key, target, edge })
      if (other !== null)
        return $.evolve({ drag: { ...$.model.drag, over: null }, error: '', notice: '', parts: other.parts }).run(
          MoveRow.make({ source: other.source, operation: other.operation, id: other.id, after: other.after }),
        )
      const rows = $.model.board?.rows ?? []
      const moved = rows.find(each => keyOf(each) === key)
      const onto = rows.find(each => keyOf(each) === target)
      if ($.model.board === null || moved === undefined || onto === undefined || !droppable($.model, key, target))
        return $.evolve({ drag: { ...$.model.drag, over: null }, notice: '' })
      return $.evolve({
        drag: { ...$.model.drag, over: null },
        error: '',
        notice: '',
        unmoved: $.model.board,
        board: { ...$.model.board, rows: reordered({ rows, moved, onto, edge }) },
      }).run(MoveItem.make({ root: moved.project, id: moved.id, target: onto.id, edge }))
    },
    Moved: $ => $.evolve({ unmoved: null, moves: $.model.moves + 1 }).run(LoadBoard.make({ window: $.model.window })),
    RowMoved: ($, { source, error }) => $.evolve({ error }).run(LoadRows.make({ source, title: Joined.sourceOf($.model, source)?.title ?? source })),
    SourcesLoaded: ($, { sources }) => {
      const next = readSources($.model, sources)
      return $.evolve(next.fields).run(...next.commands)
    },
    SourcesFailed: ($, { message }) => $.evolve({ sourcesRead: true, sourcesError: message }),
    SourcesMoved: $ => $.run(LoadSources.make({})),
    SourceMoved: ($, { id }) => {
      const source = $.model.sources.find(each => each.id === id)
      if (source === undefined) return $
      return $.evolve({ reading: [...$.model.reading.filter(each => each !== id), id] }).run(LoadRows.make({ source: id, title: source.title }))
    },
    RowsLoaded: ($, { source, read, now }) =>
      $.model.sources.some(each => each.id === source)
        ? $.evolve({
            parts: Joined.received($.model.parts, { source, at: now, read }),
            reading: $.model.reading.filter(each => each !== source),
            now: Math.max($.model.now, now),
          })
        : $,
    OpenedRow: ($, { key }) => $.evolve({ caret: key, rowMenu: '' }).emit(...openedElsewhere($.model, key)),
    FoldedState: ($, { state, open }) => $.evolve({ folds: [...$.model.folds.filter(fold => fold.state !== state), { state, open }] }),
    ShowedState: ($, { state }) => $.evolve({ shownAll: [...$.model.shownAll.filter(each => each !== state), state] }),
    MoveFailed: ($, { message }) =>
      // The reason stays in the notice: the reload that follows does not clear it; the next drop or Refresh does.
      $.evolve({ board: $.model.unmoved ?? $.model.board, unmoved: null, notice: message }).run(LoadBoard.make({ window: $.model.window })),
  },
  view: (h, model) => {
    const pages = pageSlots.ordered('workstream.pages', { project: model.project })
    const page = pages.find(each => each.id === model.page)
    if (page !== undefined) return subPageView(h, model, page)
    const shown = joins(model) ? Joined.read(model, kept(model)).rows.length : kept(model).length
    const counted = joins(model) ? model.board !== null || model.parts.length > 0 : model.board !== null && model.sourcesRead
    // The subtitle names the plan most of the panel's rows share, so a filter never rewrites it (council round 13).
    const shared = model.view === 'changelog' || joins(model) ? null : majoritySource(model.board?.rows ?? [])
    // The phone header's menu is drawn at the page's own level, not beside its button: a popup mounted inside the
    // header's relative box anchors against it and lands at the page's corner.
    const headerMenu = !model.headerMenu
      ? []
      : [
          workMenu(h, {
            triggerId: domId(model, 'work-header-more'),
            popupId: 'work-header-menu',
            label: 'Workstreams',
            mark: ['data-work-header-menu', ''],
            items: [
              {
                value: 'refresh',
                label: model.busy && model.loaded ? 'Reading…' : 'Refresh',
                onPress: WorkMessage.ClickedRefresh(),
                disabled: model.busy,
              },
            ],
          }),
        ]
    return h.section
      .attr('id', domId(model, 'work-panel'))
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy))
      .class(`${panelClasses.page} ${styles.fill}`)
      .on('keydown', panelKeys(model), { preventDefault: true })
      .children(
        h.div.class(`${styles.headerFrame} ${model.item === '' ? '' : styles.hideOnPhone}`).children(
          PanelParts.header(h, {
            title: 'Workstreams',
            count: counted && model.view !== 'changelog' ? shown : undefined,
            // The plan most rows share is named here once, instead of on every row (council round 6).
            subtitle:
              [shared, model.board?.checkedAt === undefined ? undefined : 'Checked ' + new Date(model.board.checkedAt).toLocaleTimeString()]
                .filter(Boolean)
                .join(' · ') || undefined,
            actions: [
              ...(model.view === 'changelog' && (model.board?.changelog.length ?? 0) > 0
                ? [
                    Button(h, {
                      props: { type: 'button' },
                      onPress: WorkMessage.ClickedCopy({
                        text: changelogMarkdown(model.board ?? { changelog: [], projects: [] }, model.project),
                        what: 'changelog',
                      }),
                    })
                      .attr('data-work-action', 'copy-changelog')
                      .class(buttonClasses.secondarySm)
                      .children('Copy as Markdown'),
                  ]
                : []),
              ...pages.map(each => pageEntry(h, model, each)),
              h.span.class(styles.hideOnPhone).children(refreshButton(h, model)),
              // A phone's header keeps its one line: Refresh is a verb, not a filter, so it waits in the header's `…`.
              h.span.class(styles.phoneOnly).children(
                MenuTrigger(h, {
                  element: h.button
                    .attr('type', 'button')
                    .attr('id', domId(model, 'work-header-more'))
                    .attr('data-work-header-more', '')
                    .attr('aria-label', 'More')
                    .class(buttonClasses.iconSm),
                  props: { open: model.headerMenu, popupId: 'work-header-menu' },
                  onPress: WorkMessage.ToggledHeaderMenu(),
                }).children(h.span.attr('aria-hidden', 'true').class(iconMasks.dots)),
              ),
            ],
          }),
        ),
        ...headerMenu,
        // A phone's peek takes the body: the filters step aside so the item has the screen.
        h.div.class(model.item === '' ? '' : styles.hideOnPhone).children(toolbarView(h, model)),
        model.notice === '' ? [] : h.p.attr('role', 'status').attr('data-work-notice', '').class(panelClasses.notice).children(model.notice),
        model.error !== '' && model.board !== null ? h.p.attr('role', 'alert').class(panelClasses.notice).children(model.error) : [],
        model.sourcesError !== '' && !joins(model)
          ? h.p
              .attr('role', 'status')
              .attr('data-work-sources-failed', '')
              .class(panelClasses.notice)
              .children(`Could not read which plugins add rows. ${model.sourcesError} Refresh tries again.`)
          : [],
        model.committing.length + model.lastKnown.length > 0
          ? h.div
              .attr('data-work-refresh', '')
              .class(`${styles.refreshNotes} ${model.item === '' ? '' : styles.hideOnPhone}`)
              .children(notesList(h, commitNotes(model)))
          : [],
        bodyView(h, model),
      )
  },
  subscriptions: ({ model }) => [
    // A reconnect counts as a change: what moved during the cut is read again.
    Subscription.make('boardChanges', changeSignals({ watch: [workstreamBoardChanges.id] }).pipe(Stream.map(() => WorkMessage.BoardChanged()))),
    Subscription.make('workUrl', workUrl.changes.pipe(Stream.map(values => WorkMessage.ReadUrl({ values })))),
    Subscription.make('registry', registryVersions.pipe(Stream.map(version => WorkMessage.RegistryChanged({ version })))),
    // A plugin turned on or off adds or takes its source; each source says itself when its rows changed.
    Subscription.make('work-sources', changeSignals({ reloads: true }).pipe(Stream.map(() => WorkMessage.SourcesMoved()))),
    ...model.sources.flatMap(({ id, watch }) =>
      watch === null
        ? []
        : [
            Subscription.make(`work-source-${id}`, [id, watch] as const, ([source, operation]) =>
              changeSignals({ watch: [operation] }).pipe(Stream.map(() => WorkMessage.SourceMoved({ id: source }))),
            ),
          ],
    ),
  ],
})

const workUrlValues = (model: WorkModel): WorkUrl => ({
  view: model.view,
  q: model.q,
  stage: model.stage,
  project: model.project,
  kind: model.kind,
  needs: model.needs,
  thread: model.thread,
  item: model.item,
  window: model.window,
  revs: model.revs,
  state: model.state,
  source: model.source,
  page: model.page,
})

/** The panel's pure reads of a board, for its tests: the rows the filters keep, their order, the changelog by day and the sheet's parts. */
export class WorkRows {
  static readonly kindOptions = kindOptions
  static readonly visible = visible
  static readonly drawnOrder = drawnOrder
  static readonly changelogDays = changelogDays
  static readonly changelogMarkdown = changelogMarkdown
  static readonly majoritySource = majoritySource
  static readonly sheetNote = sheetNote
  static readonly sheetFacts = sheetFacts
  static readonly relatedOf = relatedOf
  static readonly placeOf = placeOf
  static readonly sourceShort = sourceShort
  static readonly laneHidden = laneHidden
}

export const WorkEvents = IslandEvents

export const Work = WorkNoDeps.pipe(
  Component.provide(
    [
      ReadOpening.layer,
      LoadBoard.layer,
      LoadCommits.layer,
      LoadSources.layer,
      LoadRows.layer,
      MoveRow.layer,
      LoadHistory.layer,
      ResolveAsk.layer,
      MoveItem.layer,
      CopyValue.layer,
      CopyLink.layer,
    ],
    {
      local: true,
    },
  ),
)

export default { component: Work, events: WorkEvents } satisfies IslandModule
