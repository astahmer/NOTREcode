import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { Pending, PickedFile } from '@notrecode/threads/web/attachments'
import { ProjectPicker, projectName, projectNames } from '@notrecode/threads/project-picker'
import { Html, HtmlCommand, HtmlFiles } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { boardLane } from '@notrecode/web-plugin/board-lane'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { composerDrafted, PluginComposer } from '@notrecode/web-plugin/composer'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { watchOf } from '@notrecode/web-plugin/followed-watch'
import { KernelClient } from '@notrecode/web-plugin/client'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { classes, inlineError, phoneTargets, srOnly, truncate } from '@notrecode/web-plugin/design'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Menu, type MenuParts } from '@notrecode/web-plugin/menu'
import { InlineMarkdown, markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose as markdownProse } from '@notrecode/web-plugin/markdown-blocks'
import { meterBar } from '@notrecode/web-plugin/meter-bar'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { toasts } from '@notrecode/web-plugin/toast'
import { PanelUrl, type PanelUrlValues } from '@notrecode/web-plugin/url-state'
import { pageScope, scopedProject } from '@notrecode/web-plugin/scoped-project'
import { ThreadModelRoute } from '@notrecode/agent-loop/contracts'
import { Clock, Context, Effect, Layer, Option, Queue, Record, Schema, Stream } from 'effect'
import { BoardView, BoardViews, type Group } from '../board-view.ts'
import { Capture } from '../capture.ts'
import {
  backlogCapture,
  backlogComment,
  backlogRemove,
  backlogGet,
  backlogList,
  backlogMove,
  backlogReconcile,
  backlogRestore,
  backlogSuggestTitle,
  backlogTitling,
  backlogReorder,
  backlogStart,
  backlogStartSelection,
  backlogTriage,
  backlogUpdate,
  backlogWatch,
  Column,
  type ColumnCategory,
  HistoryLayout,
  Item,
  ItemDetail,
  ItemInvalid,
  Priority,
  type StartSelection,
  TriageEntry,
} from '../contracts.ts'
import { ItemVersions } from '../changes.ts'
import { Glyphs } from './glyphs.ts'
import { ItemHistory } from './history.ts'
import { StartRoute } from './start-route.ts'
import { itemThreadClick } from './thread-link.ts'
import { BoardWords } from './words.ts'

/**
 * The kanban board (`ui-metadata.ts` `boardPanel`), an Effect UI island the page loads from this plugin's `./ui/board`
 * export, built after Linear's issue views (plugins/backlog/README.md): a board, a list or dshfiles' feed of the same
 * items, grouped by status, priority, assignee, label or parent, ordered by hand or by a property, with every option in
 * the URL. Keyboard first: j/k and arrows move the caret, x picks, Shift extends, s/p/a/l/Shift+E/Shift+D set a property
 * on the picked items, Space peeks. A drag between groups writes what the target group means; within a group it writes
 * the shared manual order. The item peek holds links, spend, comments and activity, and `backlog.watch` reads the board
 * again on every change.
 */

/** The panel kind, which is also the namespace of the board's URL parameters (`?p.backlog.board.group=priority`). */
export const boardKind = 'backlog.board'

/**
 * Every display option and filter is this panel's URL state (`p.backlog.board.<panel>.group`), so a shared link opens
 * the same view of the board and two boards keep their own. `''` is a parameter the address bar leaves out.
 */
export const boardUrl = PanelUrl.make({
  plugin: boardKind,
  fields: Object.fromEntries([...BoardViews.paramNames, 'history'].map(name => [name, Schema.String])),
  defaults: Object.fromEntries([...BoardViews.paramNames, 'history'].map(name => [name, ''])),
})

/** The layout of an item's history a person picked: '' while the `historyLayout` setting decides. */
const HistoryPick = Schema.Literals(['', ...HistoryLayout.literals])
type HistoryPick = typeof HistoryPick.Type

/** The last pick on this browser, which a panel whose link names none opens with. */
const lastHistoryPick = deviceStore('notrecode.backlog.historyLayout', HistoryPick, '')

const isHistoryPick = Schema.is(HistoryPick)

const historyFromUrl = (values: PanelUrlValues<typeof boardUrl.fields>): HistoryPick => (isHistoryPick(values.history) ? values.history : '')

/** Keeps the pick for the panels opened after this one. */
export const RememberHistoryPick = Command.make('backlog-island/RememberHistoryPick', { args: { pick: HistoryPick } }, ({ pick }) =>
  Effect.sync(() => {
    lastHistoryPick.write(pick)
    return Component.noop
  }),
)

/** The view the address bar names; a value this build does not know opens the default. */
export const viewFromUrl = (values: PanelUrlValues<typeof boardUrl.fields>): BoardView => BoardViews.fromParams(Record.filter(values, value => value !== ''))

/** A property menu: what the next pick sets on the picked items (or the caret's item). */
const MenuKind = Schema.Literals(['status', 'priority', 'assignee', 'labels', 'estimate', 'due'])
type MenuKind = typeof MenuKind.Type

/** One field write, the payload a property menu, a shortcut or a drop sends. */
const Change = Schema.Union([
  Schema.TaggedStruct('Move', { status: Schema.String }),
  Schema.TaggedStruct('Priority', { priority: Priority }),
  Schema.TaggedStruct('Assignee', { assignee: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Labels', { tags: Schema.Array(Schema.String) }),
  Schema.TaggedStruct('Parent', { parent: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Estimate', { estimate: Schema.NullOr(Schema.Number) }),
  Schema.TaggedStruct('Due', { dueOn: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Title', { title: Schema.NonEmptyString }),
  Schema.TaggedStruct('Project', { project: Schema.NullOr(Schema.String) }),
])
type Change = typeof Change.Type

const ItemWrite = Schema.Struct({ id: Schema.String, change: Change })
type ItemWrite = typeof ItemWrite.Type

export const BacklogMessage = UiSchema.TaggedEnum({
  /** `item`: the card the panel was opened on (its `item` param), whose sheet the first read opens. */
  Loaded: {
    columns: Schema.Array(Column),
    items: Schema.Array(Item),
    item: Schema.optionalKey(Schema.String),
    /** The column the panel was opened to add to (the palette's Add to backlog): its composer opens on the first read. */
    capture: Schema.optionalKey(Schema.String),
    /** The project the panel was opened on (its `project` param), which the first read filters by. */
    project: Schema.optionalKey(Schema.String),
    /** Someone opened the panel on that project just now, so it wins over the one the address bar names. */
    asked: Schema.optionalKey(Schema.Boolean),
    at: Schema.optionalKey(Schema.Number),
    /** Whether `titleRoutes` names a model, so the item menu's Generate title can answer. */
    titling: Schema.optionalKey(Schema.Boolean),
    /** The `historyLayout` setting. */
    historyLayout: Schema.optionalKey(HistoryLayout),
    /** The live read's answer, not a write's: it says nothing about a write, its error or the composer that sent it. */
    live: Schema.optionalKey(Schema.Boolean),
  },
  Failed: { message: Schema.String },
  /** Why the live read failed. */
  ReadFailed: { message: Schema.String },
  Selected: { id: Schema.String },
  /** The open item's page: the item before (-1) or after (1) it in the view. */
  Stepped: { by: Schema.Literals([-1, 1]) },
  /** An open peek becomes the item's page (its expand button, Enter). */
  Expanded: {},
  /** The `+` of a composer: its list of every command and skill opens (`menuId`, the list's host). */
  Browsed: { menuId: Schema.String },
  ClosedSheet: {},
  LoadedDetail: { detail: ItemDetail, pictures: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) },
  /** A `Restore` beside one changed field (`change`: the activity row, `field`: which of its fields to put back). */
  RestoreAsked: { change: Schema.String, field: Schema.String },
  /** The earlier value went back as a new edit: the board and the open item read again, and the status line says so. */
  Restored: { field: Schema.String, from: Schema.NullOr(Schema.String), to: Schema.NullOr(Schema.String) },
  PickPicture: {},
  PickedPicture: { id: Schema.String, files: Schema.Array(PickedFile) },
  PictureRead: { id: Schema.String, picture: Pending },
  DropPicture: {},
  Moved: { id: Schema.String, status: Schema.String },
  /** A card picked up: it carries the picked items when it is one of them, else itself; `from` is its group. */
  Dragged: { id: Schema.String, from: Schema.String },
  /** The drag ended: `completed` is false when the browser cancelled it, so the card is no longer carried. */
  Dropped: { completed: Schema.Boolean },
  /** A drop on a group (`before` is '' at its end) or on a card (`before` is that card, or the one after it). */
  DroppedOn: { group: Schema.String, before: Schema.String },
  CommentDrafted: { value: Schema.String },
  Commented: {},
  /** Start agent: the item's sheet asks what runs (`start-route.ts`) before anything starts. */
  /** A double-click (or F2) on the open item's title: the title becomes its own field (DSH, Linear). */
  RetitleBegan: {},
  RetitleTyped: { value: Schema.String },
  /** Enter or a click away saves the title; an empty one keeps the field open. */
  RetitleCommitted: {},
  /** Escape: the title reads as it did, and the item stays open. */
  RetitleCancelled: {},
  /** The open item's own menu (its ⋯ in the header): Rename and Generate title. */
  ItemMenuToggled: { open: Schema.Boolean },
  /** Generate title: the configured title routes suggest one, which opens in the rename field to keep or edit. */
  TitleAsked: {},
  TitleSuggested: { id: Schema.String, title: Schema.String },
  ThreadCreated: { id: Schema.String, threadId: Schema.String, open: Schema.Boolean },
  OpenThread: { threadId: Schema.String },
  Started: { id: Schema.String },
  StartChose: { route: ThreadModelRoute },
  StartCancelled: {},
  /** The Start agent's picker asks the page for something (a Settings section, new threads' route saved). */
  StartPageAsked: { event: IslandEvents },
  /** Start on the picks: the bar's two choices, one thread for each item (`each`) or one for all of them (`one`). */
  StartPickedOpened: { mode: Schema.Literals(['each', 'one']) },
  StartPickedCancelled: {},
  /** The one-thread start's project, picked in its sheet (`''` clears it). */
  StartPickedProject: { project: Schema.String },
  StartPickedChose: { route: ThreadModelRoute },
  /** What the picks started: the items started, the ones that did not stay picked, and the line that says so. */
  PickedStarted: { started: Schema.Array(Schema.String), failed: Schema.Array(Schema.String) },
  Reconciled: {},
  /** The display options or a filter changed: the whole next view, written to the URL. */
  Viewed: { view: BoardView },
  /** The view the address bar named as the panel opened: it may answer after the person already picked one. */
  UrlViewOpened: { view: BoardView, history: HistoryPick },
  /** Back or Forward moved the address bar under the panel. */
  UrlViewChanged: { view: BoardView, history: HistoryPick },
  /** The icon beside History: this panel's layout, which the next panels open with too. */
  HistoryLayoutPicked: { layout: HistoryLayout },
  AcceptConfirmed: {},
  AcceptCancelled: {},
  Refresh: {},
  /** `c`, New or a group's `+`: focus the dock and optionally choose a column. */
  CaptureOpened: { status: Schema.String },
  CaptureClosed: {},
  /** A group's chevron: it folds to its header and count, or opens again (Linear's hidden columns). */
  GroupToggled: { key: Schema.String },
  /** A card's `…`: the item is picked, so the floating bar offers its properties. */
  CardMenu: { id: Schema.String },
  /** A card's own menu, asked for by a right click at `x`,`y`, by the keyboard's menu key, or by a finger `held` on it. */
  CardMenuOpened: { id: Schema.String, x: Schema.Number, y: Schema.Number, held: Schema.Boolean },
  /** An item with several threads lists them all, from the `+n` beside its newest. */
  ThreadsMenuOpened: { id: Schema.String },
  CardMenuPicked: { value: Schema.String },
  CardMenuClosed: {},
  /** What triage would do with the inbox (`backlog.triage` preview): the feed draws each as a suggestion. */
  Suggested: { entries: Schema.Array(TriageEntry) },
  /** A suggestion answered: accept applies it, dismiss turns it down until the item changes. */
  SuggestionAnswered: { id: Schema.String, accept: Schema.Boolean },
  OverflowToggled: { open: Schema.Boolean },
  FiltersCleared: {},
  /** The open item's Project property picked a folder (`''` takes it out of its project). */
  ItemProjectChose: { id: Schema.String, project: Schema.String },
  LayoutPicked: { layout: Schema.Literals(BoardViews.layouts) },
  LayoutHints: { held: Schema.Boolean },
  /** A key on the board, its modifiers, whether it was typed into a field, and the card it was pressed on ('' elsewhere). */
  Keyed: { key: Schema.String, shift: Schema.Boolean, mod: Schema.Boolean, alt: Schema.Boolean, editable: Schema.Boolean, at: Schema.String },
  /** A click on a card: Shift extends the pick to it, Cmd/Ctrl toggles it, a plain click opens its page. */
  Clicked: { id: Schema.String, shift: Schema.Boolean, mod: Schema.Boolean },
  Picked: { id: Schema.String },
  ClearedPicks: {},
  DeletePicked: {},
  DeleteCancelled: {},
  Deleted: { removed: Schema.Array(Schema.String), failed: Schema.Array(Schema.String), report: Schema.String },
  MenuOpened: { kind: MenuKind },
  MenuClosed: {},
  MenuTyped: { value: Schema.String },
  /** A menu option: a status, a priority, or what the menu's field holds ('' for its typed text). */
  MenuChose: { value: Schema.String },
  DisplayToggled: {},
  Focused: {},
  /** The feed's capture box: a brain dump drafted, then sent to `backlog.capture`. */
  DumpDrafted: { value: Schema.String },
  /** The composer's project chip picked a project (`''` clears it): the items captured next belong to it. */
  CaptureProjectChose: { project: Schema.String },
  Dumped: {},
  RestoreDraft: {},
  CaptureRefused: { text: Schema.String, message: Schema.String },
})
export type BacklogMessage = typeof BacklogMessage.Type

/** The type a dragged card carries, so a group accepts the board's own drags only. */
const dragType = 'application/x-notrecode-backlog'

type BacklogReply = typeof BacklogMessage.Type

const Configured = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) })
const decodeHistoryLayout = Schema.decodeUnknownOption(HistoryLayout)

/** The board read: the columns, the items, when, whether a title can be generated, and how a history lays out. */
const readBoard = (client: Context.Service.Shape<typeof KernelClient>) =>
  Effect.all([
    client.invoke(backlogList, {}),
    Clock.currentTimeMillis,
    client.invoke(backlogTitling, {}).pipe(
      Effect.map(titling => titling.configured),
      Effect.orElseSucceed(() => false),
    ),
    // Read by id, so the board needs no dependency on the config plugin; a server without it keeps the default.
    client.invokeById('config.get', { key: 'backlog.historyLayout' }, { readOnly: true }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Configured)),
      Effect.map(found => Option.getOrElse(decodeHistoryLayout(found.settings[0]?.value), (): HistoryLayout => 'reader')),
      Effect.orElseSucceed((): HistoryLayout => 'reader'),
    ),
  ]).pipe(Effect.map(([board, at, titling, historyLayout]) => ({ columns: board.columns, items: board.items, at, titling, historyLayout })))

/** One write, then the board again (the sheet reloads from the watch); a write failure names its reason. */
const writeThenLoad =
  (client: Context.Service.Shape<typeof KernelClient>) =>
  <A, E>(write: Effect.Effect<A, E>): Effect.Effect<BacklogReply> =>
    write.pipe(
      Effect.andThen(readBoard(client)),
      Effect.map((board): BacklogReply => BacklogMessage.Loaded(board)),
      Effect.catch(error => Effect.succeed<BacklogReply>(BacklogMessage.Failed({ message: describeError(error) }))),
    )

/** Whom an assignee name names: `agent:` ids are agents, anything else a person. */
const principalOf = (id: string) => ({ id, kind: id.startsWith('agent:') ? 'agent' : 'human' })

/** One change as the operation that makes it: a status is a move, every other field an update. */
const changeOne = (client: Context.Service.Shape<typeof KernelClient>, write: ItemWrite) => {
  const change = write.change
  const id = write.id
  if (change._tag === 'Move') return client.invoke(backlogMove, { id, status: change.status })
  if (change._tag === 'Priority') return client.invoke(backlogUpdate, { id, priority: change.priority })
  if (change._tag === 'Assignee') return client.invoke(backlogUpdate, { id, assignee: change.assignee === null ? null : principalOf(change.assignee) })
  if (change._tag === 'Labels') return client.invoke(backlogUpdate, { id, tags: change.tags })
  if (change._tag === 'Parent') return client.invoke(backlogUpdate, { id, parent: change.parent })
  if (change._tag === 'Estimate') return client.invoke(backlogUpdate, { id, estimate: change.estimate })
  if (change._tag === 'Title') return client.invoke(backlogUpdate, { id, title: change.title })
  if (change._tag === 'Project') return client.invoke(backlogUpdate, { id, project: change.project })
  return client.invoke(backlogUpdate, { id, dueOn: change.dueOn })
}

/** The board kept up to date: runs, reviews and syncs move items on the server, and the watch says so. */
const boardRead = () =>
  LiveRead.follow({
    changes: changeEvents({ watch: [watchOf(backlogWatch, { about: change => change._tag === 'Changed' })], reloads: true }),
    read: Effect.gen(function* () {
      const params = yield* IslandParams
      const instance = yield* Effect.serviceOption(IslandInstance)
      const client = yield* KernelClient
      const board = yield* readBoard(client)

      return BacklogMessage.Loaded({
        ...board,
        live: true,
        ...(params.item === undefined || params.item === '' ? {} : { item: params.item }),
        ...(params.capture === undefined || params.capture === '' ? {} : { capture: params.capture }),
        ...(params.project === undefined || params.project === ''
          ? {}
          : { project: params.project, asked: Option.isSome(instance) && (instance.value.asked?.() ?? false) }),
      })
    }),
    failed: error => BacklogMessage.ReadFailed({ message: describeError(error) }),
  })

export class LoadItem extends Command.Service<LoadItem>()('backlog-island/LoadItem', {
  args: { id: Schema.String },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(backlogGet, { id }).pipe(
          Effect.flatMap(detail =>
            Effect.gen(function* () {
              const pictures: Record<string, string> = {}
              for (const comment of detail.comments) {
                if (!comment.image) continue
                const io = yield* attachmentIO()
                pictures[comment.id] = yield* io.loadImage(client, { uri: comment.image, threadId: '', size: 'full' }).pipe(Effect.orElseSucceed(() => ''))
              }

              return BacklogMessage.LoadedDetail({ detail, pictures })
            }),
          ),
          Effect.catch(error => Effect.succeed<BacklogReply>(BacklogMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Done while a review waits asks a person first, in the page dialog: their yes accepts that review with the move. */
export class AskAccept extends Command.Service<AskAccept>()('backlog-island/AskAccept', {
  args: { id: Schema.String, title: Schema.String },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, title }: { readonly id: string; readonly title: string }) =>
        askPerson<typeof BacklogMessage.Type>(dialogs, {
          plugin: 'backlog',
          title: 'Accept the review and move to done?',
          body: `b:${id}${title === '' ? '' : ` ${title}`}: its review is accepted with the move.`,
          confirmLabel: 'Accept and move',
          tone: 'primary',
          yes: BacklogMessage.AcceptConfirmed(),
          no: BacklogMessage.AcceptCancelled(),
          busy: message => BacklogMessage.Failed({ message }),
        })
    }),
  )
}

export class DeleteItems extends Command.Service<DeleteItems>()('backlog-island/DeleteItems', {
  args: { ids: Schema.NonEmptyArray(Schema.String), body: Schema.String },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog
      const client = yield* KernelClient

      return ({ ids, body }: { readonly ids: readonly [string, ...string[]]; readonly body: string }) =>
        Effect.gen(function* () {
          const decision = yield* askPerson(dialogs, {
            plugin: 'backlog',
            title: `Delete ${ids.length} item${ids.length === 1 ? '' : 's'} permanently?`,
            body,
            confirmLabel: 'Delete permanently',
            tone: 'danger',
            yes: 'yes',
            no: 'no',
            busy: message => message,
          })
          if (decision === 'no') return BacklogMessage.DeleteCancelled()
          if (decision !== 'yes') return BacklogMessage.Failed({ message: decision })
          const { results } = yield* client.invoke(backlogRemove, { ids, confirm: true })

          return BacklogMessage.Deleted({
            removed: results.filter(row => row.status === 'removed').map(row => row.id),
            failed: results.filter(row => row.status === 'failed').map(row => row.id),
            report: results.map(row => `b:${row.id} ${row.status} — ${row.message}`).join(' · '),
          })
        }).pipe(Effect.catch(error => Effect.succeed(BacklogMessage.Failed({ message: describeError(error) }))))
    }),
  )
}

export class MoveItem extends Command.Service<MoveItem>()('backlog-island/MoveItem', {
  args: { id: Schema.String, status: Schema.String, acceptReview: Schema.Boolean },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, status, acceptReview }: { readonly id: string; readonly status: string; readonly acceptReview: boolean }) =>
        writeThenLoad(client)(client.invoke(backlogMove, acceptReview ? { id, status, acceptReview } : { id, status }))
    }),
  )
}

/**
 * One field of one earlier version, put back (plans/work/backlog-versions.md): `backlog.restore` writes it as a new edit,
 * so the board and the open item read again and the change shows as the newest version.
 */
export class RestoreChange extends Command.Service<RestoreChange>()('backlog-island/RestoreChange', {
  args: { id: Schema.String, change: Schema.String, field: Schema.String },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, change, field }: { readonly id: string; readonly change: string; readonly field: string }) =>
        client.invoke(backlogRestore, { id, change, field, apply: true }).pipe(
          Effect.map(result => BacklogMessage.Restored({ field: result.field, from: result.from, to: result.to })),
          Effect.catch(error => Effect.succeed<BacklogReply>(BacklogMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const attachmentIO = () => Effect.promise(() => import('@notrecode/threads/web/attachment-io'))

export class ReadPicture extends Command.Service<ReadPicture>()('backlog-island/ReadPicture', {
  args: { id: Schema.String, file: PickedFile },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, file }: { readonly id: string; readonly file: globalThis.File }) =>
        Effect.gen(function* () {
          if (!file.type.startsWith('image/')) return BacklogMessage.Failed({ message: 'Choose an image file.' })
          const io = yield* attachmentIO()
          const read = yield* io.readFiles(client, [file], { deferUpload: true })
          const picture = read.items[0]

          return picture
            ? BacklogMessage.PictureRead({ id, picture })
            : BacklogMessage.Failed({ message: `Could not read ${file.name}. Choose a readable image under ${read.limit} bytes.` })
        }).pipe(Effect.catch(error => Effect.succeed(BacklogMessage.Failed({ message: describeError(error) }))))
    }),
  )
}

export class CommentItem extends Command.Service<CommentItem>()('backlog-island/CommentItem', {
  args: { id: Schema.String, body: Schema.String, picture: Schema.optionalKey(Pending) },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, body, picture }: { readonly id: string; readonly body: string; readonly picture?: Pending }) =>
        writeThenLoad(client)(
          Effect.gen(function* () {
            if (!picture) return yield* client.invoke(backlogComment, { id, body })
            const io = yield* attachmentIO()
            const [part] = yield* io.uploadAttachments(client, { threadId: '', correlationId: '', files: [picture] })
            if (!part) return yield* new ItemInvalid({ message: 'Picture upload failed', hint: 'Choose a picture and try again.' })
            return yield* client.invoke(backlogComment, { id, body, image: part.uri })
          }),
        )
    }),
  )
}

export class StartItem extends Command.Service<StartItem>()('backlog-island/StartItem', {
  args: { id: Schema.String, route: ThreadModelRoute },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, route }: { readonly id: string; readonly route: ThreadModelRoute }) =>
        client.invoke(backlogStart, { id, route }).pipe(
          Effect.map(({ threadId, openThreadOnStart }) => BacklogMessage.ThreadCreated({ id, threadId, open: openThreadOnStart === true })),
          Effect.catch(error => Effect.succeed(BacklogMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * What the picks started, in one line: how many threads, then each item that did not start and what to do about it. It
 * shows as the page's notice, never as a line in the board, so starting moves nothing in the panel (owner, #180).
 */
const startedLine = (started: StartSelection) => {
  const count = started.started.length
  const head =
    started.mode === 'one' ? `Started one thread for ${count} ${count === 1 ? 'item' : 'items'}.` : `Started ${count} ${count === 1 ? 'thread' : 'threads'}.`
  return [head, ...started.failed.map(entry => `b:${entry.id} did not start: ${entry.message} — ${entry.hint}`)].join(' ')
}

/**
 * Start on the picks (`backlog.startSelection`): one thread for each item, or one for all of them, on the one route the
 * sheet picked. The operation owns the rule, the claims and the refusals; the board only says what started and what did
 * not, and keeps the items that did not start picked so they can start on their own.
 */
export class StartPicked extends Command.Service<StartPicked>()('backlog-island/StartPicked', {
  args: {
    ids: Schema.Array(Schema.String),
    mode: Schema.Literals(['each', 'one']),
    project: Schema.String,
    route: ThreadModelRoute,
  },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        ids,
        mode,
        project,
        route,
      }: {
        readonly ids: ReadonlyArray<string>
        readonly mode: 'each' | 'one'
        readonly project: string
        readonly route: ThreadModelRoute
      }) =>
        Effect.gen(function* () {
          const [first, ...rest] = ids
          // Nothing picked starts nothing: the bar keeps Start off, and this is the guard behind it.
          if (first === undefined) return BacklogMessage.Failed({ message: 'pick the items to start' })
          return yield* client.invoke(backlogStartSelection, { ids: [first, ...rest], mode, route, ...(project === '' ? {} : { project }) }).pipe(
            Effect.tap(started => Effect.sync(() => toasts.show({ message: startedLine(started) }))),
            Effect.map(started => BacklogMessage.PickedStarted({ started: started.started, failed: started.failed.map(entry => entry.id) })),
            Effect.catch(error => Effect.succeed(BacklogMessage.Failed({ message: describeError(error) }))),
          )
        })
    }),
  )
}

/** Generate title: one suggestion along the owner's title routes; it renames nothing until the person keeps it. */
export class SuggestTitle extends Command.Service<SuggestTitle>()('backlog-island/SuggestTitle', {
  args: { id: Schema.String },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(backlogSuggestTitle, { id }).pipe(
          Effect.map(suggested => BacklogMessage.TitleSuggested({ id, title: suggested.title })),
          Effect.catch(error => Effect.succeed<BacklogReply>(BacklogMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

export class ReconcileBoard extends Command.Service<ReconcileBoard>()('backlog-island/ReconcileBoard', {
  args: {},
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => writeThenLoad(client)(client.invoke(backlogReconcile, {}))
    }),
  )
}

/**
 * Field writes on several items, then the manual order when a drop placed them, then the board again: what a property
 * menu, a shortcut on a pick, or a drop sends. The writes run one after another, so a refusal names the item it stopped at.
 */
export class WriteItems extends Command.Service<WriteItems>()('backlog-island/WriteItems', {
  args: { writes: Schema.Array(ItemWrite), reorder: Schema.NullOr(Schema.Struct({ ids: Schema.Array(Schema.String), after: Schema.NullOr(Schema.String) })) },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: {
        readonly writes: ReadonlyArray<ItemWrite>
        readonly reorder: { readonly ids: ReadonlyArray<string>; readonly after: string | null } | null
      }) =>
        writeThenLoad(client)(
          Effect.gen(function* () {
            yield* Effect.forEach(args.writes, write => changeOne(client, write), { discard: true })
            if (args.reorder !== null) yield* client.invoke(backlogReorder, { ids: args.reorder.ids, after: args.reorder.after })
          }),
        )
    }),
  )
}

/**
 * A brain dump (`backlog.capture`): one item per list entry, in `status` ('' for the inbox), in `project` ('' for none),
 * triaged when the board says so.
 */
export class CaptureItems extends Command.Service<CaptureItems>()('backlog-island/CaptureItems', {
  args: { text: Schema.String, status: Schema.String, project: Schema.String },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ text, status, project }: { readonly text: string; readonly status: string; readonly project: string }) =>
        client.invoke(backlogCapture, { text, ...(status === '' ? {} : { status }), ...(project === '' ? {} : { project }) }).pipe(
          Effect.matchEffect({
            onFailure: error => Effect.succeed(BacklogMessage.CaptureRefused({ text, message: describeError(error) })),
            onSuccess: () => writeThenLoad(client)(Effect.void),
          }),
        )
    }),
  )
}

/** What triage would do with the inbox, by its rules alone: free, and nothing is written. */
export class SuggestTriage extends Command.Service<SuggestTriage>()('backlog-island/SuggestTriage', {
  args: {},
  success: BacklogMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(backlogTriage, { mode: 'preview' }).pipe(
          Effect.map(entries => BacklogMessage.Suggested({ entries })),
          // A preview that fails only hides the suggestions: the feed itself still draws.
          Effect.catch(() => Effect.succeed<BacklogReply>(BacklogMessage.Suggested({ entries: [] }))),
        )
    }),
  )
}

/** A suggestion's answer: `apply` makes the move or the flag, `dismiss` records the refusal; then the board again. */
export class AnswerTriage extends Command.Service<AnswerTriage>()('backlog-island/AnswerTriage', {
  args: { id: Schema.String, mode: Schema.Literals(['apply', 'dismiss']) },
  success: BacklogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, mode }: { readonly id: string; readonly mode: 'apply' | 'dismiss' }) =>
        writeThenLoad(client)(client.invoke(backlogTriage, { ids: [id], mode }))
    }),
  )
}

/** A composer's `+`: the page's composer opens that composer's list on every command and skill. */
const BrowseComposer = Command.make('backlog-island/BrowseComposer', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    PluginComposer.browse(menuId)
    return BacklogMessage.Focused()
  }),
)

type BacklogService =
  | LoadItem
  | MoveItem
  | ReadPicture
  | CommentItem
  | StartItem
  | StartPicked
  | ReconcileBoard
  | SuggestTitle
  | DeleteItems
  | AskAccept
  | WriteItems
  | CaptureItems
  | SuggestTriage
  | AnswerTriage

const field = {
  boxSizing: 'border-box',
  minHeight: '28px',
  paddingBlock: 0.5,
  paddingInline: 1,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border-strong',
  borderRadius: 'md',
  backgroundColor: 'bg-raised',
  color: 'fg',
  font: 'inherit',
  fontSize: 'md',
  phone: { minHeight: 'tap', fontSize: 'base' },
} as const

/** A property chip (Linear's card and row chips): 20 tall, a hairline, the glyph then a short word. */
const chip = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  boxSizing: 'border-box',
  height: '20px',
  maxWidth: '100%',
  paddingInline: 0.75,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'sm',
  color: 'fg-muted',
  fontSize: 'xs',
  lineHeight: 'none',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
} as const

/** Two lines, then an ellipsis (Linear's card title, dshfiles' feed preview). */
const clampTwo = { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: '2', overflow: 'hidden' } as const

/** A quiet icon button: the header's `+`, a group's chevron, a card's `…`. */
const iconButton = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flex: 'none',
  width: '28px',
  height: '28px',
  padding: 0,
  borderWidth: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg-subtle',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  phone: { width: 'tap', height: 'tap' },
} as const

/** The line an item's thread buttons share, wherever it stands. */
const threadsPlace = { display: 'inline-flex', alignItems: 'center', gap: 0.5 } as const

const styles = {
  /** The panel's whole body: the board fills its tab and scrolls its groups, never the page. */
  layer: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
    backgroundColor: 'bg',
  }),
  /** One 44 px toolbar row (Linear's view header): layouts, search, filters, then Display, New and the overflow. */
  head: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    paddingInline: 2,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    // A phone and a narrow or compact pane wrap the header (DESIGN.md Phone 7): the layouts and actions on the first row, the search and the project below.
    phone: { flexWrap: 'wrap', paddingInline: 1, paddingBlock: 0.5, gap: 0.5, minHeight: '52px' },
    paneCompact: { flexWrap: 'wrap', paddingInline: 1, paddingBlock: 0.5, gap: 0.5 },
    paneNarrow: { flexWrap: 'wrap', paddingInline: 1, paddingBlock: 0.5, gap: 0.5 },
  }),
  /** A word that folds away in a narrow pane, leaving its glyph (the button keeps its aria-label). */
  wideOnly: css.class({ phone: { display: 'none' }, paneCompact: { display: 'none' } }),
  searchBox: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    flex: '0 1 220px',
    minWidth: '120px',
    paneCompact: { order: 9, flex: '1 1 55%' },
    paneNarrow: { order: 9, flex: '1 1 55%' },
    phone: { order: 9, flex: '1 1 100%' },
  }),
  /** The project filter: beside the search, on the search's own row on a phone and in a narrow pane; a long name is cut before the row wraps. */
  projectFilter: css.class({
    display: 'flex',
    flex: '0 1 auto',
    minWidth: '72px',
    maxWidth: '200px',
    paneCompact: { order: 9, flex: '1 1 40%' },
    paneNarrow: { order: 9, flex: '1 1 40%' },
    phone: { order: 9, flex: '1 1 40%' },
  }),
  searchIcon: css.class({ position: 'absolute', left: '8px', color: 'fg-subtle', pointerEvents: 'none' }),
  search: css.class(field, { width: '100%', minWidth: 0, paddingLeft: 4, borderColor: 'border' }),
  filters: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, overflowX: 'auto', paneCompact: { display: 'none' } }),
  filterChip: css.class(chip, {
    height: '28px',
    gap: 0.5,
    backgroundColor: 'bg-muted',
    color: 'fg',
    cursor: 'pointer',
    font: 'inherit',
    fontSize: 'xs',
    _hover: { borderColor: 'border-strong' },
  }),
  spacer: css.class({ flex: '1 1 auto' }),
  errorLine: css.class({ marginTop: 1, paddingInline: 2, phone: { paddingInline: 1 } }),
  toolButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    flex: 'none',
    height: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active' },
    phone: { height: 'tap', minWidth: 'tap', justifyContent: 'center', paddingInline: 1 },
  }),
  kbd: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '18px',
    height: '18px',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xs',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'none',
    phone: { display: 'none' },
  }),
  iconButton: css.class(iconButton),
  /** Display, the overflow and a filter's menu: a popover under the header's end, never a strip that pushes the board. */
  popover: css.class({
    position: 'absolute',
    top: '48px',
    right: '8px',
    zIndex: 4,
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    width: '320px',
    maxWidth: 'calc(100% - 16px)',
    maxHeight: 'calc(100% - 64px)',
    overflowY: 'auto',
    boxSizing: 'border-box',
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    fontSize: 'sm',
    animationName: 'enter',
    animationDuration: 'base',
    animationTimingFunction: 'out',
    phone: { top: '56px', left: '8px', right: '8px', width: 'auto' },
  }),
  optionRow: css.class({ display: 'grid', gridTemplateColumns: '88px minmax(0, 1fr)', alignItems: 'center', gap: 1 }),
  optionLabel: css.class({ color: 'fg-muted' }),
  check: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    minHeight: '28px',
    color: 'fg',
    cursor: 'pointer',
    phone: { minHeight: 'tap' },
  }),
  sectionLabel: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  propChips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  propChip: css.class(chip, {
    height: '28px',
    backgroundColor: 'transparent',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', borderColor: 'border-strong', color: 'fg' },
    phone: { height: '36px' },
  }),
  body: css.class({ position: 'relative', display: 'flex', flex: '1 1 auto', minWidth: 0, minHeight: 0 }),
  /** The lane and its columns are the kit's (`@notrecode/web-plugin/board-lane`). */
  lane: boardLane.lane,
  column: boardLane.column,
  folded: boardLane.folded,
  foldedName: boardLane.foldedName,
  columnHead: boardLane.columnHead,
  columnName: boardLane.columnName,
  count: boardLane.count,
  cards: boardLane.cards,
  emptyColumn: boardLane.emptyColumn,
  relativeSlot: css.class({ position: 'relative' }),
  /**
   * The picks bar and its Start sheet as one column anchored to the dock's top edge, the bar at the bottom: the sheet
   * stands on the bar's own box, so it clears it at every width, and no height has to be kept in step with the bar's.
   */
  picksStack: css.class({
    position: 'absolute',
    left: '50%',
    bottom: '16px',
    zIndex: 4,
    display: 'flex',
    flexDirection: 'column-reverse',
    alignItems: 'center',
    gap: 0.5,
    width: 'calc(100% - 24px)',
    boxSizing: 'border-box',
    transform: 'translateX(-50%)',
    // Only the two boxes take a press: the column spans the board, and the cards under it stay theirs.
    pointerEvents: 'none',
    '& > *': { pointerEvents: 'auto' },
  }),
  /** The picks bar's sheet: above the bar in the stack, no wider than a phone allows, so its actions wrap. */
  picksStart: css.class({
    boxSizing: 'border-box',
    width: 'min(360px, calc(100vw - 24px))',
    maxWidth: '100%',
    padding: 1,
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
  }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 0.75,
    width: '100%',
    boxSizing: 'border-box',
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'grab',
    _hover: { borderColor: 'border-strong' },
    _active: { cursor: 'grabbing' },
    '&:not([data-threads="0"])': { paddingBottom: 5, phone: { paddingBottom: 6 }, touch: { paddingBottom: 6 } },
    '&[data-caret="true"]': { borderColor: 'border-strong' },
    '&[data-selected="true"]': { borderColor: 'accent' },
    '&[data-picked="true"]': { backgroundColor: 'accent-subtle', borderColor: 'accent' },
    '&[data-carried="true"]': { opacity: 0.5 },
  }),
  /**
   * Where an item's threads stand: over the foot a card keeps for them, over the end a row keeps for them, or in the
   * feed's own line of chips. The button is the target (44 px under a finger); the chip inside it is what shows.
   */
  threads: {
    card: css.class(threadsPlace, { position: 'absolute', left: '12px', bottom: '10px', phone: { bottom: '2px' }, touch: { bottom: '2px' } }),
    row: css.class(threadsPlace, { position: 'absolute', right: '16px', top: 0, bottom: 0, phone: { right: '4px' } }),
    feed: css.class(threadsPlace),
  },
  threadButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '24px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    touch: { minHeight: 'tap', minWidth: 'tap' },
  }),
  threadChip: css.class(chip, { color: 'inherit', backgroundColor: 'bg-raised' }),
  menuHead: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  menuNote: css.class({ color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  cardTop: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, height: '18px', color: 'fg-subtle', fontSize: 'xs' }),
  cardId: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle', whiteSpace: 'nowrap' }),
  cardTitle: css.class(clampTwo, {
    margin: 0,
    fontSize: 'md',
    fontWeight: 'medium',
    lineHeight: 'snug',
    overflowWrap: 'anywhere',
  }),
  titleRow: css.class({ display: 'flex', alignItems: 'flex-start', gap: 0.75, minWidth: 0 }),
  glyphSeat: css.class({ display: 'inline-flex', alignItems: 'center', height: '18px', flex: 'none' }),
  chips: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, minWidth: 0, '&:empty': { display: 'none' } }),
  chip: css.class(chip),
  chipOverdue: css.class(chip, { color: 'danger-ink' }),
  labelDot: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'fg-subtle' }),
  /** A person or an agent: its initial in an 18 px mark (DESIGN.md identity: a mark, no hue). */
  avatar: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '18px',
    height: '18px',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: '3xs',
    fontWeight: 'medium',
    lineHeight: 'none',
    textTransform: 'uppercase',
    '&[data-agent="true"]': { borderWidth: '1px', borderStyle: 'dashed', borderColor: 'border-strong', backgroundColor: 'transparent' },
  }),
  cardMenu: css.class(iconButton, {
    position: 'absolute',
    top: '8px',
    right: '32px',
    opacity: 0,
    backgroundColor: 'bg-raised',
    _groupHover: { opacity: 1 },
    '.group:focus-within &': { opacity: 1 },
    phone: { display: 'none' },
    touch: { display: 'none' },
  }),
  /** The list: one scrolling column of sections, each a sticky band over its rows. */
  list: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, overflowY: 'auto' }),
  section: css.class({
    display: 'flex',
    flexDirection: 'column',
    '&[data-drop="true"]': { backgroundColor: 'bg-hover' },
  }),
  sectionHead: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '36px',
    margin: 0,
    paddingLeft: 1,
    paddingRight: 2,
    backgroundColor: 'bg-sidebar',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { paddingRight: 1, minHeight: 'tap' },
  }),
  rows: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: '16px 64px 16px minmax(10rem, 1fr) minmax(0, max-content)',
    alignItems: 'center',
    columnGap: 1.5,
    width: '100%',
    minHeight: '36px',
    paddingInline: 2,
    borderWidth: 0,
    borderBottomWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'default',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-caret="true"]': { backgroundColor: 'bg-hover' },
    '&[data-selected="true"]': { backgroundColor: 'bg-active', borderLeftWidth: '2px', borderLeftStyle: 'solid', borderLeftColor: 'accent' },
    '&[data-picked="true"]': { backgroundColor: 'accent-subtle' },
    '&[data-carried="true"]': { opacity: 0.5 },
    // A last empty column holds the place of the thread buttons laid over it.
    '&[data-threads="1"]': {
      gridTemplateColumns: '16px 64px 16px minmax(10rem, 1fr) minmax(0, max-content) 76px',
      phone: { gridTemplateColumns: '16px 16px minmax(0, 1fr) auto 36px' },
      paneCompact: { gridTemplateColumns: '16px 16px minmax(0, 1fr) auto 36px' },
    },
    '&[data-threads="2"]': {
      gridTemplateColumns: '16px 64px 16px minmax(10rem, 1fr) minmax(0, max-content) 112px',
      phone: { gridTemplateColumns: '16px 16px minmax(0, 1fr) auto 84px' },
      paneCompact: { gridTemplateColumns: '16px 16px minmax(0, 1fr) auto 84px' },
    },
    phone: { gridTemplateColumns: '16px 16px minmax(0, 1fr) auto', minHeight: 'tap', paddingInline: 1, columnGap: 1 },
    paneCompact: { gridTemplateColumns: '16px 16px minmax(0, 1fr) auto', paddingInline: 1 },
  }),
  rowId: css.class({
    color: 'fg-subtle',
    fontFamily: 'mono',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
    paneCompact: { display: 'none' },
  }),
  rowTitle: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  rowEnd: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 0.75,
    minWidth: 0,
    overflow: 'hidden',
    color: 'fg-subtle',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
  }),
  rowDate: css.class({
    flex: 'none',
    width: '48px',
    textAlign: 'right',
    fontVariantNumeric: 'tabular-nums',
    phone: { display: 'none' },
    paneCompact: { display: 'none' },
  }),
  /** The chips a row keeps on a phone: none, so the title keeps the width. */
  rowChips: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    overflow: 'hidden',
    phone: { display: 'none' },
    paneCompact: { display: 'none' },
  }),
  /** The feed: its entries scroll, newest at the bottom, and the composer stays under them. */
  feed: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, minHeight: 0 }),
  feedScroll: css.class({ display: 'flex', flexDirection: 'column-reverse', flex: '1 1 auto', minHeight: 0, overflowY: 'auto' }),
  feedLane: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    width: '100%',
    maxWidth: '880px',
    marginInline: 'auto',
    boxSizing: 'border-box',
    paddingBlock: 2,
    paddingInline: 2,
    phone: { paddingInline: 1 },
  }),
  daySeparator: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    marginBlock: 1,
    paddingInline: 1,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'medium',
    '&::after': { content: '""', flex: '1 1 auto', height: '1px', backgroundColor: 'border' },
  }),
  entry: css.class({
    display: 'grid',
    gridTemplateColumns: '44px 16px minmax(0, 1fr)',
    columnGap: 1.5,
    rowGap: 0.5,
    alignItems: 'start',
    paddingBlock: 1,
    paddingInline: 1,
    borderRadius: 'md',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-selected="true"]': { backgroundColor: 'bg-active' },
    phone: { gridTemplateColumns: '16px minmax(0, 1fr)', paddingInline: 0.5 },
  }),
  entryTime: css.class({
    gridRow: '1',
    paddingTop: 0.25,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
  }),
  entryGlyph: css.class({ gridRow: '1', gridColumn: '2', display: 'inline-flex', alignItems: 'center', height: '20px', phone: { gridColumn: '1' } }),
  entryBody: css.class({ gridRow: '1', gridColumn: '3', display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, phone: { gridColumn: '2' } }),
  entryTitle: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'medium',
    textAlign: 'left',
    cursor: 'pointer',
    '&[data-closed="true"]': { color: 'fg-muted', textDecorationLine: 'line-through' },
  }),
  /** A title is Markdown on one line: its paragraph flows inline and truncates. */
  inlineProse: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'base',
    lineHeight: 'snug',
    '& p': { display: 'inline', margin: 0 },
  }),
  preview: css.class(clampTwo, {
    color: 'fg-muted',
    fontSize: 'sm',
    lineHeight: 'tight',
    '& p, & ul, & ol, & pre, & blockquote': { margin: 0 },
  }),
  activityLine: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, margin: 0, color: 'fg-subtle', fontSize: 'xs' }),
  activityRule: css.class({ flex: 'none', width: '12px', height: '1px', backgroundColor: 'border' }),
  suggestion: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    marginTop: 0.25,
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  suggestionText: css.class({ flex: '1 1 12rem', minWidth: 0, phone: { flexBasis: '100%' } }),
  /** Holds the composer's `@` list host and its card: the list hangs off the card. */
  composerHost: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  /** The composer card (DSH's and dshfiles'): the lent field, what the draft parses to, the toolbar. */
  composer: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    boxSizing: 'border-box',
    paddingTop: 1.25,
    paddingBottom: 1,
    paddingInline: 1.5,
  }),
  /** The common card around a capture or comment. */
  composerCard: css.class({
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    // The thread composer card's ring: the field inside hands its focus ring to the card, which a keyboard user follows.
    '&:focus-within': { borderColor: 'accent', outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  /** The lent field: one line at rest, as tall as the draft up to 40 % of the window, then it scrolls. */
  composerField: css.class({
    position: 'relative',
    display: 'block',
    minWidth: 0,
    minHeight: '28px',
    maxHeight: '40dvh',
    overflowY: 'auto',
    fontSize: 'base',
    lineHeight: 'base',
    '&::selection, & *::selection': { backgroundColor: 'selection', color: 'selection-fg' },
  }),
  menuForm: css.class({ display: 'flex', alignItems: 'flex-end', gap: 1 }),
  composerDock: css.class({
    width: '100%',
    maxWidth: '880px',
    marginInline: 'auto',
    boxSizing: 'border-box',
    paddingInline: 2,
    paddingBottom: 2,
    flexShrink: 0,
    phone: {
      paddingInline: 1,
      paddingBottom: 1,
      // Leave the floating phone action its corner while the bottom bar is visible.
      '&:not(:focus-within)': { width: 'calc(100% - 72px)', marginLeft: 0 },
      '&:not(:focus-within) [data-part="composer-editor"]': { maxHeight: '24px' },
      '&:not(:focus-within) [data-part="composer-card"] > div': { display: 'none' },
    },
  }),
  tokenKind: css.class({ borderRadius: 'xs', backgroundColor: 'bg-muted', color: 'fg', fontWeight: 'medium' }),
  tokenTag: css.class({ color: 'accent-ink' }),
  tokenRef: css.class({ color: 'accent-ink', textDecorationLine: 'underline', textDecorationColor: 'border-strong' }),
  tokenPriority: css.class({ borderRadius: 'xs', backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  parsed: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, color: 'fg-subtle', fontSize: 'xs' }),
  composerBar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingTop: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  hints: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    paneCompact: { display: 'none' },
    phone: { display: 'none' },
  }),
  send: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '28px',
    height: '28px',
    marginLeft: 'auto',
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    cursor: 'pointer',
    _disabled: { backgroundColor: 'bg-muted', color: 'fg-subtle', cursor: 'default' },
    phone: { width: 'tap', height: 'tap' },
  }),
  /** The picked items' bar, floating at the bottom centre like Linear's: what a property key would change. */
  bulk: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    maxWidth: '100%',
    boxSizing: 'border-box',
    paddingBlock: 0.5,
    paddingInline: 1,
    overflowX: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    // A phone bar is the panel's width and keeps its actions on the first row (the two Start buttons and Delete stay
    // whole); the property buttons follow on their own row, which scrolls sideways. Shrink-wrapped to its content it took
    // three rows over the cards, and the sheet that floats above it covered it.
    phone: { width: '100%', flexWrap: 'wrap', justifyContent: 'center', rowGap: 0.5, overflowX: 'visible' },
  }),
  bulkLabel: css.class({ paddingInline: 0.5, color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  /** The bar's property buttons: one row of chips after the actions, its own row, scrolled sideways, on a phone. */
  bulkProps: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, phone: { order: 9, flex: '1 0 100%', overflowX: 'auto', paddingTop: 0.5 } }),
  /** The bar's clear button, first in that row: a thing to press, never one to scroll to, on a phone or a wide window. */
  bulkClose: css.class({ order: -1 }),
  bulkField: css.class(field, { width: '12rem' }),
  /** A view with nothing to draw: one line and one action (DESIGN.md "Empty / loading / error"). */
  empty: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1.5,
    flex: '1 1 auto',
    padding: 4,
    textAlign: 'center',
  }),
  emptyTitle: css.class({ margin: 0, color: 'fg', fontSize: 'md', fontWeight: 'medium' }),
  /** The body before the board is up: the waiting bars, or the failed read with its Retry. */
  unread: css.class({ flex: '1 1 auto', minWidth: 0, padding: 2 }),
  /**
   * Linear's peek (Space): the item floats over the right of the board, raised, and the board under it does not move. A
   * narrow pane or a phone has no room beside the board: the peek takes the whole body there.
   */
  peek: css.class({
    position: 'absolute',
    top: '8px',
    right: '8px',
    bottom: '8px',
    zIndex: 4,
    display: 'flex',
    flexDirection: 'column',
    width: 'min(640px, max(400px, 50%))',
    maxWidth: 'calc(100% - 16px)',
    minWidth: 0,
    overflowY: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    paneCompact: { inset: 0, width: 'auto', maxWidth: 'none', borderWidth: 0, borderRadius: 0, boxShadow: 'none' },
    phone: { inset: 0, width: 'auto', maxWidth: 'none', borderWidth: 0, borderRadius: 0, boxShadow: 'none' },
  }),
  /** Linear's issue page (a click, Enter): it covers the whole board, header included; the board waits underneath. */
  page: css.class({
    position: 'absolute',
    inset: 0,
    zIndex: 6,
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    overflowY: 'auto',
    backgroundColor: 'bg',
  }),
  /** The page's text and its properties sidebar (Linear: ~280 px, a hairline between); one column in a narrow pane. */
  pageGrid: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 280px',
    gridTemplateRows: 'auto 1fr',
    gridTemplateAreas: '"title aside" "body aside"',
    alignItems: 'start',
    flex: 'none',
    paneCompact: { gridTemplateColumns: 'minmax(0, 1fr)', gridTemplateRows: 'auto', gridTemplateAreas: '"title" "aside" "body"' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', gridTemplateRows: 'auto', gridTemplateAreas: '"title" "aside" "body"' },
  }),
  titleArea: css.class({ gridArea: 'title', paddingBottom: 0 }),
  bodyArea: css.class({ gridArea: 'body' }),
  pageAside: css.class({
    gridArea: 'aside',
    alignSelf: 'stretch',
    paddingBlock: 2,
    paddingInline: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    paneCompact: { paddingInline: 3, paddingBlock: 1, borderLeftWidth: 0 },
    phone: { paddingInline: 1.5, paddingBlock: 1, borderLeftWidth: 0 },
  }),
  sheetMain: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2.5,
    width: '100%',
    maxWidth: '760px',
    minWidth: 0,
    boxSizing: 'border-box',
    marginInline: 'auto',
    paddingBlock: 2,
    paddingInline: 3,
    paneCompact: { paddingInline: 2 },
    phone: { paddingInline: 1.5 },
  }),
  /** Under the text and its sidebar, the history and the comments take both widths, on the text's own left edge. */
  below: css.class({ paddingTop: 0, '&[data-page="true"]': { maxWidth: 'calc(760px + 280px)' } }),
  comments: css.class({ maxWidth: '760px' }),
  commentList: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none', '&:empty': { display: 'none' } }),
  // The breadcrumb gives way first: its id is cut with an ellipsis, never drawn on under the counter beside it.
  crumb: css.class({
    display: 'inline-flex',
    flex: '0 1 auto',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    overflow: 'hidden',
    color: 'fg-muted',
    whiteSpace: 'nowrap',
    phone: { flex: '1 1 auto' },
  }),
  crumbId: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-subtle',
    whiteSpace: 'nowrap',
  }),
  position: css.class({ flex: 'none', marginLeft: 1, color: 'fg-subtle', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  // A phone's sheet head is two lines: the breadcrumb and the counter, then the steps and the actions, each at its full
  // size (at 390 px one line left the counter over the breadcrumb and cut Start agent to "tart agen").
  headBreak: css.class({ display: 'none', phone: { display: 'block', flexBasis: '100%', height: 0 } }),
  headAction: css.class({ flex: 'none' }),
  flipped: css.class({ transform: 'rotate(180deg)' }),
  sheetHead: css.class({
    flexShrink: 0,
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    paddingInline: 2,
    backgroundColor: 'inherit',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-subtle',
    fontSize: 'xs',
    phone: { flexWrap: 'wrap', columnGap: 0.5, rowGap: 0, paddingInline: 1.5, paddingTop: 1 },
  }),
  sheetBody: css.class({ display: 'flex', flexDirection: 'column' }),
  /** The item's own title, wrapped rather than clipped: a long name never pans the board sideways. */
  sheetTitle: css.class({ margin: 0, minWidth: 0, fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'snug', overflowWrap: 'anywhere' }),
  /** The title is a button for F2 and a double-click: a phone gives it a 44 px target. */
  sheetTitleTarget: css.class({ phone: { minHeight: 'tap', paddingBlock: 1.5, boxSizing: 'border-box' } }),
  /** The title as its own field: the same text where it was, in a thin accent outline, growing with what it holds. */
  titleField: css.class({
    display: 'block',
    boxSizing: 'border-box',
    width: '100%',
    padding: 0,
    border: 0,
    borderRadius: 'xs',
    outlineWidth: '1px',
    outlineStyle: 'solid',
    outlineColor: 'accent',
    outlineOffset: '2px',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'inherit',
    resize: 'none',
    $raw: { fieldSizing: 'content' },
  }),
  attention: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'warning-subtle',
    color: 'fg',
    fontSize: 'sm',
  }),
  props: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0 }),
  prop: css.class({
    display: 'grid',
    gridTemplateColumns: '96px minmax(0, 1fr)',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    phone: { minHeight: 'tap' },
  }),
  propName: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  propValue: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    justifySelf: 'start',
    maxWidth: '100%',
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
    '&[data-unset="true"]': { color: 'fg-subtle' },
    phone: { minHeight: 'tap' },
  }),
  /** The project picker as a property's value: its icon and its words start where the other rows' do. */
  propPicker: css.class({
    minWidth: 0,
    '& > *': { display: 'flex' },
    '& [data-project-chip]': { paddingInline: 0.75 },
    '& [data-project-chip] > :first-child': { width: '14px', height: '14px' },
  }),
  sheetSection: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0 }),
  subhead: css.class({ display: 'flex', alignItems: 'center', gap: 1, margin: 0, color: 'fg-muted', fontSize: 'sm', fontWeight: 'medium' }),
  progressBar: css.class({ flex: '0 0 64px' }),
  plain: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  subRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '32px',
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
    phone: { minHeight: 'tap' },
  }),
  picture: css.class({ maxWidth: '100%', maxHeight: '180px', objectFit: 'contain' }),
  comment: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    fontSize: 'sm',
  }),
  commentHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, color: 'fg-muted', fontSize: 'xs' }),
  muted: css.class({ margin: 0, color: 'fg-subtle', overflowWrap: 'anywhere', fontSize: 'xs' }),
  actions: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap', marginLeft: 'auto' }),
}

const BacklogModel = Schema.Struct({
  available: Schema.Literals(['loading', 'on', 'failed']),
  columns: Schema.Array(Column),
  items: Schema.Array(Item),
  /** When the board was read: the feed's Today and Yesterday are relative to it. */
  readAt: Schema.Number,
  /** Layout, grouping, ordering, display properties and filters. The URL is its home (`boardUrl`). */
  view: BoardView,
  /** The person changed the view since the panel opened, so the opening URL read, if it answers later, keeps theirs. */
  viewPicked: Schema.Boolean,
  /** The item the keyboard is on ('' before the first move). */
  caret: Schema.String,
  /** The items a property menu or a drag acts on, in the order they were picked. */
  report: Schema.String,
  picked: Schema.Array(Schema.String),
  /** The open item; '' when none is. */
  selected: Schema.String,
  /**
   * How it is open, as in Linear: `page` covers the board (a click, Enter), `peek` floats over its right (Space). Neither
   * moves the board, which stays drawn underneath with its scroll and its caret.
   */
  open: Schema.Literals(['peek', 'page']),
  /** The panel's `item` param was shown: it opens the sheet once per mount, not on every read after. */
  opened: Schema.Boolean,
  detail: Schema.NullOr(ItemDetail),
  /** The items a drag carries, and the group it started in: the groups outline while it is set. */
  dragging: Schema.Array(Schema.String),
  dragFrom: Schema.String,
  picture: Schema.NullOr(Pending),
  pictures: Schema.Record(Schema.String, Schema.String),
  comment: Schema.String,
  /** The open item's title being renamed in place, as typed; null when its title reads as text. */
  retitling: Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String })),
  /** A write the board waits for: the controls that would send another stay disabled. */
  busy: Schema.Boolean,
  /** The item whose Start agent asks what runs; '' when none does. */
  starting: Schema.String,
  /** The picks bar's Start asks what runs for the whole pick: one thread for each item, or one for all of them. */
  startPicked: Schema.Boolean,
  startMode: Schema.Literals(['each', 'one']),
  /** The project the sheet shows: the one the picks share, or the one the person named for this set. */
  startProject: Schema.String,
  /** The person named the project for the picks as they are: it stays when the picks change, until the sheet reopens. */
  startProjectPicked: Schema.Boolean,
  created: Schema.NullOr(Schema.Struct({ id: Schema.String, threadId: Schema.String })),
  error: Schema.String,
  /** Why the last live read failed; '' once one answers. */
  readError: Schema.String,
  hints: Schema.Boolean,
  /** Counts the person's Retry presses: each reads the board at once. */
  reads: Schema.Int,
  /** A move to done of an item whose review is pending, waiting for the person to accept that review. */
  confirming: Schema.NullOr(Schema.Struct({ id: Schema.String, status: Schema.String })),
  menu: Schema.NullOr(MenuKind),
  menuText: Schema.String,
  /** The groups this panel folded: its own state, so two boards fold apart (plugin rule 7). */
  folded: Schema.Array(Schema.String),
  /** The Display popover is open. */
  display: Schema.Boolean,
  /** The overflow menu (Reconcile) is open. */
  overflow: Schema.Boolean,
  /** The open item's menu (Rename, Generate title) is open. */
  itemMenu: Schema.Boolean,
  /** The card whose menu is open, and where: at the pointer, or on the card when `x` and `y` are 0. `threads` lists its threads alone. */
  cardMenu: Schema.NullOr(Schema.Struct({ id: Schema.String, threads: Schema.Boolean, x: Schema.Number, y: Schema.Number })),
  /** `titleRoutes` names a model: Generate title can answer, else it says which setting to fill. */
  titling: Schema.Boolean,
  /** The `historyLayout` setting, and what this panel's person picked over it. */
  historyLayout: HistoryLayout,
  historyPick: HistoryPick,
  /** The draft shared across layouts. */
  dump: Schema.String,
  /**
   * The project the composer's picker shows, and so the project every item it captures belongs to: '' for none. It starts
   * on the project the board or the open thread is in, and the person can change or clear it.
   */
  dumpProject: Schema.String,
  refused: Schema.Array(Schema.String),
  /** Destination chosen by a column action, or null for the layout default. */
  capture: Schema.NullOr(Schema.String),
  /**
   * The panel's `capture` param (the palette's Add to backlog): `open` while its composer is up, `release` once its items
   * were sent and the board reads again, then the param is cleared so the next Add opens the composer anew.
   */
  captureAsk: Schema.Literals(['none', 'open', 'release']),
  /** What triage would do with the inbox, read for the feed's inline suggestions. */
  suggestions: Schema.Array(TriageEntry),
})

type BacklogModel = typeof BacklogModel.Type

/** A step the board takes: the Model it holds, and the Commands it runs. */
interface BoardStep {
  readonly model: BacklogModel
  readonly commands: ReadonlyArray<Command.Command<BacklogMessage | Component.Noop, BacklogService>>
}

interface BoardSetter {
  set(model: BacklogModel): Component.Step<BacklogModel, BacklogMessage, IslandEvents, any, any>
}

const step = (apply: BoardSetter, next: BoardStep): Component.Step<BacklogModel, BacklogMessage, IslandEvents, any, any> =>
  apply.set(next.model).run(...next.commands)

const stay = (model: BacklogModel): BoardStep => ({ model, commands: [] })

/**
 * The palette's composer is done (sent and read back, or closed): the panel clears its `capture` param, so a reload does
 * not open it again and the next Add to backlog, naming the param anew, mounts the board with its composer open.
 */
const releaseCapture = <R, L>(next: Component.Step<BacklogModel, BacklogMessage, IslandEvents, R, L>) =>
  next.evolve({ captureAsk: 'none' }).emit(IslandEvents.ParamsChanged({ params: { capture: '' } }))

/**
 * A view the person picked. Its project goes to the panel's `project` param too, so a reload or a layout restored without
 * its link opens on the project picked here, not on the one the panel first opened on.
 */
const movedView = (
  $: BoardSetter & { readonly model: BacklogModel },
  view: BoardView,
): Component.Step<BacklogModel, BacklogMessage, IslandEvents, any, any> => {
  const next = step($, writeView($.model, view))
  return view.project === $.model.view.project
    ? next
    : next.emit(IslandEvents.PanelMoved({ params: { project: view.project === BoardViews.noProject ? '' : view.project } }))
}

/** Done while the item's review waits for a decision asks first: the move accepts that review (`acceptReview`). */
/** Done while its review waits: only a person's accept moves it, so the board asks first. */
const reviewPending = (board: BacklogModel, id: string, status: string) =>
  board.columns.find(column => column.id === status)?.category === 'done' && board.items.find(each => each.id === id)?.attention === 'review'

const moveOrConfirm = (board: BacklogModel, id: string, status: string): BoardStep => {
  const pending = reviewPending(board, id, status)
  return pending
    ? {
        model: { ...board, dragging: [], confirming: { id, status } },
        commands: [AskAccept.make({ id, title: board.items.find(each => each.id === id)?.title ?? '' })],
      }
    : { model: { ...board, busy: true, dragging: [], confirming: null }, commands: [MoveItem.make({ id, status, acceptReview: false })] }
}

/** Several writes and an optional reorder, as one Command; a lone move keeps the done-while-in-review question. */
const writeAll = (board: BacklogModel, writes: ReadonlyArray<ItemWrite>, reorder: { ids: ReadonlyArray<string>; after: string | null } | null): BoardStep => {
  const only = writes[0]
  // A drag on a manually ordered board carries a reorder too; the review question still comes first (the card then lands
  // at the column's end), or the write is refused for the accept it never asked for.
  if (writes.length === 1 && only !== undefined && only.change._tag === 'Move' && (reorder === null || reviewPending(board, only.id, only.change.status)))
    return moveOrConfirm(board, only.id, only.change.status)
  if (writes.length === 0 && reorder === null) return stay({ ...board, dragging: [] })
  return { model: { ...board, busy: true, dragging: [], menu: null, menuText: '' }, commands: [WriteItems.make({ writes: [...writes], reorder })] }
}

/** What the board draws now: the groups of the board and list layouts. */
const groupsOf = (board: BacklogModel) => BoardViews.groups(board.view, board.columns, board.items, board.folded)

/** Every drawn item id, top to bottom then left to right, once. */
const shownIds = (board: BacklogModel) => [...new Set(groupsOf(board).flatMap(group => group.items.map(item => item.id)))]

/** What a menu or shortcut acts on: the picked items, else the caret's. */
const targets = (board: BacklogModel) => (board.picked.length > 0 ? board.picked : board.caret === '' ? [] : [board.caret])

/** The fields the picks sheet reads: what a case needs to prove it, without a board. */
type PickedSheetInput = Pick<BacklogModel, 'startPicked' | 'startMode' | 'startProject' | 'startProjectPicked' | 'picked' | 'items'>

/** The projects the picked items are in, each once: one thread for all of them runs in one of them or asks which. */
const pickedProjects = (board: PickedSheetInput) => [...new Set(board.picked.map(id => board.items.find(item => item.id === id)?.project ?? ''))]

/** The project every picked item is in, or '' when they disagree: one thread for all of them starts on it, or asks. */
const sharedProject = (board: PickedSheetInput) => {
  const projects = pickedProjects(board)
  return projects.length === 1 ? (projects[0] ?? '') : ''
}

/**
 * Where the picks' Start sheet stands, read from the picks themselves so it never goes stale while it is open: the items
 * it starts, its mode, the project the one thread for all of them runs in, whether the picks disagree so the sheet shows
 * the picker, and whether the start names that project. A project the person named for this set is theirs and stays;
 * otherwise the sheet follows the picks, which is how a third item of another project turns "one thread in A" into a
 * question instead of starting B in A. No pick means no sheet: there is nothing to start.
 *
 * It reads those fields alone, so a case can prove it without a board: `null` is the closed sheet, and Start on a closed
 * sheet starts nothing rather than the caret's item.
 */
export const pickedSheet = (model: PickedSheetInput) => {
  if (model.startPicked === false || model.picked.length === 0) return null
  const shared = sharedProject(model)
  const project = model.startProjectPicked ? model.startProject : shared
  return {
    picked: model.picked,
    mode: model.startMode,
    project,
    // Only the project the person chose for this set is the start's to name: the one the picks share is already each
    // item's own project, and naming it again makes it a project the caller demands a workspace in, so a pick of items
    // in a folder that is no JJ repository would fail where starting one of them alone runs in place.
    namesProject: model.startMode === 'one' && model.startProjectPicked,
    // One thread for items in different projects: the sheet shows its project picker and, until one is named, starts
    // nothing.
    disagree: model.startMode === 'one' && pickedProjects(model).length > 1,
  }
}

/**
 * The button that carries one card or row, named after its item: the update focuses the caret's, so the keyboard moves
 * through the refs of this board instance and never a document selector.
 */
const cardRef = (id: string) => Html.ref(`BacklogCard-${id}`, 'button')

/** The picks bar's two starts, which take the focus when the card's menu opens their sheet. */
const startModes = ['each', 'one'] as const
const startButtons = { each: Html.ref('BacklogStartEach', 'button'), one: Html.ref('BacklogStartOne', 'button') } as const

/** The picks' Start sheet, opened on `mode` with no project named yet: what the bar and the card's menu both ask for. */
const startAsked = (board: BacklogModel, mode: BacklogModel['startMode']): BacklogModel => ({
  ...board,
  startPicked: true,
  startMode: mode,
  startProject: '',
  startProjectPicked: false,
})

/** The values of the card menu's rows; a thread's is `thread:` and its id. */
const cardMenuValues = { each: 'start-each', one: 'start-one', unpick: 'unpick', thread: 'thread:' } as const

/**
 * What a card's menu acts on: the whole pick when the card is in it. Another card is picked alone, as a right click in a
 * file list does; a held finger adds it instead, since a phone has no `x` or Shift to pick several with.
 */
const pickedFor = (picked: ReadonlyArray<string>, id: string, held: boolean) => (picked.includes(id) ? picked : held ? [...picked, id] : [id])

/** The threads started on an item, newest first: its `attempt` links, whether it started alone or with others. */
const threadsOf = (item: Item) => item.links.filter(link => link.type === 'thread' && link.relation === 'attempt').toSorted((left, right) => right.at - left.at)

/** How many items each thread was started on: more than one when a pick started as one. */
const threadSizes = (items: ReadonlyArray<Item>): ReadonlyMap<string, number> => {
  const sizes = new Map<string, number>()
  for (const item of items) for (const link of threadsOf(item)) sizes.set(link.target, (sizes.get(link.target) ?? 0) + 1)
  return sizes
}

/** The composer's draft: `c`, New and a group's `+` put the caret there. */
// The lent field is a custom element, a plain HTMLElement: `section` is a tag name whose element type is exactly that.
const ComposerField = Html.ref('BacklogComposerField', 'section')
/** Escape returns focus to New without clearing the draft. */
const NewButton = Html.ref('BacklogNewButton', 'button')
const focusNew = HtmlCommand.focus(NewButton, () => BacklogMessage.Focused())
const MenuField = Html.ref('BacklogMenuField', 'input')

const focusCard = (id: string) => HtmlCommand.focus(cardRef(id), () => BacklogMessage.Focused())

/** The caret moves to `id` and takes the focus; with `extend`, the pick grows to it (Shift, as in Linear). */
const caretTo = (board: BacklogModel, id: string | undefined, extend: boolean): BoardStep => {
  if (id === undefined) return stay(board)
  const from = board.caret
  const picked = extend ? [...new Set([...board.picked, ...(from === '' ? [] : [from]), id])] : board.picked
  const moved = { ...board, caret: id, picked }
  // An open item follows the caret (Linear's peek and issue page under j/k): the next item opens in its place.
  if (board.selected === '' || extend) return { model: moved, commands: [focusCard(id)] }
  const opened = openItem(moved, id, board.open)
  return { model: opened.model, commands: [focusCard(id), ...opened.commands] }
}

const toggled = (list: ReadonlyArray<string>, id: string) => (list.includes(id) ? list.filter(each => each !== id) : [...list, id])

/** A digit in an open menu: the nth column for status (1-based), Linear's 0–4 for priority. */
const digitChoice = (board: BacklogModel, digit: number): string | undefined => {
  if (board.menu === 'status') return board.columns[digit - 1]?.id
  if (board.menu === 'priority') return BoardViews.priorityKeys[digit]
  return undefined
}

const dueDay = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u

/** A menu's pick as the writes it makes on every target, or the reason it makes none. */
const menuWrites = (board: BacklogModel, value: string): ReadonlyArray<ItemWrite> | string => {
  const ids = targets(board)
  const typed = board.menuText.trim()
  const each = (change: Change) => ids.map(id => ({ id, change }))
  if (board.menu === 'status') return each({ _tag: 'Move', status: value })
  if (board.menu === 'priority') {
    const priority = BoardViews.priorities.find(known => known === value)
    return priority === undefined ? [] : each({ _tag: 'Priority', priority })
  }
  if (board.menu === 'assignee') return each({ _tag: 'Assignee', assignee: typed === '' ? null : typed })
  if (board.menu === 'estimate') {
    if (typed === '') return each({ _tag: 'Estimate', estimate: null })
    const points = Number(typed)
    return Number.isInteger(points) && points >= 0 && points <= 100
      ? each({ _tag: 'Estimate', estimate: points })
      : 'an estimate is a whole number of points, 0 to 100'
  }
  if (board.menu === 'due') return typed === '' || dueDay.test(typed) ? each({ _tag: 'Due', dueOn: typed === '' ? null : typed }) : 'a due day is YYYY-MM-DD'
  if (board.menu !== 'labels' || typed === '') return []
  // A label toggles, as in Linear: on every target when one lacks it, off every target when all carry it.
  const items = board.items.filter(item => ids.includes(item.id))
  const all = items.every(item => item.tags.includes(typed))
  return items.map(item => ({
    id: item.id,
    change: { _tag: 'Labels', tags: all ? item.tags.filter(tag => tag !== typed) : [...item.tags.filter(tag => tag !== typed), typed] },
  }))
}

const chooseFromMenu = (board: BacklogModel, value: string): BoardStep => {
  const writes = menuWrites(board, value)
  if (typeof writes === 'string') return stay({ ...board, error: writes })
  return writeAll({ ...board, menu: null, menuText: '', error: '' }, writes, null)
}

/** A drop: what the target group means for each carried item, then where the manual order puts them. */
const dropOn = (board: BacklogModel, to: string, before: string): BoardStep => {
  const moving = board.dragging
  if (moving.length === 0) return stay(board)
  const writes = board.items
    .filter(item => moving.includes(item.id))
    .flatMap(item => {
      const write = BoardViews.dropWrite({ group: board.view.group, item, from: board.dragFrom, to })
      return write._tag === 'Nothing' ? [] : [{ id: item.id, change: write }]
    })
  const group = groupsOf(board).find(each => each.key === to)
  const index = group === undefined ? -1 : before === '' ? group.items.length : group.items.findIndex(item => item.id === before)
  const reorder =
    board.view.order === 'manual' && group !== undefined && index !== -1 ? { ids: moving, after: BoardViews.anchorBefore(group, index, moving) } : null
  return writeAll({ ...board, dragFrom: '' }, writes, reorder)
}

/** Alt+Shift+↑/↓: the targets to the top or the bottom of the caret's group (Linear's board shortcut). */
const toEdge = (board: BacklogModel, edge: 'top' | 'bottom'): BoardStep => {
  const ids = targets(board)
  const group = groupsOf(board).find(each => each.items.some(item => item.id === board.caret))
  if (board.view.order !== 'manual' || group === undefined || ids.length === 0) return stay(board)
  return writeAll(board, [], { ids, after: BoardViews.anchorBefore(group, edge === 'top' ? 0 : group.items.length, ids) })
}

/** A board that filters by another project captures into it; without one, into the project the page or the open thread is in. */
const captureProject = (board: BacklogModel, view: BoardView) =>
  view.project === board.view.project
    ? {}
    : { dumpProject: view.project === '' ? startingProject() : view.project === BoardViews.noProject ? '' : view.project }

/** The view the address bar names: a board already read into the feed asks triage, as a pick of Feed does. */
const showUrlView = (board: BacklogModel, view: BoardView): BoardStep => ({
  model: { ...board, view, ...captureProject(board, view) },
  commands: view.layout === 'feed' && board.view.layout !== 'feed' && board.available === 'on' ? [SuggestTriage.make()] : [],
})

const writeView = (board: BacklogModel, view: BoardView): BoardStep => ({
  model: { ...board, view, viewPicked: true, ...captureProject(board, view) },
  commands: [boardUrl.save(BoardViews.toParams(view)), ...(view.layout === 'feed' && board.view.layout !== 'feed' ? [SuggestTriage.make()] : [])],
})

const vertical = new Map<string, 'up' | 'down'>([
  ['ArrowDown', 'down'],
  ['j', 'down'],
  ['J', 'down'],
  ['ArrowUp', 'up'],
  ['k', 'up'],
  ['K', 'up'],
])
const horizontal = new Map<string, 'left' | 'right'>([
  ['ArrowLeft', 'left'],
  ['ArrowRight', 'right'],
])

/** The keys the board answers, Linear's set (plugins/backlog/README.md L8); anything else is left to the page. */
const onKey = (current: BacklogModel, key: { key: string; shift: boolean; mod: boolean; alt: boolean; editable: boolean; at: string }): BoardStep => {
  const board = key.at === '' || key.at === current.caret ? current : { ...current, caret: key.at }
  if (key.key === 'Escape') {
    if (board.display || board.overflow || board.itemMenu) return stay({ ...board, display: false, overflow: false, itemMenu: false })
    if (board.menu !== null) return stay({ ...board, menu: null, menuText: '' })
    if (board.confirming !== null) return stay({ ...board, confirming: null })
    if (board.selected !== '') return stay({ ...board, selected: '', detail: null })
    return stay({ ...board, picked: [] })
  }
  if (key.editable) return stay(board)
  if (board.menu !== null && /^\d$/u.test(key.key)) {
    const choice = digitChoice(board, Number(key.key))
    return choice === undefined ? stay(board) : chooseFromMenu(board, choice)
  }
  const list = board.view.layout !== 'board'
  const direction = vertical.get(key.key)
  if (direction !== undefined) {
    if (key.alt && key.shift) return toEdge(board, direction === 'up' ? 'top' : 'bottom')
    const groups = groupsOf(board)
    const next = list ? BoardViews.neighbourInList(groups, board.caret, direction) : BoardViews.neighbourIn(groups, board.caret, direction)
    return caretTo(board, next, key.shift)
  }
  const sideways = horizontal.get(key.key)
  if (sideways !== undefined && !list) {
    // Shift+←/→ on a status board moves the caret's item one column, the board's keyboard move.
    if (key.shift && board.view.group === 'status') {
      const item = board.items.find(each => each.id === board.caret)
      const index = board.columns.findIndex(column => column.id === item?.status)
      const status = index === -1 ? undefined : board.columns[index + (sideways === 'left' ? -1 : 1)]?.id
      return item === undefined || status === undefined ? stay(board) : moveOrConfirm(board, item.id, status)
    }
    return caretTo(board, BoardViews.neighbourIn(groupsOf(board), board.caret, sideways), false)
  }
  if (key.mod && key.key.toLowerCase() === 'a') return stay({ ...board, picked: shownIds(board) })
  if (key.mod && key.key.toLowerCase() === 'b') return writeView(board, { ...board.view, layout: board.view.layout === 'board' ? 'list' : 'board' })
  if (key.mod || key.alt) return stay(board)
  if (key.key.toLowerCase() === 'x') return board.caret === '' ? stay(board) : stay({ ...board, picked: toggled(board.picked, board.caret) })
  if (key.key === ' ')
    return board.caret === '' ? stay(board) : openItem(board, board.selected === board.caret && board.open === 'peek' ? '' : board.caret, 'peek')
  if (key.key === 'Enter') return board.caret === '' ? stay(board) : openItem(board, board.caret, 'page')
  if (key.key === 'V') return stay({ ...board, display: !board.display })
  const menu = menuKeys.get(key.key)
  if (menu !== undefined) return openMenu(board, menu)
  if (key.key === 'c') return openCapture(board, '')
  return stay(board)
}

const menuKeys = new Map<string, MenuKind>([
  ['s', 'status'],
  ['p', 'priority'],
  ['a', 'assignee'],
  ['l', 'labels'],
  ['E', 'estimate'],
  ['D', 'due'],
])

/** New and c focus the dock without changing a previous column choice. */
const openCapture = (board: BacklogModel, status: string): BoardStep => ({
  model: { ...board, capture: status === '' ? board.capture : status, display: false, overflow: false },
  commands: [HtmlCommand.focus(ComposerField, () => BacklogMessage.Focused())],
})

/** Opens `id` as a page or a peek ('' closes it); the same item already open only changes how it shows. */
const openItem = (board: BacklogModel, id: string, open: BacklogModel['open']): BoardStep => {
  if (id === '') return stay({ ...board, selected: '', detail: null })
  if (id === board.selected) return stay({ ...board, open })
  return { model: { ...board, selected: id, open, detail: null, comment: '', picture: null, pictures: {}, itemMenu: false }, commands: [LoadItem.make({ id })] }
}

/**
 * The renamed title, saved through the same write as every other field: a line break typed or pasted reads as a space,
 * an unchanged one only closes the field, and an empty one keeps it open (the sheet says why).
 */
const retitled = (board: BacklogModel): BoardStep => {
  const retitling = board.retitling
  if (retitling === null) return stay(board)
  const title = retitling.title.replace(/\s+/gu, ' ').trim()
  if (title === '') return stay(board)
  const item = board.items.find(each => each.id === retitling.id)
  if (item === undefined || item.title === title) return stay({ ...board, retitling: null })
  return writeAll({ ...board, retitling: null }, [{ id: retitling.id, change: { _tag: 'Title', title } }], null)
}

/** A property menu opens on the targets; one that takes text focuses its field. */
const openMenu = (board: BacklogModel, menu: MenuKind): BoardStep => {
  if (targets(board).length === 0) return stay({ ...board, error: 'pick an item first: j/k move, x picks' })
  const first = board.items.find(item => item.id === targets(board)[0])
  const prefill = {
    status: '',
    priority: '',
    assignee: first?.assignee?.id ?? '',
    labels: '',
    estimate: first?.estimate === null || first?.estimate === undefined ? '' : String(first.estimate),
    due: first?.dueOn ?? '',
  }[menu]
  const opened = { ...board, menu, menuText: prefill, error: '' }
  return menu === 'status' || menu === 'priority' ? stay(opened) : { model: opened, commands: [HtmlCommand.focus(MenuField, () => BacklogMessage.Focused())] }
}

/** A click: Shift picks the range from the caret, Cmd/Ctrl toggles one, a plain click opens the item's page (Linear). */
const onClick = (board: BacklogModel, click: { id: string; shift: boolean; mod: boolean }): BoardStep => {
  if (click.mod) return stay({ ...board, caret: click.id, picked: toggled(board.picked, click.id) })
  if (click.shift && board.caret !== '') {
    const ids = shownIds(board)
    const [from, to] = [ids.indexOf(board.caret), ids.indexOf(click.id)].toSorted((left, right) => left - right)
    return stay({ ...board, caret: click.id, picked: [...new Set([...board.picked, ...ids.slice(from, (to ?? from ?? 0) + 1)])] })
  }
  return openItem({ ...board, caret: click.id, picked: [] }, click.id, 'page')
}

/** The page's ↑ and ↓ (Linear's issue page): the item before or after the open one, in the order the view draws them. */
const stepItem = (board: BacklogModel, by: -1 | 1): BoardStep => {
  const ids = shownIds(board)
  const next = ids[ids.indexOf(board.selected) + by]
  return next === undefined ? stay(board) : caretTo({ ...board, caret: board.selected }, next, false)
}

/** What the board's view helpers draw with: the panel's element vocabulary, and the Model they read. */
interface Board {
  readonly h: Html.H<BacklogMessage>
  readonly model: BacklogModel
  /** What each project the board knows is called, by its folder. */
  readonly projects: ReturnType<typeof projectNames>
  /** How many items each started thread is for, by its id. */
  readonly threadItems: ReadonlyMap<string, number>
}

const cost = (micros: number) => `$${(micros / 1_000_000).toFixed(4)}`

/** The projects the board can filter by: the ones its items are in, and the one it filters by already (a link's). */
const knownProjects = (model: BacklogModel): Board['projects'] => {
  const current = model.view.project
  const paths = BoardViews.projects(model.items)
  return projectNames(current === '' || current === BoardViews.noProject || paths.includes(current) ? paths : [...paths, current])
}

const shows = (model: BacklogModel, property: (typeof BoardViews.properties)[number]) => model.view.props.includes(property)

const categoryOf = (model: BacklogModel, status: string): ColumnCategory => model.columns.find(column => column.id === status)?.category ?? 'todo'

/** The categories a tracker calls closed: an item there is done or dropped, and its issue is closed on the tracker's side. */
const closedCategory: ReadonlyArray<ColumnCategory> = ['done', 'dropped']

const columnName = (model: BacklogModel, status: string) => model.columns.find(column => column.id === status)?.name ?? status

/** How long ago, in the feed's activity line: `now`, `5m`, `3h`, `2d`. */
const ago = (at: number, now: number) => {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  return days < 7 ? `${days}d` : BoardWords.date(at)
}

/** A due day already behind the board's read: the chip turns to the danger ink, as Linear's overdue date does. */
const overdue = (model: BacklogModel, day: string) => {
  const today = new Date(model.readAt)
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  return model.readAt > 0 && day < stamp
}

const statusGlyph = (h: Html.H<BacklogMessage>, model: BacklogModel, status: string) =>
  h.span.class(Glyphs.status[categoryOf(model, status)]).attr('aria-hidden', 'true').children()

const priorityGlyph = (h: Html.H<BacklogMessage>, priority: Priority) => h.span.class(Glyphs.priority[priority]).attr('aria-hidden', 'true').children()

const avatar = (h: Html.H<BacklogMessage>, who: { readonly id: string; readonly kind: string }) =>
  h.span
    .class(styles.avatar)
    .attr('data-agent', String(who.kind === 'agent'))
    .attr('data-tip', who.id)
    .children(who.id.replace(/^agent:/u, '').slice(0, 1))

/** What the board calls a project: its folder's name, and the parents that tell it from another folder of that name. */
const projectLabel = (projects: Board['projects'], path: string) => {
  const { name, suffix } = projects.get(path) ?? projectName(path)
  return suffix === '' ? name : `${name} · ${suffix}`
}

/** The chips a card or row carries, the ones the display options keep, in Linear's order. */
const chipsOf = ({ h, model, projects }: Board, item: Item, options: { readonly priority: boolean }) => {
  const progress = BoardViews.subProgress(model.columns, model.items, item.id)
  return [
    ...(options.priority && shows(model, 'priority') && item.priority !== 'none'
      ? [
          h.span
            .class(styles.chip)
            .attr('aria-label', `Priority ${item.priority}`)
            .attr('data-tip', BoardWords.priorities[item.priority])
            .children(priorityGlyph(h, item.priority)),
        ]
      : []),
    // A board filtered by a project says it once, in its header.
    ...(shows(model, 'project') && item.project !== null && model.view.project === ''
      ? [
          h.span
            .class(styles.chip)
            .attr('data-item-project', item.project)
            .attr('data-tip', item.project)
            .attr('aria-label', `Project ${projectLabel(projects, item.project)}`)
            .children(h.span.class(iconMasks.folder).attr('aria-hidden', 'true'), h.span.class(truncate).children(projectLabel(projects, item.project))),
        ]
      : []),
    ...(shows(model, 'labels') ? item.tags.map(tag => h.span.class(styles.chip).children(h.span.class(styles.labelDot).children(), tag)) : []),
    ...(shows(model, 'estimate') && item.estimate !== null
      ? [h.span.class(styles.chip).attr('aria-label', `${item.estimate} points`).children(h.span.class(Glyphs.mark.estimate).children(), String(item.estimate))]
      : []),
    ...(shows(model, 'due') && item.dueOn !== null
      ? [
          h.span
            .class(overdue(model, item.dueOn) ? styles.chipOverdue : styles.chip)
            .attr('aria-label', `Due ${item.dueOn}`)
            .children(h.span.class(Glyphs.mark.calendar).children(), BoardWords.day(item.dueOn)),
        ]
      : []),
    ...(shows(model, 'subs') && progress.total > 0
      ? [
          h.span
            .class(styles.chip)
            .attr('aria-label', `${progress.done} of ${progress.total} sub-items done`)
            .children(h.span.class(Glyphs.progress(progress.done, progress.total)).children(), `${progress.done}/${progress.total}`),
        ]
      : []),
    ...(item.claim === null ? [] : [h.span.class(styles.chip).children(h.span.class(Glyphs.status.doing).children(), `${item.claim.holder.id} working`)]),
  ]
}

/** Keys that reach the board's update: the ones it answers; any other keeps its default (typing, tabbing, scrolling). */
const answered = new Set([
  'Escape',
  'ArrowDown',
  'ArrowUp',
  'ArrowLeft',
  'ArrowRight',
  'j',
  'J',
  'k',
  'K',
  'x',
  'X',
  ' ',
  'Enter',
  'V',
  's',
  'p',
  'a',
  'A',
  'l',
  'E',
  'D',
  'c',
  'b',
  'B',
])

/** A key as the board's Message, or nothing when the board leaves it to the page. */
const keyHandler =
  (model: BacklogModel, at: string) =>
  ({ key, shift, ctrl, meta, alt, editable }: Html.KeyPayload): BacklogMessage | undefined => {
    // An open card menu owns the keys: Escape closes it and leaves the picks it was opened for.
    if (model.cardMenu !== null) return undefined
    if (model.menu === null && !alt && !shift && meta !== ctrl) {
      const layout = BoardViews.layouts[Number(key) - 1]
      if (layout !== undefined) return BacklogMessage.Viewed({ view: { ...model.view, layout } })
    }
    if ((meta || ctrl || alt) && /^\d$/u.test(key)) return undefined
    const digit = model.menu !== null && /^\d$/u.test(key)
    if (!answered.has(key) && !digit) return undefined
    if (editable && key !== 'Escape') return undefined
    // Enter and Space peek a card; anywhere else on the board they belong to the focused control (New, Display, a tab).
    if (at === '' && (key === 'Enter' || key === ' ')) return undefined
    if (key === 'Escape' && !escapable(model)) return undefined
    return BacklogMessage.Keyed({ key, shift, mod: meta || ctrl, alt, editable, at })
  }

/** Whether Escape has something to close: a menu, a popover, the composer, the peek or a pick. */
const escapable = (model: BacklogModel) =>
  model.menu !== null || model.confirming !== null || model.selected !== '' || model.picked.length > 0 || model.display || model.overflow

const cardLabel = (item: Item) =>
  `b:${item.id} ${item.title}, ${item.status}${item.attention === 'none' ? '' : `, needs ${item.attention}`}. j and k move between items, x picks, s sets the status.`

/** The button that carries one item: draggable, focusable by the caret, its key and click wired to the board. */
const itemControl = ({ h, model }: Board, item: Item, group: Group, className: string) =>
  h.button
    .attr('id', `backlog-card-${item.id}`)
    .attr('type', 'button')
    .class(className)
    .ref(cardRef(item.id))
    .draggable({ [dragType]: item.id }, { effectAllowed: 'move' })
    .on('dragstart', () => BacklogMessage.Dragged({ id: item.id, from: group.key }))
    .on('dragend', ({ dropped }) => BacklogMessage.Dropped({ completed: dropped }))
    .on('click', ({ shift, meta, ctrl }) => BacklogMessage.Clicked({ id: item.id, shift, mod: meta || ctrl }))
    // A key on a focused card acts on that card, whichever way the focus got there (Tab, a click, the caret).
    .on('keydown', keyHandler(model, item.id), { preventDefault: true })
    .attr('data-selected', String(item.id === model.selected))
    .attr('data-caret', String(item.id === model.caret))
    // The page's long press sends a `contextmenu` with no point (`shell/row-press.ts`); Android may send its own first.
    .on(
      'contextmenu',
      ({ x, y, pointerType }) => {
        const held = pointerType === 'touch' || (x === 0 && y === 0)
        return BacklogMessage.CardMenuOpened({ id: item.id, x: held ? 0 : x, y: held ? 0 : y, held })
      },
      { preventDefault: true },
    )
    // A finger held on the card asks for this menu too, not for the page's sheet of the item's operations.
    .attr('data-press-menu', '')
    .attr('data-threads', String(Math.min(threadsOf(item).length, 2)))
    .attr('data-picked', String(model.picked.includes(item.id)))
    .attr('data-carried', String(model.dragging.includes(item.id)))
    .attr('aria-pressed', String(model.picked.includes(item.id)))
    .attr('aria-label', cardLabel(item))

const dropSlot = (h: Html.H<BacklogMessage>, item: Item, group: Group, after: string) =>
  h.li
    .key(`${group.key}-${item.id}`)
    .class(classes(styles.relativeSlot, 'group'))
    .dropTarget({ accepts: [dragType], dropEffect: 'move' })
    .on('drop', ({ y, height }) => BacklogMessage.DroppedOn({ group: group.key, before: y < height / 2 ? item.id : after }))

const countOf = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/**
 * The threads started on an item, one press away: its newest, then `+n` for a list of the earlier ones. They sit beside
 * the card's own button, never in it, so a press opens the thread and not the item.
 */
const threadChips = ({ h, model, threadItems }: Board, item: Item, place: 'card' | 'row' | 'feed') => {
  const threads = threadsOf(item)
  const newest = threads[0]
  if (newest === undefined) return []
  const shared = threadItems.get(newest.target) ?? 1
  const label = `Open the thread started on b:${item.id}${shared > 1 ? `, shared by ${shared} items` : ''}`
  const menuShown = model.cardMenu?.threads === true && model.cardMenu.id === item.id
  return [
    h.span
      .key('threads')
      .class(styles.threads[place])
      .children(
        h.button
          .attr('type', 'button')
          .attr('id', `backlog-thread-${item.id}`)
          .class(styles.threadButton)
          .attr('aria-label', label)
          .attr('data-tip', label)
          .on('click', () => BacklogMessage.OpenThread({ threadId: newest.target }))
          .children(
            h.span
              .class(styles.threadChip)
              .children(
                h.span.class(iconMasks.chat).attr('aria-hidden', 'true').children(),
                h.span.class(place === 'row' ? styles.wideOnly : '').children(place === 'row' || shared === 1 ? 'Thread' : `Thread · ${shared} items`),
              ),
          ),
        ...(threads.length === 1
          ? []
          : [
              h.button
                .attr('type', 'button')
                .attr('id', `backlog-threads-${item.id}`)
                .class(styles.threadButton)
                .attr('aria-haspopup', 'menu')
                .attr('aria-expanded', String(menuShown))
                .attr('aria-label', `All ${threads.length} threads started on b:${item.id}`)
                .on('click', () => BacklogMessage.ThreadsMenuOpened({ id: item.id }))
                .children(h.span.class(styles.threadChip).children(`+${threads.length - 1}`)),
            ]),
      ),
  ]
}

/** Linear's card: the id and the assignee, the title, then the property chips; `…` on hover opens its properties. */
const card = (board: Board, item: Item, group: Group, after: string) => {
  const { h, model } = board
  return dropSlot(h, item, group, after).children(
    itemControl(board, item, group, styles.card).children(
      h.span
        .class(styles.cardTop)
        .children(
          ...(shows(model, 'id') ? [h.span.class(styles.cardId).children(`b:${item.id}`)] : []),
          ...(item.external === null ? [] : [h.span.class(styles.cardId).children(item.external.key)]),
          h.span.class(styles.spacer).children(),
          ...(shows(model, 'assignee') && item.assignee !== null ? [avatar(h, item.assignee)] : []),
        ),
      h.span
        .class(styles.titleRow)
        .children(
          ...(item.attention === 'none'
            ? []
            : [
                h.span
                  .class(styles.glyphSeat)
                  .attr('data-mark', 'attention')
                  .attr('data-tip', `Needs ${item.attention}`)
                  .children(h.span.class(Glyphs.mark.diamond).children()),
              ]),
          ...(model.view.group === 'status' ? [] : [h.span.class(styles.glyphSeat).children(statusGlyph(h, model, item.status))]),
          h.span.class(classes(markdownProse, styles.cardTitle)).children(...InlineMarkdown(h, item.title)),
        ),
      h.span.class(styles.chips).children(...chipsOf(board, item, { priority: true })),
    ),
    h.button
      .attr('type', 'button')
      .attr('id', `backlog-props-${item.id}`)
      .class(styles.cardMenu)
      .attr('aria-label', `Properties of b:${item.id}`)
      .on('click', () => BacklogMessage.CardMenu({ id: item.id }))
      .children(h.span.class(iconMasks.dots).children()),
    ...threadChips(board, item, 'card'),
  )
}

/** Linear's list row: priority, id, status, title, then chips, assignee and the day it was made. */
const row = (board: Board, item: Item, group: Group, after: string) => {
  const { h, model } = board
  return dropSlot(h, item, group, after).children(
    itemControl(board, item, group, styles.row).children(
      shows(model, 'priority') ? priorityGlyph(h, item.priority) : h.span.children(),
      h.span.class(styles.rowId).children(shows(model, 'id') ? `b:${item.id}` : ''),
      statusGlyph(h, model, item.status),
      h.span
        .class(styles.titleRow)
        .children(
          ...(item.attention === 'none'
            ? []
            : [h.span.class(styles.glyphSeat).attr('data-mark', 'attention').children(h.span.class(Glyphs.mark.diamond).children())]),
          h.span.class(classes(markdownProse, styles.rowTitle)).children(...InlineMarkdown(h, item.title)),
        ),
      h.span
        .class(styles.rowEnd)
        .children(
          h.span.class(styles.rowChips).children(...chipsOf(board, item, { priority: false })),
          ...(item.external === null ? [] : [h.span.class(styles.cardId).children(item.external.key)]),
          ...(shows(model, 'assignee') && item.assignee !== null ? [avatar(h, item.assignee)] : []),
          h.span.class(styles.rowDate).children(BoardWords.date(item.createdAt)),
        ),
    ),
    ...threadChips(board, item, 'row'),
  )
}

/** A group's leading glyph: the column's status circle, a priority mark, or nothing for the other groupings. */
const groupGlyph = (h: Html.H<BacklogMessage>, model: BacklogModel, group: Group) => {
  if (model.view.group === 'status') return [statusGlyph(h, model, group.key)]
  if (model.view.group === 'priority') {
    const priority = BoardViews.priorities.find(each => each === group.key)
    return priority === undefined ? [] : [priorityGlyph(h, priority)]
  }
  return []
}

const chevron = (h: Html.H<BacklogMessage>, group: Group) =>
  h.button
    .attr('type', 'button')
    .attr('id', `backlog-fold-${group.key}`)
    .class(styles.iconButton)
    .attr('aria-expanded', String(!group.collapsed))
    .attr('aria-label', `${group.collapsed ? 'Show' : 'Fold'} ${group.title}`)
    .on('click', () => BacklogMessage.GroupToggled({ key: group.key }))
    .children(h.span.class(group.collapsed ? iconMasks.chevron : iconMasks.chevronDown).children())

/** A group's `+`: a new item that lands in it. Only a status group has a place to land; the others add to the inbox. */
const addInGroup = (h: Html.H<BacklogMessage>, model: BacklogModel, group: Group) =>
  h.button
    .attr('type', 'button')
    .attr('id', `backlog-add-${group.key}`)
    .class(styles.iconButton)
    .attr('aria-label', `New item in ${group.title}`)
    .attr('data-tip', 'New item')
    .on('click', () => BacklogMessage.CaptureOpened({ status: model.view.group === 'status' ? group.key : '' }))
    .children(h.span.class(iconMasks.plus).children())

// Every group counts its items, an empty one 0, as Linear's column headers do.
const groupCounts = (h: Html.H<BacklogMessage>, model: BacklogModel, group: Group) => [
  h.span.class(styles.count).children(String(group.items.length)),
  ...(group.estimate === 0 || !shows(model, 'estimate') ? [] : [h.span.class(styles.count).attr('data-tip', 'Points').children(`· ${group.estimate} pt`)]),
]

const column = (board: Board, group: Group) => {
  const { h, model } = board
  const drop = (className: string) =>
    h.section
      .class(className)
      .key(group.key)
      .attr('id', `backlog-column-${group.key}`)
      .dropTarget({ accepts: [dragType], dropEffect: 'move' })
      .on('drop', () => BacklogMessage.DroppedOn({ group: group.key, before: '' }))
      .attrs(boardLane.attributes({ carried: model.dragging.length > 0 }))
      .attr('aria-label', `${group.title}, ${group.items.length} items`)
  if (group.collapsed)
    return drop(styles.folded).children(
      chevron(h, group),
      ...groupGlyph(h, model, group),
      h.span.class(styles.count).children(String(group.items.length)),
      h.span.class(styles.foldedName).children(group.title),
    )
  return drop(styles.column).children(
    h.div
      .class(styles.columnHead)
      .children(
        chevron(h, group),
        ...groupGlyph(h, model, group),
        h.h3.class(styles.columnName).children(group.title),
        ...groupCounts(h, model, group),
        h.span.class(styles.spacer).children(),
        addInGroup(h, model, group),
      ),
    h.ul.class(styles.cards).children(
      ...(group.items.length === 0
        ? [
            h.li.key(`${group.key}-empty`).children(
              h.button
                .attr('type', 'button')
                .attr('id', `backlog-empty-${group.key}`)
                .class(styles.emptyColumn)
                .on('click', () => BacklogMessage.CaptureOpened({ status: model.view.group === 'status' ? group.key : '' }))
                .children(h.span.class(iconMasks.plus).children(), 'No items'),
            ),
          ]
        : group.items.map((item, index) => card(board, item, group, group.items[index + 1]?.id ?? ''))),
    ),
  )
}

const listSection = (board: Board, group: Group) => {
  const { h, model } = board
  return h.section
    .key(group.key)
    .attr('id', `backlog-column-${group.key}`)
    .class(styles.section)
    .dropTarget({ accepts: [dragType], dropEffect: 'move' })
    .on('drop', () => BacklogMessage.DroppedOn({ group: group.key, before: '' }))
    .attrs(boardLane.attributes({ carried: model.dragging.length > 0 }))
    .attr('aria-label', `${group.title}, ${group.items.length} items`)
    .children(
      h.div
        .class(styles.sectionHead)
        .children(
          chevron(h, group),
          ...groupGlyph(h, model, group),
          h.h3.class(styles.columnName).children(group.title),
          ...groupCounts(h, model, group),
          h.span.class(styles.spacer).children(),
          addInGroup(h, model, group),
        ),
      group.collapsed
        ? h.ul.class(styles.rows).children()
        : h.ul.class(styles.rows).children(...group.items.map((item, index) => row(board, item, group, group.items[index + 1]?.id ?? ''))),
    )
}

/** The suggestion triage has for an item, worded for the person: what accepting does, and why. */
const suggestionOf = (model: BacklogModel, id: string) => {
  const entry = model.suggestions.find(each => each.id === id)
  if (entry === undefined) return undefined
  if (entry.outcome === 'accepted')
    return `Move to ${columnName(model, model.columns.find(column => column.category === 'todo')?.id ?? 'todo')} · ${entry.reason}`
  if (entry.outcome === 'duplicate') return `Flag as a ${entry.reason}`
  return undefined
}

const prose = (h: Html.H<BacklogMessage>, text: string, className: string) => h.div.class(classes(markdownProse, className)).children(...markdownNodes(h, text))

/** One feed entry (dshfiles' `FeedEntry`): time, status, the rendered title, a preview, chips, a suggestion, activity. */
const feedEntry = (board: Board, item: Item, timeShown: boolean) => {
  const { h, model } = board
  const suggestion = suggestionOf(model, item.id)
  const closed = closedCategory.includes(categoryOf(model, item.status))
  const group: Group = { key: 'feed', title: 'Feed', items: [], estimate: 0, collapsed: false }
  const preview = item.body.trim().slice(0, 600)
  return h.article
    .key(`feed-${item.id}`)
    .class(styles.entry)
    .attr('data-selected', String(item.id === model.selected))
    .children(
      h.span
        .class(styles.entryTime)
        .attr('data-tip', new Date(item.updatedAt).toISOString())
        .children(timeShown ? BoardWords.clock(item.updatedAt) : ''),
      h.span
        .class(styles.entryGlyph)
        .attr('data-tip', columnName(model, item.status))
        .children(statusGlyph(h, model, item.status)),
      h.div.class(styles.entryBody).children(
        itemControl(board, item, group, styles.entryTitle)
          .attr('data-closed', String(closed))
          .children(
            ...(item.attention === 'none'
              ? []
              : [h.span.class(styles.glyphSeat).attr('data-mark', 'attention').children(h.span.class(Glyphs.mark.diamond).children())]),
            h.span.class(classes(markdownProse, styles.inlineProse)).children(...InlineMarkdown(h, item.title)),
          ),
        ...(preview === '' ? [] : [prose(h, preview, styles.preview)]),
        h.div
          .class(styles.chips)
          .children(
            ...(item.priority === 'none' ? [] : [h.span.class(styles.chip).children(priorityGlyph(h, item.priority), BoardWords.priorities[item.priority])]),
            ...chipsOf(board, item, { priority: false }),
            ...(item.links.length === 0
              ? []
              : [
                  h.span
                    .class(styles.chip)
                    .attr('aria-label', `${item.links.length} links`)
                    .children(h.span.class(iconMasks.link).children(), String(item.links.length)),
                ]),
            ...(item.external === null ? [] : [h.span.class(styles.chip).children(item.external.key)]),
            ...threadChips(board, item, 'feed'),
          ),
        ...(suggestion === undefined
          ? []
          : [
              h.div
                .attr('id', `backlog-suggestion-${item.id}`)
                .class(styles.suggestion)
                .attr('role', 'group')
                .attr('aria-label', `Triage suggestion for b:${item.id}`)
                .children(
                  h.span.class(Glyphs.mark.wand).attr('aria-hidden', 'true').children(),
                  h.span.class(styles.suggestionText).children(suggestion),
                  Button(h, { props: { type: 'button' }, onPress: BacklogMessage.SuggestionAnswered({ id: item.id, accept: true }) })
                    .attr('id', `backlog-accept-${item.id}`)
                    .class(buttonClasses.secondarySm)
                    .children('Accept'),
                  Button(h, { props: { type: 'button' }, onPress: BacklogMessage.SuggestionAnswered({ id: item.id, accept: false }) })
                    .attr('id', `backlog-dismiss-${item.id}`)
                    .class(buttonClasses.ghostSm)
                    .children('Dismiss'),
                ),
            ]),
        h.p
          .class(styles.activityLine)
          .children(
            h.span.class(styles.activityRule).children(),
            h.span.class(truncate).children(`${item.createdBy.id} · ${item.revision > 1 ? 'updated' : 'captured'} ${ago(item.updatedAt, model.readAt)}`),
          ),
      ),
    )
}

/** What the draft will make, before it is sent: dshfiles' live triage chips, read by the capture's own grammar. */
const parsedChips = (h: Html.H<BacklogMessage>, text: string) => {
  const items = Capture.parse(text)
  if (items.length === 0) return []
  const first = items[0]
  if (items.length > 1)
    return [
      h.span.children(`${items.length} items`),
      ...[...new Set(items.flatMap(item => item.tags))].map(tag => h.span.class(styles.chip).children(h.span.class(styles.labelDot).children(), tag)),
    ]
  return first === undefined
    ? []
    : [
        ...(first.priority === undefined ? [] : [h.span.class(styles.chip).children(priorityGlyph(h, first.priority), BoardWords.priorities[first.priority])]),
        ...first.tags.map(tag => h.span.class(styles.chip).children(h.span.class(styles.labelDot).children(), tag)),
        ...(first.body === '' ? [] : [h.span.children('with a description')]),
      ]
}

/**
 * The page's thread composer, lent to the board (`@notrecode/web-plugin/composer`, owner round 28 item 12): the same
 * field, references drawn as chips, its `@` list (threads, files, skills, projects, items) and its `/` and `+` commands.
 * Enter sends, Shift+Enter breaks the line, Escape is `escape` (the popover closes); a key the list owns never reaches
 * here, so a pick in the list never sends.
 */
const lentComposer = (
  h: Html.H<BacklogMessage>,
  options: {
    readonly id: string
    readonly placeholder: string
    readonly value: string
    readonly drafted: (value: string) => BacklogMessage
    readonly attached?: boolean
    readonly send: BacklogMessage
    readonly escape: BacklogMessage | undefined
    readonly above: View.Children<BacklogMessage>
    readonly bar: View.Children<BacklogMessage>
  },
) => {
  const menuId = `${options.id}-mentions`
  return h.div.class(styles.composerHost).children(
    h.div
      .attr('data-part', 'mentions')
      .attr('data-thread', '')
      .attr('data-menu-id', menuId)
      .onMount(PluginComposer.Completion(options.id === 'backlog-dump' ? { editor: options.id } : {}).pipe(Mount.map(() => Component.noop))),
    h.form
      .attr('id', `${options.id}-form`)
      .attr('data-part', 'composer-card')
      .class(classes(styles.composer, styles.composerCard))
      .on('submit', () => options.send)
      .children(
        PluginComposer.Editor(h)
          .attr('id', options.id)
          .attr('data-part', 'composer-editor')
          .ref(ComposerField)
          .class(classes(styles.composerField, PluginComposer.field))
          .attr('placeholder', options.placeholder)
          .attr('aria-label', options.placeholder)
          .value(options.value)
          .on(composerDrafted, ({ value }) => options.drafted(value))
          .on(
            'keydown',
            ({ key, shift, alt, composing }) => {
              if (composing) return undefined
              if (key === 'Enter' && !shift && !alt) return options.send
              if (key === 'Escape') return options.escape
              return undefined
            },
            { preventDefault: true },
          ),
        ...options.above,
        h.div.class(styles.composerBar).children(
          h.button
            .attr('type', 'button')
            .attr('id', `${options.id}-more`)
            .class(styles.iconButton)
            .attr('aria-label', 'Mention or run a command')
            .on('click', () => BacklogMessage.Browsed({ menuId }))
            .children(h.span.class(iconMasks.plus).children()),
          ...options.bar,
          h.button
            .attr('type', 'submit')
            .attr('id', `${options.id}-send`)
            .class(styles.send)
            .attr('aria-label', 'Send')
            .attr('disabled', options.value.trim() === '' && !options.attached ? '' : undefined)
            .children(h.span.class(iconMasks.send).children()),
        ),
      ),
  )
}

/**
 * dshfiles' capture box on the lent composer: what the draft makes (kind, priority, tags, refs) as chips under the field,
 * the column its items land in, the project they belong to, and the grammar's hints.
 */
const destination = (model: BacklogModel) =>
  model.view.layout === 'feed' ? '' : (model.capture ?? model.columns.find(column => column.category === 'todo')?.id ?? '')

/**
 * The project the composer starts on, read once at mount: the project the board shows (the page's project scope, while it
 * is on), else the project of the open thread, else none. The chip lets the person pick another one or clear it.
 */
const startingProject = (): string => {
  const scoped = scopedProject.current()
  if (scoped !== undefined && scoped !== '') return scoped
  return pageScope.tab() ?? ''
}

/** The threads plugin's folder picker, the one the other views use, as the composer's project chip. */
const projectChip = (h: Html.H<BacklogMessage>, project: string) =>
  h.span
    .key('capture-project')
    .attr('data-capture-project', '')
    .children(
      ProjectPicker(h, {
        key: 'capture-project',
        props: { id: 'backlog-dump-project', mode: 'choose', project, threadId: '' },
        onEmit: event => (event._tag === 'Chose' ? BacklogMessage.CaptureProjectChose({ project: event.project }) : undefined),
      }),
    )

const composer = ({ h, model }: Board) => {
  const text = model.dump
  const target = destination(model)
  const landing = target === '' ? (model.columns[0]?.id ?? '') : target
  return h.div.attr('id', 'backlog-capture').children(
    lentComposer(h, {
      id: 'backlog-dump',
      placeholder: model.view.layout === 'feed' ? 'Capture an item, or paste a list' : 'Title, then a description',
      value: text,
      drafted: value => BacklogMessage.DumpDrafted({ value }),
      send: BacklogMessage.Dumped(),
      escape: BacklogMessage.CaptureClosed(),
      above:
        text.trim() === ''
          ? []
          : [
              h.div
                .attr('id', 'backlog-parsed')
                .class(styles.parsed)
                .children(...parsedChips(h, text)),
            ],
      bar: [
        ...(model.refused.length === 0
          ? []
          : [
              Button(h, { props: { type: 'button' }, onPress: BacklogMessage.RestoreDraft() })
                .attr('id', 'backlog-restore')
                .class(buttonClasses.secondarySm)
                .children('Switch draft'),
            ]),
        projectChip(h, model.dumpProject),
        h.span.class(styles.chip).children(statusGlyph(h, model, landing), columnName(model, landing)),
        h.span
          .class(styles.hints)
          .children(
            h.span.class(styles.kbd).children('↵'),
            'add',
            h.span.class(styles.kbd).children('⇧↵'),
            'new line ·',
            h.span.class(styles.tokenKind).children('bug:'),
            h.span.class(styles.tokenPriority).children('!1'),
            h.span.class(styles.tokenTag).children('#tag'),
            h.span.class(styles.tokenRef).children('@'),
          ),
      ],
    }),
  )
}

/** The feed: one entry per item, oldest first under one heading per day, the composer docked under the newest. */
const feed = (board: Board) => {
  const { h, model } = board
  const items = [...new Map(groupsOf(model).flatMap(group => group.items.map(item => [item.id, item] as const))).values()]
  const sections = BoardViews.feed(items, model.readAt)
  return h.div.class(styles.feed).children(
    h.div
      .key('feed-list')
      .class(styles.feedScroll)
      .attr('role', 'feed')
      .attr('aria-label', 'Backlog feed')
      .children(
        h.div
          .class(styles.feedLane)
          .children(
            ...(items.length === 0 ? emptyView(board) : []),
            ...sections.flatMap(section => [
              h.div.key(`day-${section.title}`).class(styles.daySeparator).attr('role', 'separator').children(section.title),
              ...section.items.map((item, index) =>
                feedEntry(board, item, index === 0 || BoardWords.clock(section.items[index - 1]?.updatedAt ?? 0) !== BoardWords.clock(item.updatedAt)),
              ),
            ]),
          ),
      ),
  )
}

const propertyNames = {
  id: 'ID',
  priority: 'Priority',
  assignee: 'Assignee',
  project: 'Project',
  labels: 'Labels',
  estimate: 'Estimate',
  due: 'Due date',
  subs: 'Sub-items',
} satisfies Record.ReadonlyRecord<(typeof BoardViews.properties)[number], string>

const groupingNames = {
  status: 'Status',
  priority: 'Priority',
  assignee: 'Assignee',
  label: 'Label',
  parent: 'Parent',
  none: 'No grouping',
} satisfies Record.ReadonlyRecord<(typeof BoardViews.groupings)[number], string>
const orderingNames = { manual: 'Manual', priority: 'Priority', created: 'Created', updated: 'Updated', due: 'Due date' } satisfies Record.ReadonlyRecord<
  (typeof BoardViews.orderings)[number],
  string
>

const checkbox = (h: Html.H<BacklogMessage>, options: { id: string; label: string; checked: boolean; toggle: BacklogMessage }) =>
  h.label
    .class(styles.check)
    .attr('for', options.id)
    .children(
      options.label,
      h.input
        .attr('id', options.id)
        .attr('type', 'checkbox')
        .checked(options.checked)
        .on('change', () => options.toggle),
    )

/** Linear's Display popover: grouping and ordering, three switches, then the properties a card shows as toggle chips. */
const displayPopover = ({ h, model }: Board) => {
  const view = model.view
  const set = (next: Partial<BoardView>) => BacklogMessage.Viewed({ view: { ...view, ...next } })
  return h.div
    .key('display')
    .attr('id', 'backlog-display')
    .class(classes(styles.popover, phoneTargets))
    .attr('role', 'dialog')
    .attr('aria-label', 'Display options')
    .children(
      h.div.class(styles.optionRow).children(
        h.span.class(styles.optionLabel).children('Grouping'),
        SelectField(h, {
          key: 'backlog-group',
          props: {
            id: 'backlog-group',
            label: 'Grouping',
            value: view.group,
            options: BoardViews.groupings.map(value => ({ value, label: groupingNames[value] })),
            wide: true,
          },
          onEmit: { Changed: ({ value }) => set({ group: BoardViews.groupings.find(known => known === value) ?? view.group }) },
        }),
      ),
      h.div.class(styles.optionRow).children(
        h.span.class(styles.optionLabel).children('Ordering'),
        SelectField(h, {
          key: 'backlog-order',
          props: {
            id: 'backlog-order',
            label: 'Ordering',
            value: view.order,
            options: BoardViews.orderings.map(value => ({ value, label: orderingNames[value] })),
            wide: true,
          },
          onEmit: { Changed: ({ value }) => set({ order: BoardViews.orderings.find(known => known === value) ?? view.order }) },
        }),
      ),
      h.div.children(
        checkbox(h, { id: 'backlog-desc', label: 'Reverse order', checked: view.desc, toggle: set({ desc: !view.desc }) }),
        checkbox(h, { id: 'backlog-empty-groups', label: 'Show empty groups', checked: view.empty, toggle: set({ empty: !view.empty }) }),
        checkbox(h, { id: 'backlog-subs', label: 'Show sub-items', checked: view.subs, toggle: set({ subs: !view.subs }) }),
        checkbox(h, { id: 'backlog-attention', label: 'Only needs attention', checked: view.attention, toggle: set({ attention: !view.attention }) }),
      ),
      h.p.class(styles.sectionLabel).children('Display properties'),
      h.div.class(styles.propChips).children(
        ...BoardViews.properties.map(property =>
          h.button
            .attr('type', 'button')
            .attr('id', `backlog-prop-${property}`)
            .class(styles.propChip)
            .attr('aria-pressed', String(view.props.includes(property)))
            .on('click', () =>
              set({ props: BoardViews.properties.filter(each => (each === property ? !view.props.includes(each) : view.props.includes(each))) }),
            )
            .children(propertyNames[property]),
        ),
      ),
    )
}

const overflowMenu = ({ h, model }: Board) =>
  Menu(h, {
    key: 'overflow',
    props: {
      open: model.overflow,
      id: 'backlog-overflow',
      items: [
        { value: 'walkthrough', label: 'Show me around' },
        { value: 'reconcile', label: 'Reconcile with trackers' },
      ],
      side: 'bottom',
      align: 'end',
    },
    onEmit: {
      Picked: ({ value }) =>
        value === 'walkthrough'
          ? BacklogMessage.StartPageAsked({ event: IslandEvents.RunCommand({ command: 'walkthrough.start', input: { id: 'backlog.board' } }) })
          : BacklogMessage.Reconciled(),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => BacklogMessage.OverflowToggled({ open: true }),
      RequestedClose: () => BacklogMessage.OverflowToggled({ open: false }),
    },
    view: (menu: MenuParts) =>
      h.span.children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('id', 'backlog-more')
          .class(styles.iconButton)
          .attr('aria-label', 'More')
          .children(h.span.class(iconMasks.dots).children()),
        menu
          .positioner(h.div.class(headerChip.positioner))
          .children(
            menu
              .popup(h.div.class(headerChip.popup))
              .children(
                menu.item({ element: h.div, value: 'walkthrough' }).class(headerChip.entry).children('Show me around'),
                menu.item({ element: h.div, value: 'reconcile' }).attr('id', 'backlog-reconcile').class(headerChip.entry).children('Reconcile with trackers'),
              ),
          ),
      ),
  })

const menuKinds = MenuKind.literals

const menuTitles = {
  status: 'Status',
  priority: 'Priority',
  assignee: 'Assignee',
  labels: 'Label',
  estimate: 'Estimate',
  due: 'Due date',
} satisfies Record.ReadonlyRecord<MenuKind, string>
const menuKeysShown = { status: 'S', priority: 'P', assignee: 'A', labels: 'L', estimate: '⇧E', due: '⇧D' } satisfies Record.ReadonlyRecord<MenuKind, string>
const menuHints = {
  status: '',
  priority: '',
  assignee: 'name, or empty to unassign',
  labels: 'label',
  estimate: 'points, or empty to clear',
  due: 'YYYY-MM-DD, or empty to clear',
} satisfies Record.ReadonlyRecord<MenuKind, string>

/** The picked items and the menu a key or a button opened, floating at the bottom like Linear's selection bar. */
const pickBar = ({ h, model }: Board) => {
  const count = targets(model).length
  const menu = model.menu
  const option = (value: string, label: View.Children<BacklogMessage>, digit: number) =>
    h.button
      .attr('type', 'button')
      .attr('id', `backlog-menu-${value}`)
      .class(styles.toolButton)
      .on('click', () => BacklogMessage.MenuChose({ value }))
      .children(...label, h.span.class(styles.kbd).children(String(digit)))
  const menuBody = () => {
    if (menu === null)
      return menuKinds.map(kind =>
        h.button
          .attr('type', 'button')
          .attr('id', `backlog-set-${kind}`)
          .class(styles.toolButton)
          .on('click', () => BacklogMessage.MenuOpened({ kind }))
          .children(menuTitles[kind], h.span.class(styles.kbd).children(menuKeysShown[kind])),
      )
    if (menu === 'status') return model.columns.map((shown, index) => option(shown.id, [statusGlyph(h, model, shown.id), shown.name], index + 1))
    if (menu === 'priority')
      return BoardViews.priorityKeys.map((priority, index) => option(priority, [priorityGlyph(h, priority), BoardWords.priorities[priority]], index))
    return [
      h.form
        .class(styles.menuForm)
        .on('submit', () => BacklogMessage.MenuChose({ value: '' }))
        .children(
          h.input
            .attr('id', 'backlog-menu-field')
            .class(styles.bulkField)
            .ref(MenuField)
            .value(model.menuText)
            .attr('placeholder', menuHints[menu])
            .attr('aria-label', menuTitles[menu])
            .on('input', ({ value }) => BacklogMessage.MenuTyped({ value })),
          Button(h, { props: { type: 'submit' }, onPress: BacklogMessage.MenuChose({ value: '' }) })
            .attr('id', 'backlog-menu-apply')
            .class(buttonClasses.primarySm)
            .children('Apply'),
        ),
    ]
  }
  return h.div
    .key('picks')
    .attr('id', 'backlog-picks')
    .class(classes(styles.bulk, phoneTargets))
    .attr('role', 'group')
    .attr('aria-label', menu === null ? `${count} picked` : `${menuTitles[menu]} for ${count} items`)
    .children(
      h.span.class(styles.bulkLabel).children(menu === null ? `${model.picked.length} picked` : `${menuTitles[menu]} · ${count}`),
      ...(menu === null
        ? [
            // Start with two choices (owner ask `ask00055`): a thread for each item, the default, or one thread for all
            // of them. The labels say which, so the two buttons are not told apart by their order: either opens the same
            // sheet, which asks what runs and says how many threads start.
            Button(h, {
              props: { type: 'button', disabled: model.busy || model.picked.length === 0 },
              onPress: BacklogMessage.StartPickedOpened({ mode: 'each' }),
            })
              .attr('id', 'backlog-start-picked')
              .ref(startButtons.each)
              .class(buttonClasses.primarySm)
              .children('Start each'),
            Button(h, {
              props: { type: 'button', disabled: model.busy || model.picked.length === 0 },
              onPress: BacklogMessage.StartPickedOpened({ mode: 'one' }),
            })
              .attr('id', 'backlog-start-picked-one')
              .ref(startButtons.one)
              .class(buttonClasses.secondarySm)
              .children('Start as one'),
            h.button
              .attr('type', 'button')
              .attr('id', 'backlog-delete')
              .class(styles.toolButton)
              .on('click', () => BacklogMessage.DeletePicked())
              .children('Delete'),
          ]
        : []),
      // The clear button rides with the property chips: last on the bar's one row on a wide screen, and at the end of
      // their own scrolling row on a phone, where a third row of its own was a block over the cards.
      h.span.class(styles.bulkProps).children(
        ...menuBody(),
        h.button
          .attr('type', 'button')
          .attr('id', 'backlog-picks-close')
          .class(classes(styles.iconButton, menu === null ? styles.bulkClose : false))
          .attr('aria-label', menu === null ? 'Clear the pick' : 'Cancel')
          .on('click', () => (menu === null ? BacklogMessage.ClearedPicks() : BacklogMessage.MenuClosed()))
          .children(h.span.class(iconMasks.close).children()),
      ),
    )
}

/**
 * The Start sheet of the picks: the panel a single item opens, with one agent and route for the whole pick, floating over
 * the bar. The one thread for all of them names its project, and asks for one with its picker when the picked items
 * disagree, so the choice reads back and can change until it starts.
 */
const pickedStartSheet = ({ h, model }: Board) => {
  const sheet = pickedSheet(model)
  if (sheet === null) return h.span.key('picks-start').children()
  return h.div
    .key('picks-start')
    .class(classes(styles.picksStart, phoneTargets))
    .children(
      StartRoute(h, {
        key: 'start-route-picked',
        props: {
          item: 'picked',
          picked: sheet.picked.length,
          mode: sheet.mode,
          disagree: sheet.disagree,
          project: sheet.project,
          framed: false,
        },
        onEmit: {
          Chose: ({ route }) => BacklogMessage.StartPickedChose({ route }),
          Cancelled: () => BacklogMessage.StartPickedCancelled(),
          PageAsked: ({ event }) => BacklogMessage.StartPageAsked({ event }),
          ProjectChose: ({ project }) => BacklogMessage.StartPickedProject({ project }),
        },
      }),
    )
}

/**
 * A card's own menu (right click, the menu key or Shift+F10, a held finger): the two starts of the bar for the whole pick,
 * each with what it makes, then the card's threads. `+n` opens it on the threads alone.
 */
const cardMenu = ({ h, model, threadItems }: Board) => {
  const open = model.cardMenu
  const item = open === null ? undefined : model.items.find(each => each.id === open.id)
  const count = model.picked.length
  const starts =
    open === null || open.threads
      ? []
      : [
          { value: cardMenuValues.each, label: count === 1 ? 'Start' : 'Start each', note: countOf(count, 'thread'), disabled: model.busy },
          ...(count === 1 ? [] : [{ value: cardMenuValues.one, label: 'Start as one', note: '1 thread', disabled: model.busy }]),
        ]
  const threads = (item === undefined ? [] : threadsOf(item)).map((link, index, all) => {
    const shared = threadItems.get(link.target) ?? 1
    return {
      value: `${cardMenuValues.thread}${link.target}`,
      label: all.length === 1 ? 'Open thread' : index === 0 ? 'Open newest thread' : 'Open earlier thread',
      note: [...(shared > 1 ? [`${shared} items`] : []), ago(link.at, model.readAt)].join(' · '),
      disabled: false,
    }
  })
  const picks = starts.length === 0 ? [] : [{ value: cardMenuValues.unpick, label: 'Remove from pick', note: '', disabled: false }]
  const sections = [starts, threads, picks].filter(section => section.length > 0)
  const items = sections.flat()
  const anchor = open === null ? '' : open.threads ? `backlog-threads-${open.id}` : `backlog-card-${open.id}`
  return Menu(h, {
    key: 'card-menu',
    props: {
      open: open !== null && items.length > 0,
      id: 'backlog-card-menu',
      triggerId: anchor,
      anchor: open === null || (open.x === 0 && open.y === 0) ? anchor : { x: open.x, y: open.y, width: 0, height: 0 },
      items: items.map(({ value, label, disabled }) => ({ value, label, disabled })),
      side: 'bottom',
      align: 'start',
    },
    onEmit: {
      Picked: ({ value }) => BacklogMessage.CardMenuPicked({ value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => undefined,
      RequestedClose: () => BacklogMessage.CardMenuClosed(),
    },
    view: (menu: MenuParts) =>
      menu.positioner(h.div.class(headerChip.positioner)).children(
        menu
          .popup(h.div.class(headerChip.popup))
          .attr('aria-label', open?.threads === true ? `Threads started on b:${open.id}` : `${countOf(count, 'item')} picked`)
          .children(
            h.div.class(classes(headerChip.head, styles.menuHead)).children(open?.threads === true ? `b:${open.id}` : `${countOf(count, 'item')} picked`),
            ...sections.flatMap((section, index) => [
              ...(index === 0 ? [] : [h.div.class(headerChip.separator).attr('role', 'separator').children()]),
              ...section.map(entry =>
                menu
                  .item({ element: h.div, value: entry.value })
                  .class(headerChip.entry)
                  .children(entry.label, h.span.class(styles.spacer).children(), h.span.class(styles.menuNote).children(entry.note)),
              ),
            ]),
          ),
      ),
  })
}

/** One property row of the peek: its name, then its value as a control that opens the same menu its key does. */
const propertyRow = (h: Html.H<BacklogMessage>, options: { name: string; kind: MenuKind; unset: boolean; value: View.Children<BacklogMessage> }) =>
  h.div.class(styles.prop).children(
    h.span.class(styles.propName).children(options.name),
    h.button
      .attr('type', 'button')
      .attr('id', `backlog-prop-row-${options.kind}`)
      .class(styles.propValue)
      .attr('data-unset', String(options.unset))
      .attr('aria-label', `${options.name}: change`)
      .on('click', () => BacklogMessage.MenuOpened({ kind: options.kind }))
      .children(...options.value),
  )

/** A rename field opens with the whole title selected, so typing replaces it (the thread list's rename, Linear). */
export const SelectTitle = Mount.make('BacklogTitleSelectAll', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    if (element instanceof HTMLTextAreaElement) {
      element.focus()
      element.select()
    }
  }),
)
const selectTitle = SelectTitle({}).pipe(Mount.map(() => Component.noop))

/** The keys the title field answers itself; any other is typing. */
const retitleKeys: Readonly<Record<string, BacklogMessage>> = { Enter: BacklogMessage.RetitleCommitted(), Escape: BacklogMessage.RetitleCancelled() }

/**
 * The item's title, renamed in place as DSH's thread header and Linear's issue title are: a double-click (or F2 on the
 * focused title) turns it into a field of the same size and weight, Enter or a click away saves, Escape cancels.
 */
const titleView = (h: Html.H<BacklogMessage>, item: Item, retitling: BacklogModel['retitling']) =>
  retitling === null || retitling.id !== item.id
    ? [
        h.h3
          .attr('id', 'backlog-sheet-title')
          .class(classes(styles.sheetTitle, styles.sheetTitleTarget))
          .attr('tabindex', '0')
          .attr('aria-keyshortcuts', 'F2')
          .on('dblclick', BacklogMessage.RetitleBegan())
          .on('keydown', ({ key }) => (key === 'F2' ? BacklogMessage.RetitleBegan() : undefined), { preventDefault: true })
          .children(item.title),
      ]
    : [
        h.textarea
          .attr('id', 'backlog-sheet-title-field')
          .class(classes(styles.sheetTitle, styles.titleField))
          .attr('rows', '1')
          .attr('maxlength', '200')
          .attr('aria-label', `Rename ${item.title}`)
          .value(retitling.title)
          .onMount(selectTitle)
          .on('input', ({ value }) => BacklogMessage.RetitleTyped({ value }))
          .on('keydown', ({ key, composing }) => (composing ? undefined : retitleKeys[key]), { preventDefault: true })
          .on('blur', () => BacklogMessage.RetitleCommitted()),
        ...(retitling.title.trim() === ''
          ? [h.span.attr('id', 'backlog-sheet-title-empty').class(inlineError).attr('role', 'alert').children('An item needs a title.')]
          : []),
      ]

/** Where Generate title points while no model is picked: the setting, never a default model. */
const titlingOff = 'Pick a model under Settings › Plugins › Backlog › Title routes'

/** The open item's ⋯ menu, beside its rename (DSH's thread menu, Linear's issue menu). */
const itemMenu = (h: Html.H<BacklogMessage>, open: boolean, titling: boolean) =>
  Menu(h, {
    key: 'item-menu',
    props: {
      open,
      id: 'backlog-item-menu',
      items: [
        { value: 'rename', label: 'Rename' },
        { value: 'generate-title', label: 'Generate title', disabled: !titling },
      ],
      side: 'bottom',
      align: 'end',
    },
    onEmit: {
      Picked: ({ value }) => (value === 'rename' ? BacklogMessage.RetitleBegan() : BacklogMessage.TitleAsked()),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => BacklogMessage.ItemMenuToggled({ open: true }),
      RequestedClose: () => BacklogMessage.ItemMenuToggled({ open: false }),
    },
    view: (menu: MenuParts) =>
      h.span.children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('id', 'backlog-item-more')
          .class(styles.iconButton)
          .attr('aria-label', 'Item actions')
          .children(h.span.class(iconMasks.dots).children()),
        menu.positioner(h.div.class(headerChip.positioner)).children(
          menu.popup(h.div.class(headerChip.popup)).children(
            menu
              .item({ element: h.div, value: 'rename' })
              .attr('id', 'backlog-item-rename')
              .attr('aria-keyshortcuts', 'F2')
              .class(headerChip.entry)
              .children('Rename', h.span.class(styles.spacer).children(), h.span.class(styles.kbd).children('F2')),
            menu
              .item({ element: h.div, value: 'generate-title' })
              .attr('id', 'backlog-item-generate-title')
              .attr('data-tip', titling ? undefined : titlingOff)
              .class(headerChip.entry)
              .children('Generate title'),
          ),
        ),
      ),
  })

const sheet = ({ h, model }: Board) => {
  const detail = model.detail
  if (model.selected === '' || detail === null) return h.div.attr('hidden', '')
  const item = detail.item
  const category = categoryOf(model, item.status)
  const startable = category !== 'done' && category !== 'dropped' && category !== 'review' && item.claim === null
  const progress = BoardViews.subProgress(model.columns, model.items, item.id)
  const parent = item.parent === null ? undefined : model.items.find(each => each.id === item.parent)
  const comments = detail.comments.toSorted((left, right) => left.at - right.at)
  const layout = model.historyPick || model.historyLayout
  const page = model.open === 'page'
  const order = shownIds(model)
  const index = order.indexOf(item.id)
  const stepButton = (by: -1 | 1) =>
    h.button
      .attr('type', 'button')
      .attr('id', by === -1 ? 'backlog-sheet-previous' : 'backlog-sheet-next')
      .class(styles.iconButton)
      .attr('aria-label', by === -1 ? 'Previous item' : 'Next item')
      .attr('aria-keyshortcuts', by === -1 ? 'K' : 'J')
      .attr('disabled', order[index + by] === undefined ? '' : undefined)
      .on('click', () => BacklogMessage.Stepped({ by }))
      .children(h.span.class(by === -1 ? classes(iconMasks.chevronDown, styles.flipped) : iconMasks.chevronDown).children())
  const properties = h.div
    .attr('id', 'backlog-properties')
    .class(styles.props)
    .children(
      h.div.class(styles.prop).children(
        h.span.class(styles.propName).children('Status'),
        SelectField(h, {
          key: 'backlog-status',
          props: {
            id: 'backlog-status',
            label: 'Status',
            value: item.status,
            options: model.columns.map(shown => ({ value: shown.id, label: shown.name })),
          },
          onEmit: { Changed: ({ value }) => BacklogMessage.Moved({ id: item.id, status: value }) },
        }),
      ),
      propertyRow(h, {
        name: 'Priority',
        kind: 'priority',
        unset: item.priority === 'none',
        value: [priorityGlyph(h, item.priority), BoardWords.priorities[item.priority]],
      }),
      propertyRow(h, {
        name: 'Assignee',
        kind: 'assignee',
        unset: item.assignee === null,
        value: item.assignee === null ? ['Unassigned'] : [avatar(h, item.assignee), item.assignee.id],
      }),
      h.div.class(styles.prop).children(
        h.span.class(styles.propName).children('Project'),
        h.div.class(styles.propPicker).children(
          ProjectPicker(h, {
            key: 'item-project',
            props: { id: 'backlog-item-project', mode: 'choose', project: item.project ?? '', threadId: '', side: 'bottom' },
            onEmit: event => (event._tag === 'Chose' ? BacklogMessage.ItemProjectChose({ id: item.id, project: event.project }) : undefined),
          }),
        ),
      ),
      propertyRow(h, {
        name: 'Labels',
        kind: 'labels',
        unset: item.tags.length === 0,
        value: item.tags.length === 0 ? ['Add label'] : item.tags.map(tag => h.span.class(styles.chip).children(h.span.class(styles.labelDot).children(), tag)),
      }),
      propertyRow(h, {
        name: 'Estimate',
        kind: 'estimate',
        unset: item.estimate === null,
        value: [h.span.class(Glyphs.mark.estimate).children(), item.estimate === null ? 'No estimate' : `${item.estimate} pt`],
      }),
      propertyRow(h, {
        name: 'Due date',
        kind: 'due',
        unset: item.dueOn === null,
        value: [h.span.class(Glyphs.mark.calendar).children(), item.dueOn ?? 'No due date'],
      }),
      ...(parent === undefined
        ? []
        : [
            h.div.class(styles.prop).children(
              h.span.class(styles.propName).children('Parent'),
              h.button
                .attr('type', 'button')
                .class(styles.propValue)
                .on('click', () => BacklogMessage.Selected({ id: parent.id }))
                .children(statusGlyph(h, model, parent.status), h.span.class(truncate).children(parent.title)),
            ),
          ]),
    )
  return h.aside
    .attr('id', 'backlog-sheet')
    .attr('data-open', model.open)
    .class(classes(page ? styles.page : styles.peek, phoneTargets))
    .attr('aria-label', `Item b:${item.id}`)
    .children(
      h.div.class(styles.sheetHead).children(
        // Linear's breadcrumb and its ↑ ↓ through the view's issues (`k` and `j` do the same from the keyboard).
        h.span
          .attr('data-part', 'sheet-crumb')
          .class(styles.crumb)
          .children(
            'Backlog',
            h.span.attr('aria-hidden', 'true').children('›'),
            h.span.class(styles.crumbId).children(`b:${item.id}`),
            ...(item.external === null ? [] : [h.span.class(styles.crumbId).children(`· ${item.external.key}`)]),
          ),
        ...(index === -1
          ? []
          : [
              h.span
                .attr('data-part', 'sheet-position')
                .class(styles.position)
                .children(`${index + 1} / ${order.length}`),
            ]),
        h.span.class(styles.headBreak).attr('aria-hidden', 'true').children(),
        ...(index === -1 ? [] : [stepButton(-1), stepButton(1)]),
        h.span.class(styles.spacer).children(),
        ...(startable
          ? [
              Button(h, { props: { type: 'button', disabled: model.busy || model.starting === item.id }, onPress: BacklogMessage.Started({ id: item.id }) })
                .attr('id', 'backlog-start')
                .class(classes(buttonClasses.primarySm, styles.headAction))
                .children('Start agent'),
            ]
          : []),
        ...(page
          ? []
          : [
              h.button
                .attr('type', 'button')
                .attr('id', 'backlog-sheet-expand')
                .class(styles.iconButton)
                .attr('aria-label', 'Open the item page')
                .attr('aria-keyshortcuts', 'Enter')
                .on('click', () => BacklogMessage.Expanded())
                .children(h.span.class(iconMasks.expand).children()),
            ]),
        itemMenu(h, model.itemMenu, model.titling),
        h.button
          .attr('type', 'button')
          .attr('id', 'backlog-sheet-close')
          .class(styles.iconButton)
          .attr('aria-label', 'Close item')
          .on('click', () => BacklogMessage.ClosedSheet())
          .children(h.span.class(iconMasks.close).children()),
      ),
      h.div.class(page ? styles.pageGrid : styles.sheetBody).children(
        // The title first everywhere, then the properties (beside the text on a wide page, under the title elsewhere).
        h.div.class(classes(styles.sheetMain, styles.titleArea)).children(
          ...titleView(h, item, model.retitling),
          ...(model.created?.id === item.id
            ? [
                h.span.attr('role', 'status').children('Thread created'),
                Button(h, { props: { type: 'button' }, onPress: BacklogMessage.OpenThread({ threadId: model.created.threadId }) })
                  .attr('id', 'backlog-open-thread')
                  .class(classes(buttonClasses.secondarySm, phoneTargets))
                  .children('Open thread'),
              ]
            : []),
          ...(startable && model.starting === item.id
            ? [
                StartRoute(h, {
                  key: `start-route-${item.id}`,
                  props: { item: item.id },
                  onEmit: {
                    Chose: ({ route }) => BacklogMessage.StartChose({ route }),
                    Cancelled: () => BacklogMessage.StartCancelled(),
                    PageAsked: ({ event }) => BacklogMessage.StartPageAsked({ event }),
                    // One item's sheet has no project to ask for: the item's own project is where it runs.
                    ProjectChose: () => undefined,
                  },
                }),
              ]
            : []),
          ...(item.attention === 'none'
            ? []
            : [
                h.p
                  .attr('id', 'backlog-attention')
                  .class(styles.attention)
                  .attr('role', 'status')
                  .children(
                    h.span.class(Glyphs.mark.diamond).children(),
                    `Needs ${item.attention}${item.attentionNote === null ? '' : `: ${item.attentionNote}`}`,
                  ),
              ]),
          ...(page ? [] : [properties]),
        ),
        h.div.class(classes(styles.sheetMain, styles.bodyArea)).children(
          ...(item.body === ''
            ? []
            : [
                h.div
                  .attr('id', 'backlog-description')
                  .class(markdownProse)
                  .children(...markdownNodes(h, item.body)),
              ]),
          ...(detail.children.length === 0
            ? []
            : [
                h.section.class(styles.sheetSection).children(
                  h.h4.class(styles.subhead).children(
                    'Sub-items',
                    h.span.class(styles.count).children(`${progress.done}/${progress.total}`),
                    h.span.class(styles.progressBar).children(
                      meterBar(h, {
                        role: 'progressbar',
                        value: progress.done,
                        max: progress.total,
                        label: `${progress.done} of ${progress.total} sub-items done`,
                        tone: 'accent',
                      }),
                    ),
                  ),
                  h.ul.class(styles.plain).children(
                    ...detail.children.map(child => {
                      const shown = model.items.find(each => each.id === child)
                      return h.li.key(child).children(
                        h.button
                          .attr('type', 'button')
                          .class(styles.subRow)
                          .on('click', () => BacklogMessage.Selected({ id: child }))
                          .children(
                            shown === undefined ? h.span.children() : statusGlyph(h, model, shown.status),
                            h.span.class(styles.cardId).children(`b:${child}`),
                            h.span.class(truncate).children(shown?.title ?? ''),
                          ),
                      )
                    }),
                  ),
                ),
              ]),
          ...(item.links.length === 0
            ? []
            : [
                h.section.class(styles.sheetSection).children(
                  h.h4.class(styles.subhead).children('Links'),
                  h.ul.class(styles.plain).children(
                    ...item.links.map(link => {
                      const line = `${link.relation} · ${link.type} ${link.target}`
                      return link.type === 'thread'
                        ? h.li.children(
                            h.button
                              .attr('type', 'button')
                              .attr('id', `backlog-link-${link.target}`)
                              .class(styles.subRow)
                              .on('click', () => BacklogMessage.OpenThread({ threadId: link.target }))
                              .children(h.span.class(iconMasks.chat).attr('aria-hidden', 'true').children(), h.span.class(truncate).children(line)),
                          )
                        : h.li.class(classes(truncate, styles.muted)).children(line)
                    }),
                  ),
                ),
              ]),
          h.p
            .attr('id', 'backlog-spent')
            .class(styles.muted)
            .children(
              `${detail.spent.calls} calls · ${detail.spent.tokens.toLocaleString('en-US')} tokens · ${cost(detail.spent.costMicros)} · ${detail.receipts.length} attempts`,
            ),
        ),
        // Linear's issue page: the properties in a sidebar beside the text, above it in a narrow pane.
        ...(page ? [h.div.class(styles.pageAside).children(properties)] : []),
      ),
      h.div
        .attr('data-page', String(page))
        .class(classes(styles.sheetMain, styles.below))
        .children(
          ItemHistory(h, {
            key: `history-${item.id}`,
            props: {
              item,
              activity: detail.activity,
              tracker: detail.tracker,
              columns: model.columns,
              titles: Object.fromEntries(model.items.map(each => [each.id, each.title])),
              readAt: model.readAt,
              busy: model.busy,
              layout,
            },
            onEmit: {
              RestoreAsked: ({ change, field }) => BacklogMessage.RestoreAsked({ change, field }),
              LayoutPicked: ({ layout: picked }) => BacklogMessage.HistoryLayoutPicked({ layout: picked }),
            },
          }),
          h.section.class(classes(styles.sheetSection, styles.comments)).children(
            h.h4.class(styles.subhead).children('Comments'),
            // Always drawn, so a comment that arrives never moves the composer's place among its siblings: it would mount again.
            h.ul.class(styles.commentList).children(
              ...comments.map(comment =>
                h.li
                  .key(comment.id)
                  .class(styles.comment)
                  .children(
                    h.span.class(styles.commentHead).children(avatar(h, comment.author), comment.author.id, `· ${ago(comment.at, model.readAt)}`),
                    h.div.class(markdownProse).children(...markdownNodes(h, comment.body)),
                    ...(comment.image
                      ? [
                          model.pictures[comment.id]
                            ? h.img.class(styles.picture).attr('src', model.pictures[comment.id]).attr('alt', 'Attached picture')
                            : h.span.children('Picture unavailable. Reopen to retry.'),
                        ]
                      : []),
                  ),
              ),
            ),
            lentComposer(h, {
              id: 'backlog-comment',
              placeholder: 'Leave a comment…',
              value: model.comment,
              drafted: value => BacklogMessage.CommentDrafted({ value }),
              send: BacklogMessage.Commented(),
              // The open `@` list takes Escape first; with none open, Escape gives the board back, from the field as anywhere.
              escape: BacklogMessage.ClosedSheet(),
              attached: model.picture !== null,
              above: model.picture === null ? [] : [h.img.class(styles.picture).attr('src', model.picture.dataUrl).attr('alt', model.picture.name)],
              bar: [
                h.button
                  .attr('type', 'button')
                  .attr('id', 'backlog-picture')
                  .class(styles.toolButton)
                  .on('click', () => (model.picture ? BacklogMessage.DropPicture() : BacklogMessage.PickPicture()))
                  .children(model.picture ? 'Remove picture' : 'Picture'),
                h.span.class(styles.spacer).children(),
              ],
            }),
          ),
        ),
    )
}

const layoutNames = { board: 'Board', list: 'List', feed: 'Feed' } satisfies Record.ReadonlyRecord<(typeof BoardViews.layouts)[number], string>
const layoutGlyphs = { board: Glyphs.mark.board, list: Glyphs.mark.list, feed: Glyphs.mark.feed } satisfies Record.ReadonlyRecord<
  (typeof BoardViews.layouts)[number],
  string
>

/** The filters a link or the display set, as chips a click removes (Linear's filter bar). */
const filterChips = ({ h, model }: Board) => {
  const view = model.view
  const chipFor = (id: string, label: string, next: Partial<BoardView>) =>
    h.button
      .attr('type', 'button')
      .attr('id', `backlog-filter-${id}`)
      .class(styles.filterChip)
      .attr('aria-label', `Remove filter ${label}`)
      .on('click', () => BacklogMessage.Viewed({ view: { ...view, ...next } }))
      .children(label, h.span.class(iconMasks.close).attr('aria-hidden', 'true').children())
  return [
    ...(view.attention ? [chipFor('attention', 'Needs attention', { attention: false })] : []),
    ...(view.statuses.length === 0
      ? []
      : [chipFor('status', `Status: ${view.statuses.map(status => columnName(model, status)).join(', ')}`, { statuses: [] })]),
    ...(view.priorities.length === 0 ? [] : [chipFor('priority', `Priority: ${view.priorities.join(', ')}`, { priorities: [] })]),
    ...(view.assignees.length === 0 ? [] : [chipFor('assignee', `Assignee: ${view.assignees.join(', ')}`, { assignees: [] })]),
    ...(view.labels.length === 0 ? [] : [chipFor('label', `Label: ${view.labels.join(', ')}`, { labels: [] })]),
  ]
}

/** One project's items at a time, among the projects the board's items are in; a board with none has nothing to pick. */
const projectFilter = ({ h, model, projects }: Board) => {
  const current = model.view.project
  const paths = [...projects.keys()]
  if (paths.length === 0) return []
  return [
    h.span.class(styles.projectFilter).children(
      SelectField(h, {
        key: 'backlog-project',
        props: {
          id: 'backlog-project',
          label: 'Project',
          value: current,
          wide: true,
          icon: 'folder',
          options: [
            { value: '', label: 'All projects' },
            ...paths.map(path => ({ value: path, label: projectLabel(projects, path), title: path })),
            ...(current === BoardViews.noProject || model.items.some(item => item.project === null)
              ? [{ value: BoardViews.noProject, label: 'No project' }]
              : []),
          ],
        },
        onEmit: { Changed: ({ value }) => BacklogMessage.Viewed({ view: { ...model.view, project: value } }) },
      }),
    ),
  ]
}

const header = (context: Board) => {
  const { h, model } = context
  return h.header
    .key('head')
    .class(styles.head)
    .children(
      h.h2.class(srOnly).children('Board'),
      PanelParts.segmented(h, {
        label: 'Layout',
        value: model.view.layout,
        options: BoardViews.layouts.map((layout, index) => ({
          value: layout,
          label: layoutNames[layout],
          icon: layoutGlyphs[layout],
          labelHidden: 'narrow',
          ...(model.hints ? { keyHint: String(index + 1) } : {}),
        })),
        onPick: layout => BacklogMessage.Viewed({ view: { ...model.view, layout } }),
        marker: 'data-backlog-layout',
        containerMarker: 'data-backlog-layout-switch',
      }),
      h.div.class(styles.searchBox).children(
        h.span.class(classes(iconMasks.search, styles.searchIcon)).attr('aria-hidden', 'true').children(),
        h.input
          .attr('id', 'backlog-search')
          .attr('type', 'search')
          .class(styles.search)
          .value(model.view.search)
          .attr('placeholder', 'Search')
          .attr('aria-label', 'Filter items')
          .on('input', ({ value }) => BacklogMessage.Viewed({ view: { ...model.view, search: value } })),
      ),
      ...projectFilter(context),
      h.div.class(styles.filters).children(...filterChips(context)),
      h.span.class(styles.spacer).children(),
      h.button
        .attr('type', 'button')
        .attr('id', 'backlog-display-toggle')
        .class(styles.toolButton)
        .attr('aria-expanded', String(model.display))
        .attr('aria-label', 'Display')
        .on('click', () => BacklogMessage.DisplayToggled())
        .children(h.span.class(Glyphs.mark.sliders).children(), h.span.class(styles.wideOnly).children('Display')),
      h.button
        .attr('type', 'button')
        .attr('id', 'backlog-new')
        .ref(NewButton)
        .class(styles.toolButton)
        .attr('aria-label', 'New item')
        .attr('aria-keyshortcuts', 'C')
        .on('click', () => BacklogMessage.CaptureOpened({ status: '' }))
        .children(
          h.span.class(iconMasks.plus).children(),
          h.span.class(styles.wideOnly).children('New'),
          h.span.class(classes(styles.kbd, styles.wideOnly)).children('C'),
        ),
      overflowMenu(context),
    )
}

/** Nothing to draw: no item yet (one action: New), or none that the filters keep (one action: Clear filters). */
const emptyView = ({ h, model }: Board) =>
  model.items.length === 0
    ? [
        h.div
          .key('empty')
          .attr('id', 'backlog-empty')
          .class(styles.empty)
          .children(
            h.p.class(styles.emptyTitle).children('No items yet'),
            Button(h, { props: { type: 'button' }, onPress: BacklogMessage.CaptureOpened({ status: '' }) })
              .attr('id', 'backlog-add-empty')
              .attr('class', classes(buttonClasses.primarySm, phoneTargets))
              .children('New item'),
          ),
      ]
    : [
        h.div
          .key('empty')
          .attr('id', 'backlog-empty')
          .class(styles.empty)
          .children(
            h.p.class(styles.emptyTitle).children('No items match'),
            Button(h, { props: { type: 'button' }, onPress: BacklogMessage.FiltersCleared() })
              .attr('id', 'backlog-clear-filters')
              .attr('class', classes(buttonClasses.secondarySm, phoneTargets))
              .children('Clear filters'),
          ),
      ]

// Focus may still belong to the selected shell tab. Only its own panel handles that shortcut.
export const LayoutKeys = Mount.makeStream('BacklogLayoutKeys', { args: {} }, (element: Element) =>
  Stream.callback<BacklogMessage>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const owner = element.ownerDocument
        const controller = new AbortController()
        const options = { signal: controller.signal }
        const clear = () => Queue.offerUnsafe(queue, BacklogMessage.LayoutHints({ held: false }))
        element.addEventListener(
          'click',
          event => {
            const threadId = itemThreadClick(event)
            if (threadId !== undefined) Queue.offerUnsafe(queue, BacklogMessage.OpenThread({ threadId }))
          },
          { ...options, capture: true },
        )
        owner.defaultView?.addEventListener('blur', clear, options)
        owner.addEventListener(
          'focusout',
          event => {
            if (!(event.relatedTarget instanceof Node && element.contains(event.relatedTarget))) clear()
          },
          options,
        )
        owner.addEventListener(
          'keyup',
          event => {
            if (event.key === 'Meta' || event.key === 'Control') clear()
          },
          options,
        )
        owner.addEventListener(
          'keydown',
          event => {
            if (event.defaultPrevented || event.altKey || event.shiftKey || event.metaKey === event.ctrlKey) return
            if (!(event.target instanceof Element)) return
            const inside = element.contains(event.target)
            const tab = event.target.closest('[role="tab"][aria-selected="true"]')
            if (!inside && !owner.getElementById(tab?.getAttribute('aria-controls') ?? '')?.contains(element)) return
            if (event.key === 'Meta' || event.key === 'Control') Queue.offerUnsafe(queue, BacklogMessage.LayoutHints({ held: true }))
            if (inside) return
            const layout = BoardViews.layouts[Number(event.key) - 1]
            if (layout === undefined) return
            event.preventDefault()
            Queue.offerUnsafe(queue, BacklogMessage.LayoutPicked({ layout }))
          },
          options,
        )
        return controller
      }),
      controller => Effect.sync(() => controller.abort()),
    ),
  ),
)

const board = (context: Board) => {
  const model = context.model
  const h = context.h
  const groups = groupsOf(model)
  const nothing = groups.every(group => group.items.length === 0)
  const layout = model.view.layout
  // A failed first read says so in the body, with its Retry: the line above it is for a write that failed, or a later read.
  const problem = model.error !== '' ? model.error : model.available === 'failed' ? '' : model.readError
  return h.div
    .attr('id', 'backlog')
    .class(classes(styles.layer, phoneTargets))
    .attr('aria-label', 'Board')
    .on('keydown', keyHandler(model, ''), { preventDefault: true })
    .onMount(LayoutKeys({}))
    .children(
      header(context),
      // Each overlay sits in a slot that is always drawn, so opening one never shifts the board, and a focused card
      // keeps the focus.
      h.div.key('display-slot').children(...(model.display ? [displayPopover(context)] : [])),
      // The board's one status line: what a delete or a restore did, read out when it changes.
      h.div.key('report').attr('id', 'backlog-report').attr('role', 'status').children(model.report),
      problem === ''
        ? h.p.key('error').attr('id', 'backlog-error').attr('hidden', '')
        : h.p.key('error').attr('id', 'backlog-error').class(classes(inlineError, styles.errorLine)).attr('role', 'alert').children(problem),
      model.available !== 'on'
        ? h.div
            .key(model.available)
            .class(styles.unread)
            .children(
              model.available === 'loading'
                ? PanelParts.loading(h, { label: 'Reading the board' })
                : PanelParts.failedRead(h, {
                    title: 'Couldn’t read the board. Your items are kept.',
                    reason: model.readError,
                    retry: BacklogMessage.Refresh(),
                  }),
            )
        : h.div
            .key('body')
            .class(styles.body)
            .children(
              layout === 'feed'
                ? feed(context)
                : layout === 'list'
                  ? h.div.class(styles.list).children(...(nothing ? emptyView(context) : groups.map(group => listSection(context, group))))
                  : h.div
                      .class(styles.lane)
                      .children(...(nothing && model.items.length > 0 ? emptyView(context) : groups.map(group => column(context, group)))),
              // The peek floats over the board's right and the page covers the whole board: neither is in its flow, so
              // opening an item never moves a column (owner round 28, item 13).
              h.div.key('peek-slot').children(...(model.open === 'peek' ? [sheet(context)] : [])),
            ),
      h.div.key('page-slot').children(...(model.open === 'page' ? [sheet(context)] : [])),
      // Anchor the floating bar to the dock's top edge as the draft grows.
      h.div
        .key('picks-slot')
        .class(styles.relativeSlot)
        .children(
          h.div
            .key('picks-stack')
            .class(styles.picksStack)
            .children(...(model.picked.length > 0 || model.menu !== null ? [pickBar(context)] : []), ...(model.startPicked ? [pickedStartSheet(context)] : [])),
        ),
      h.div.key('card-menu-slot').children(cardMenu(context)),
      ...(model.available === 'on' ? [h.div.key('capture-slot').class(styles.composerDock).children(composer(context))] : []),
    )
}

const BacklogDef = Html.component({
  name: 'Backlog',
  model: BacklogModel,
  message: BacklogMessage,
  events: IslandEvents,
})

export const BacklogNoDeps = BacklogDef.make({
  init: $ =>
    $.set({
      available: 'loading',
      columns: [],
      items: [],
      readAt: 0,
      view: BoardViews.fromParams({}),
      viewPicked: false,
      caret: '',
      report: '',
      picked: [],
      selected: '',
      open: 'peek',
      opened: false,
      detail: null,
      dragging: [],
      dragFrom: '',
      picture: null,
      pictures: {},
      comment: '',
      retitling: null,
      busy: false,
      starting: '',
      startPicked: false,
      startMode: 'each',
      startProject: '',
      startProjectPicked: false,
      created: null,
      error: '',
      readError: '',
      hints: false,
      reads: 0,
      confirming: null,
      menu: null,
      menuText: '',
      folded: [],
      display: false,
      overflow: false,
      itemMenu: false,
      cardMenu: null,
      titling: false,
      dump: '',
      dumpProject: startingProject(),
      refused: [],
      capture: null,
      captureAsk: 'none',
      suggestions: [],
      historyLayout: 'reader',
      historyPick: '',
    }).run(boardUrl.load(values => BacklogMessage.UrlViewOpened({ view: viewFromUrl(values), history: historyFromUrl(values) || lastHistoryPick.read() }))),
  update: {
    // Asked again after a failed first read, the board waits again: the old failure is not this read's.
    Refresh: $ => $.evolve({ reads: $.model.reads + 1, ...($.model.available === 'failed' ? { available: 'loading' as const, readError: '' } : {}) }),
    // A write reloads the board; an open peek follows that reload, so the comment it just sent (or the status a move
    // changed) is drawn without reopening the item. A pick of an item that is gone is dropped.
    Loaded: ($, { columns, items, item, capture, project, asked: justOpened, at, titling, historyLayout, live }) => {
      const asked = $.model.opened || item === undefined || item === '' ? $.model.selected : item
      const ids = new Set(items.map(entry => entry.id))
      // The project the page is in filters a board that opens (views-and-projects VP21); a link's own project stays, unless
      // someone opened the board on this one just now. After that the board's Project filter is the person's.
      const scoped = $.model.opened || project === undefined || (justOpened !== true && $.model.view.project !== '') ? $.model.view.project : project
      const view = { ...$.model.view, project: scoped }
      const loaded = {
        view,
        ...captureProject($.model, view),
        available: 'on' as const,
        columns,
        items,
        readAt: at ?? $.model.readAt,
        titling: titling ?? $.model.titling,
        historyLayout: historyLayout ?? $.model.historyLayout,
        busy: live === true ? $.model.busy : false,
        error: live === true ? $.model.error : '',
        readError: '',
        picked: $.model.picked.filter(id => ids.has(id)),
        cardMenu: $.model.cardMenu !== null && ids.has($.model.cardMenu.id) ? $.model.cardMenu : null,
        selected: asked,
        // The panel opened on an item (a link, the palette's row) shows its page, as a link to a Linear issue does.
        open: asked === $.model.selected ? $.model.open : ('page' as const),
        opened: true,
      }
      // The feed draws triage's suggestions: they are read again with the board, since any write may change them.
      const follow = [
        ...(scoped === $.model.view.project ? [] : [boardUrl.save(BoardViews.toParams(view))]),
        ...(asked === '' ? [] : [LoadItem.make({ id: asked })]),
        ...($.model.view.layout === 'feed' ? [SuggestTriage.make()] : []),
      ]
      // Opened to add an item (the palette's Add to backlog): the composer opens on its column, as New does.
      if (!$.model.opened && capture !== undefined) {
        const composing = openCapture({ ...$.model, ...loaded }, columns.some(column => column.id === capture) ? capture : '')
        return $.set({ ...composing.model, captureAsk: 'open' }).run(...follow, ...composing.commands)
      }
      if (live !== true && $.model.captureAsk === 'release') return releaseCapture($.evolve(loaded).run(...follow))
      return $.evolve(loaded).run(...follow)
    },
    Suggested: ($, { entries }) => $.evolve({ suggestions: entries }),
    SuggestionAnswered: ($, { id, accept }) =>
      $.evolve({ busy: true, suggestions: $.model.suggestions.filter(entry => entry.id !== id) }).run(
        AnswerTriage.make({ id, mode: accept ? 'apply' : 'dismiss' }),
      ),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ReadFailed: ($, { message }) => $.evolve({ readError: message, available: $.model.available === 'loading' ? 'failed' : $.model.available }),
    Selected: ($, { id }) => step($, openItem({ ...$.model, caret: id }, id, $.model.open)),
    Stepped: ($, { by }) => step($, stepItem($.model, by)),
    LayoutPicked: ($, { layout }) => step($, writeView($.model, { ...$.model.view, layout })),
    LayoutHints: ($, { held }) => ($.model.hints === held ? $ : $.evolve({ hints: held })),
    Viewed: ($, { view }) => movedView($, view),
    FiltersCleared: $ => movedView($, { ...$.model.view, attention: false, priorities: [], assignees: [], labels: [], statuses: [], project: '', search: '' }),
    ItemProjectChose: ($, { id, project }) =>
      step($, writeAll({ ...$.model, error: '' }, [{ id, change: { _tag: 'Project', project: project === '' ? null : project } }], null)),
    GroupToggled: ($, { key }) => $.evolve({ folded: toggled($.model.folded, key) }),
    CaptureOpened: ($, { status }) => step($, openCapture($.model, status)),
    CaptureClosed: $ => ($.model.captureAsk === 'open' ? releaseCapture($) : $).run(focusNew),
    CardMenu: ($, { id }) => $.evolve({ caret: id, picked: $.model.picked.includes(id) ? $.model.picked : [id], menu: null, menuText: '' }),
    CardMenuOpened: ($, { id, x, y, held }) =>
      $.evolve({
        caret: id,
        picked: pickedFor($.model.picked, id, held),
        menu: null,
        menuText: '',
        display: false,
        overflow: false,
        cardMenu: { id, threads: false, x, y },
      }),
    ThreadsMenuOpened: ($, { id }) => $.evolve({ caret: id, display: false, overflow: false, cardMenu: { id, threads: true, x: 0, y: 0 } }),
    CardMenuClosed: $ => $.evolve({ cardMenu: null }),
    CardMenuPicked: ($, { value }) => {
      const id = $.model.cardMenu?.id
      const mode = startModes.find(each => cardMenuValues[each] === value)
      const closed = $.evolve({ cardMenu: null })
      // The sheet opens beside the bar, so the keyboard goes there too, on the button that opens the same sheet.
      if (mode !== undefined)
        return $.model.busy
          ? closed
          : $.set(startAsked({ ...$.model, cardMenu: null }, mode)).run(HtmlCommand.focus(startButtons[mode], () => BacklogMessage.Focused()))
      if (value === cardMenuValues.unpick) return $.evolve({ cardMenu: null, picked: $.model.picked.filter(each => each !== id) })
      return closed.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: value.slice(cardMenuValues.thread.length) } }))
    },
    OverflowToggled: ($, { open }) => $.evolve({ overflow: open, display: false }),
    UrlViewOpened: ($, { view, history }) => {
      const picked = { ...$.model, historyPick: $.model.historyPick || history }
      return step($, picked.viewPicked ? stay(picked) : showUrlView(picked, view))
    },
    UrlViewChanged: ($, { view, history }) => step($, showUrlView({ ...$.model, historyPick: history || $.model.historyPick }, view)),
    // A pick that says what the setting says is no pick: the panel follows the setting again.
    HistoryLayoutPicked: ($, { layout }) => {
      const pick = layout === $.model.historyLayout ? '' : layout
      return $.evolve({ historyPick: pick }).run(boardUrl.save({ history: pick }), RememberHistoryPick.make({ pick }))
    },
    ClosedSheet: $ => $.evolve({ selected: '', detail: null, itemMenu: false }),
    Expanded: $ => $.evolve({ open: 'page' }),
    Browsed: ($, { menuId }) => $.run(BrowseComposer.make({ menuId })),
    LoadedDetail: ($, { detail, pictures }) => (detail.item.id === $.model.selected ? $.evolve({ detail, pictures: pictures ?? {} }) : $),
    RestoreAsked: ($, { change, field }) =>
      $.model.selected === '' || $.model.busy ? $ : $.evolve({ busy: true, error: '' }).run(RestoreChange.make({ id: $.model.selected, change, field })),
    // The write landed: the board reads again (its reload follows the open item), and the status line names what moved.
    Restored: ($, { field }) => $.evolve({ busy: false, reads: $.model.reads + 1, report: `Restored the earlier ${ItemVersions.label(field)}` }),
    Moved: ($, { id, status }) => step($, moveOrConfirm($.model, id, status)),
    // A picked card carries the whole pick (dshfiles); an unpicked one carries itself.
    Dragged: ($, { id, from }) => $.evolve({ dragging: $.model.picked.includes(id) ? $.model.picked : [id], dragFrom: from }),
    Dropped: $ => $.evolve({ dragging: [], dragFrom: '' }),
    DroppedOn: ($, { group, before }) => step($, dropOn($.model, group, before)),
    PickPicture: $ => $.run(HtmlFiles.pick(({ files }) => BacklogMessage.PickedPicture({ id: $.model.selected, files }), { accept: ['image/*'] })),
    PickedPicture: ($, { id, files }) => (files[0] && id === $.model.selected ? $.evolve({ busy: true }).run(ReadPicture.make({ id, file: files[0] })) : $),
    PictureRead: ($, { id, picture }) => $.evolve({ busy: false, ...(id === $.model.selected ? { picture } : {}) }),
    DropPicture: $ => $.evolve({ picture: null }),
    CommentDrafted: ($, { value }) => $.evolve({ comment: value }),
    Commented: $ => {
      const comment = $.model.comment.trim()
      const picture = $.model.picture
      return $.model.busy || (comment === '' && !picture) || $.model.selected === ''
        ? $
        : $.evolve({ comment: '', picture: null, busy: true }).run(CommentItem.make({ id: $.model.selected, body: comment, ...(picture ? { picture } : {}) }))
    },
    RetitleBegan: $ =>
      $.model.detail === null ? $ : $.evolve({ itemMenu: false, retitling: { id: $.model.detail.item.id, title: $.model.detail.item.title } }),
    RetitleTyped: ($, { value }) => ($.model.retitling === null ? $ : $.evolve({ retitling: { ...$.model.retitling, title: value } })),
    RetitleCommitted: $ => step($, retitled($.model)),
    RetitleCancelled: $ => $.evolve({ retitling: null }),
    ItemMenuToggled: ($, { open }) => $.evolve({ itemMenu: open }),
    TitleAsked: $ =>
      $.model.detail === null || !$.model.titling
        ? $
        : $.evolve({ itemMenu: false, busy: true, error: '' }).run(SuggestTitle.make({ id: $.model.detail.item.id })),
    TitleSuggested: ($, { id, title }) => ($.model.selected === id ? $.evolve({ busy: false, retitling: { id, title } }) : $.evolve({ busy: false })),
    ThreadCreated: ($, { id, threadId, open }) => {
      const next = $.evolve({ busy: false, reads: $.model.reads + 1, created: { id, threadId }, error: '' })
      return open ? next.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } })) : next
    },
    OpenThread: ($, { threadId }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } })),
    Started: ($, { id }) => $.evolve({ starting: id }),
    StartChose: ($, { route }) => ($.model.starting === '' ? $ : $.evolve({ busy: true, starting: '' }).run(StartItem.make({ id: $.model.starting, route }))),
    StartCancelled: $ => $.evolve({ starting: '' }),
    StartPageAsked: ($, { event }) => $.emit(event),
    // The bar's two Start buttons open the picks' sheet on their mode; the one thread for all starts on the project the
    // picks share, and its sheet asks for one when they do not.
    StartPickedOpened: ($, { mode }) => ($.model.busy ? $ : $.set(startAsked($.model, mode))),
    StartPickedCancelled: $ => $.evolve({ startPicked: false }),
    StartPickedProject: ($, { project }) => $.evolve({ startProject: project, startProjectPicked: true }),
    // One press, one call: the buttons stay disabled while it runs, and the operation refuses a repeat of an item it
    // already claimed.
    StartPickedChose: ($, { route }) => {
      const sheet = pickedSheet($.model)
      return sheet === null || $.model.busy
        ? $
        : $.evolve({ busy: true, startPicked: false }).run(
            StartPicked.make({ ids: sheet.picked, mode: sheet.mode, project: sheet.namesProject ? sheet.project : '', route }),
          )
    },
    PickedStarted: ($, { failed }) =>
      $.evolve({
        busy: false,
        picked: failed,
        startPicked: false,
      }),
    Reconciled: $ => $.evolve({ busy: true, overflow: false }).run(ReconcileBoard.make()),
    AcceptConfirmed: $ =>
      $.model.confirming === null
        ? $
        : $.evolve({ busy: true, confirming: null }).run(MoveItem.make({ id: $.model.confirming.id, status: $.model.confirming.status, acceptReview: true })),
    AcceptCancelled: $ => $.evolve({ confirming: null }),
    Focused: $ => $,
    Keyed: ($, key) => step($, onKey($.model, key)),
    Clicked: ($, click) => step($, onClick($.model, click)),
    Picked: ($, { id }) => $.evolve({ picked: toggled($.model.picked, id) }),
    DeletePicked: $ => {
      const [first, ...rest] = $.model.picked
      if (first === undefined || $.model.busy) return $
      const names = $.model.picked.map(id => `b:${id} ${$.model.items.find(item => item.id === id)?.title ?? ''}`)
      return $.evolve({ busy: true, report: '' }).run(
        DeleteItems.make({ ids: [first, ...rest], body: `This also deletes comments, activity and receipts. This cannot be undone.\n${names.join('\n')}` }),
      )
    },
    DeleteCancelled: $ => $.evolve({ busy: false }),
    Deleted: ($, { removed, failed, report }) =>
      $.evolve({
        busy: false,
        picked: failed,
        report,
        items: $.model.items.filter(item => !removed.includes(item.id)),
        ...(removed.includes($.model.selected) ? { selected: '', detail: null } : {}),
      }),
    ClearedPicks: $ => $.evolve({ picked: [], menu: null, menuText: '', startPicked: false }),
    MenuOpened: ($, { kind }) => step($, openMenu($.model, kind)),
    MenuClosed: $ => $.evolve({ menu: null, menuText: '' }),
    MenuTyped: ($, { value }) => $.evolve({ menuText: value }),
    MenuChose: ($, { value }) => step($, chooseFromMenu($.model, value)),
    DisplayToggled: $ => $.evolve({ display: !$.model.display, overflow: false }),
    DumpDrafted: ($, { value }) => $.evolve({ dump: value }),
    // The project stays for the next draft, as the destination does, until the person picks another or clears it.
    CaptureProjectChose: ($, { project }) => $.evolve({ dumpProject: project }),
    // Keep the destination for the next draft; a refused capture names its reason in the board's error line.
    CaptureRefused: ($, { text, message }) =>
      $.evolve({
        busy: false,
        error: message,
        ...($.model.dump === '' ? { dump: text } : { refused: [...$.model.refused, text] }),
      }),
    RestoreDraft: $ => {
      const [first, ...rest] = $.model.refused
      return first === undefined
        ? $
        : $.evolve({ dump: first, refused: $.model.dump === '' ? rest : [...rest, $.model.dump] }).run(
            HtmlCommand.focus(ComposerField, () => BacklogMessage.Focused()),
          )
    },
    Dumped: $ =>
      $.model.busy || $.model.dump.trim() === ''
        ? $
        : $.evolve({ dump: '', busy: true, captureAsk: $.model.captureAsk === 'open' ? 'release' : $.model.captureAsk }).run(
            CaptureItems.make({ text: $.model.dump.trim(), status: destination($.model), project: $.model.dumpProject }),
            HtmlCommand.focus(ComposerField, () => BacklogMessage.Focused()),
          ),
  },
  subscriptions: ({ model }) => [
    Subscription.make(
      'boardUrl',
      boardUrl.changes.pipe(Stream.map(values => BacklogMessage.UrlViewChanged({ view: viewFromUrl(values), history: historyFromUrl(values) }))),
    ),
    // Nothing reads while a write runs: an answer from before it would undo what the person just did. One read follows it.
    !model.busy && Subscription.make('board', [model.reads] as const, boardRead),
  ],
  view: (h, model) => board({ h, model, projects: knownProjects(model), threadItems: threadSizes(model.items) }),
})

/** The board on Effect UI: its Commands read and write through the page's connection, provided by the island at mount. */
export const Backlog = BacklogNoDeps.pipe(
  Component.provide(
    [
      LoadItem.layer,
      MoveItem.layer,
      RestoreChange.layer,
      ReadPicture.layer,
      CommentItem.layer,
      StartItem.layer,
      StartPicked.layer,
      ReconcileBoard.layer,
      SuggestTitle.layer,
      WriteItems.layer,
      CaptureItems.layer,
      SuggestTriage.layer,
      AnswerTriage.layer,
      DeleteItems.layer.pipe(Layer.provide(PageDialog.layer)),
      AskAccept.layer.pipe(Layer.provide(PageDialog.layer)),
    ],
    { local: true },
  ),
)

export default { component: Backlog, events: IslandEvents } satisfies IslandModule
