import { pageCode } from '@notrecode/web-plugin/page-part'
import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { srOnly } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { sharedIdAttribute, sharedPanelAttribute } from '@notrecode/web-plugin/page-focus'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { AskToEdit, followedIn } from '@notrecode/web-plugin/shared-panel'
import { Effect, Layer, Match, Queue, Schema, Stream } from 'effect'
import { BoardSummary, boardPanelKind, whiteboardCreate, whiteboardList, whiteboardRemove } from '../contracts.ts'
import type { CanvasEvent } from './canvas.ts'

/**
 * The Whiteboards panel: the boards `whiteboard.list` returns, a New board form, and one board open in Excalidraw.
 *
 * Borrowed from `@dshfiles/whiteboard`'s page (a board list with create and delete, an editor that says Saving/Saved and
 * offers the newer version on a conflict) and Excalidraw+'s scene list (title, last edit, open). The editor and React are
 * one chunk (`./canvas.ts`) loaded by the Mount the first time a board opens: the list costs the page nothing extra.
 */

export const BoardsMessage = UiSchema.TaggedEnum({
  Loaded: { boards: Schema.Array(BoardSummary) },
  TypedTitle: { value: Schema.String },
  ClickedCreate: {},
  Created: { board: BoardSummary },
  ClickedOpen: { id: Schema.String },
  ClickedBack: {},
  ClickedRemove: { id: Schema.String },
  CancelledRemove: {},
  ClickedRemoveConfirmed: { id: Schema.String },
  Removed: { id: Schema.String },
  ClickedReload: {},
  /** The person this page follows went to another board: this panel shows it (the panel was open already; none opens, D2). */
  FollowedToBoard: { id: Schema.String },
  CanvasLoaded: { title: Schema.String },
  CanvasSaving: {},
  CanvasSaved: {},
  CanvasConflict: {},
  Failed: { message: Schema.String },
  CanvasLookOnly: { message: Schema.String },
  /** The look-only notice's Ask to edit button was pressed. */
  ClickedAskEdit: {},
  AskedEdit: {},
  AskEditFailed: { message: Schema.String },
})
type BoardsMessage = typeof BoardsMessage.Type

const failed = (error: unknown) => Effect.succeed(BoardsMessage.Failed({ message: describeError(error) }))

/**
 * Asks the managers of the board's thread to let this person edit it: `threads.request` of kind `write`. Called by id, so
 * the whiteboard does not import members; without members the call fails and the notice says why, with the step.
 */
export class AskEdit extends Command.Service<AskEdit>()('whiteboard-panel/AskEdit', { args: { thread: Schema.String }, success: BoardsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }: { readonly thread: string }) =>
        AskToEdit.request('threads.request', thread).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({ onSuccess: () => BoardsMessage.AskedEdit(), onFailure: message => BoardsMessage.AskEditFailed({ message }) }),
        )
    }),
  )
}

/** Every board this page may read, newest edit first: the browser has no thread scope, so it sees them all. */
export class LoadBoards extends Command.Service<LoadBoards>()('whiteboard-panel/LoadBoards', { args: {}, success: BoardsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(whiteboardList, {}).pipe(
          Effect.map(listed => BoardsMessage.Loaded({ boards: listed.boards })),
          Effect.catch(failed),
        )
    }),
  )
}

/** A board in the focused thread (none focused: a board of no thread), so the agent working there lists it. */
export class CreateBoard extends Command.Service<CreateBoard>()('whiteboard-panel/CreateBoard', { args: { title: Schema.String }, success: BoardsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const focused = yield* FocusedThread

      return ({ title }: { readonly title: string }) => {
        const thread = focused.current()
        return client.invoke(whiteboardCreate, thread === '' ? { title } : { title, thread }).pipe(
          Effect.map(board => BoardsMessage.Created({ board })),
          Effect.catch(failed),
        )
      }
    }),
  )
}

export class AskRemove extends Command.Service<AskRemove>()('whiteboard-panel/AskRemove', {
  args: { id: Schema.String, title: Schema.String },
  success: BoardsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, title }: { readonly id: string; readonly title: string }) =>
        askPerson<BoardsMessage>(dialogs, {
          plugin: 'whiteboard',
          title: `Remove “${title}”?`,
          body: 'It moves to Recently deleted with its drawing; whiteboard.restore brings it back.',
          confirmLabel: 'Remove board',
          tone: 'danger',
          yes: BoardsMessage.ClickedRemoveConfirmed({ id }),
          no: BoardsMessage.CancelledRemove(),
          busy: message => BoardsMessage.Failed({ message }),
        })
    }),
  )
}

export class RemoveBoard extends Command.Service<RemoveBoard>()('whiteboard-panel/RemoveBoard', { args: { id: Schema.String }, success: BoardsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(whiteboardRemove, { boardId: id, confirm: true }).pipe(
          Effect.map(() => BoardsMessage.Removed({ id })),
          Effect.catch(failed),
        )
    }),
  )
}

const messageOf = (event: CanvasEvent): BoardsMessage =>
  Match.valueTags(event, {
    Loaded: loaded => BoardsMessage.CanvasLoaded({ title: loaded.title }),
    Saving: () => BoardsMessage.CanvasSaving(),
    Saved: () => BoardsMessage.CanvasSaved(),
    Conflict: () => BoardsMessage.CanvasConflict(),
    Failed: failure => BoardsMessage.Failed({ message: failure.message }),
    LookOnly: notice => BoardsMessage.CanvasLookOnly({ message: notice.message }),
  })

/** Excalidraw on the board, while its host element is on the page: React and the editor load here, on first open. */
export const BoardCanvas = Mount.makeStream('WhiteboardCanvas', { args: { boardId: Schema.String } }, (element: Element, { boardId }) =>
  Stream.callback<CanvasEvent, never, KernelClient>(queue =>
    Effect.gen(function* () {
      const client = yield* KernelClient
      const { bindCanvas } = yield* pageCode(() => import('./canvas.ts'))
      yield* bindCanvas({ client, boardId, element, emit: event => Queue.offerUnsafe(queue, event) })
    }).pipe(
      Effect.catch(error =>
        Effect.sync(() => Queue.offerUnsafe(queue, { _tag: 'Failed', message: `${describeError(error)}; go back and open the board again` })),
      ),
      Effect.andThen(Effect.never),
    ),
  ),
)

const Status = Schema.Literals(['loading', 'saved', 'saving', 'conflict', 'look-only'])
type Status = typeof Status.Type
/** The look-only notice's Ask to edit: idle (button), asking (button busy), asked (no button), failed (message, button back). */
const AskStatus = Schema.Literals(['idle', 'asking', 'asked', 'failed'])
const statusWords = {
  loading: 'Opening…',
  saved: 'Saved',
  saving: 'Saving…',
  conflict: 'Changed elsewhere',
  'look-only': 'Look only',
} satisfies Record<Status, string>

const styles = {
  panel: css.class({ display: 'flex', flexDirection: 'column', boxSizing: 'border-box', height: '100%', minHeight: 0 }),
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  barTitle: css.class({ flex: '1', minWidth: 0, fontSize: 'sm', fontWeight: 'medium', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  status: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs' }),
  /** Excalidraw sizes itself to its parent: the canvas takes the rest of the pane. */
  canvas: css.class({ position: 'relative', flex: '1', minHeight: '320px' }),
  form: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }),
  titleInput: css.class({ flex: '1', minWidth: '160px' }),
}

const BoardsModel = Schema.Struct({
  boards: Schema.Array(BoardSummary),
  /** The New board field, kept in this panel alone. */
  title: Schema.String,
  /** The board open in this panel; `''` shows the list. */
  openId: Schema.String,
  openTitle: Schema.String,
  /** Bumped by Reload so the canvas mounts again on the stored scene. */
  generation: Schema.Number,
  status: Status,
  error: Schema.String,
  /** Why this board only shows: a warning, never the error line, since nothing failed. */
  notice: Schema.String,
  /** The thread the open board belongs to; `''` when it belongs to none (or the list did not say), so there is no one to ask. */
  openThread: Schema.String,
  askStatus: AskStatus,
  /** Why the ask failed, with its next step; shown in the error line, and the button comes back. */
  askMessage: Schema.String,
  busy: Schema.Boolean,
})
type BoardsModel = typeof BoardsModel.Type

const BoardsDef = Html.component({ name: 'Whiteboards', model: BoardsModel, message: BoardsMessage, events: IslandEvents })

/** `2026-11-29 14:02` in UTC: the same instant in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** Who sees the board: one thread's, a project's, or every thread's (made outside any thread, e.g. from the CLI). */
const scopeWord = (board: BoardSummary): string => (board.thread !== null ? 'thread' : board.project !== null ? 'project' : 'all threads')

const boardRow = BoardsDef.fragment((h, model: BoardsModel, board: BoardSummary) =>
  h.li
    .key(board.id)
    .attr('data-board', board.id)
    .class(panelClasses.row)
    .children(
      h.div
        .class(panelClasses.rowMain)
        .children(
          h.span.class(panelClasses.rowTitle).children(board.title),
          h.span.class(panelClasses.rowMeta).children(`${scopeWord(board)} · ${String(board.elementCount)} shapes · edited ${moment(board.updatedAt)}`),
        ),
      h.div.class(panelClasses.rowActions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BoardsMessage.ClickedOpen({ id: board.id }) })
          .attr('data-board-action', 'open')
          .class(buttonClasses.secondarySm)
          .children('Open'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BoardsMessage.ClickedRemove({ id: board.id }) })
          .attr('data-board-action', 'remove')
          .attr('aria-label', `Remove ${board.title}`)
          .class(buttonClasses.ghostSm)
          .children('Remove'),
      ),
    ),
)

const listView = BoardsDef.fragment((h, model: BoardsModel) =>
  h.section
    .attr('data-panel-page', '')
    .attr('aria-busy', String(model.busy))
    .class(panelClasses.pageLane)
    .children(
      PanelParts.header(h, { title: 'Whiteboards', count: model.error === '' ? model.boards.length : undefined }),
      model.error === '' ? [] : h.div.attr('data-boards-error', '').children(PanelParts.error(h, { message: model.error })),
      h.form.class(styles.form).children(
        h.label.class(styles.titleInput).children(
          h.span.class(srOnly).children('New board title'),
          h.input
            .attr('data-board-title', '')
            .attr('type', 'text')
            .attr('placeholder', 'New board title')
            .attr('maxlength', '120')
            .class(panelClasses.input)
            .value(model.title)
            .on('input', ({ value }) => BoardsMessage.TypedTitle({ value })),
        ),
        Button(h, { props: { type: 'submit', disabled: model.busy || model.title.trim() === '' }, onPress: BoardsMessage.ClickedCreate() })
          .attr('data-board-action', 'create')
          .class(buttonClasses.primarySm)
          .children('New board'),
      ),
      model.boards.length === 0
        ? model.error === ''
          ? PanelParts.empty(h, {
              icon: panelIcons.box,
              title: 'No whiteboard yet',
              text: 'Name one above, or ask an agent to draw a diagram.',
              marker: 'data-boards-empty',
            })
          : []
        : h.ul
            .attr('data-boards-list', '')
            .class(panelClasses.list)
            .children(...model.boards.map(board => boardRow(h, model, board))),
    ),
)

const boardView = BoardsDef.fragment((h, model: BoardsModel) =>
  h.section
    .attr('data-board-open', model.openId)
    .attr(sharedPanelAttribute, boardPanelKind)
    .attr(sharedIdAttribute, model.openId)
    .class(styles.panel)
    .children(
      h.div.class(styles.bar).children(
        Button(h, { props: { type: 'button' }, onPress: BoardsMessage.ClickedBack() })
          .attr('data-board-action', 'back')
          .class(buttonClasses.ghostSm)
          .children('‹ Boards'),
        h.h1.class(styles.barTitle).children(model.openTitle),
        h.span.attr('data-board-status', model.status).attr('role', 'status').class(styles.status).children(statusWords[model.status]),
        model.status === 'conflict'
          ? Button(h, { props: { type: 'button' }, onPress: BoardsMessage.ClickedReload() })
              .attr('data-board-action', 'reload')
              .class(buttonClasses.secondarySm)
              .children('Load newer version')
          : [],
      ),
      model.error === '' ? [] : PanelParts.error(h, { message: model.error }),
      model.askMessage === '' ? [] : h.div.attr('data-board-ask-error', '').children(PanelParts.error(h, { message: model.askMessage })),
      model.notice === ''
        ? []
        : AskToEdit.notice(h, {
            marker: 'board-look-only',
            text: model.notice,
            status: model.askStatus,
            onAsk: model.openThread === '' ? null : BoardsMessage.ClickedAskEdit(),
          }),
      h.div
        .key(`${model.openId}:${String(model.generation)}`)
        .attr('data-board-canvas', '')
        // On a phone the editor's tools run along the bottom: the shell's New button leaves them that corner.
        .attr('data-panel-bottom-bar', '')
        .class(styles.canvas)
        .onMount(BoardCanvas({ boardId: model.openId }).pipe(Mount.map(messageOf))),
    ),
)

export const BoardsNoDeps = BoardsDef.make({
  init: $ =>
    $.set({
      boards: [],
      title: '',
      openId: '',
      openTitle: '',
      generation: 0,
      status: 'loading',
      error: '',
      notice: '',
      openThread: '',
      askStatus: 'idle',
      askMessage: '',
      busy: true,
    }).run(LoadBoards.make({})),
  update: {
    Loaded: ($, { boards }) => $.evolve({ boards: [...boards], busy: false, error: '' }),
    TypedTitle: ($, { value }) => $.evolve({ title: value }),
    ClickedCreate: $ => ($.model.title.trim() === '' ? $ : $.evolve({ busy: true, error: '' }).run(CreateBoard.make({ title: $.model.title.trim() }))),
    Created: ($, { board }) =>
      $.evolve({
        boards: [board, ...$.model.boards],
        title: '',
        busy: false,
        openId: board.id,
        openTitle: board.title,
        status: 'loading',
        error: '',
        notice: '',
        openThread: board.thread ?? '',
        askStatus: 'idle',
        askMessage: '',
      }).emit(IslandEvents.TitleChanged({ title: board.title })),
    ClickedOpen: ($, { id }) => {
      const board = $.model.boards.find(candidate => candidate.id === id)
      return board === undefined
        ? $
        : $.evolve({
            openId: id,
            openTitle: board.title,
            status: 'loading',
            error: '',
            notice: '',
            openThread: board.thread ?? '',
            askStatus: 'idle',
            askMessage: '',
          }).emit(IslandEvents.TitleChanged({ title: board.title }))
    },
    ClickedBack: $ =>
      $.evolve({ openId: '', openTitle: '', error: '', notice: '', openThread: '', askStatus: 'idle', askMessage: '', busy: true })
        .emit(IslandEvents.TitleChanged({ title: '' }))
        .run(LoadBoards.make({})),
    ClickedRemove: ($, { id }) => {
      const board = $.model.boards.find(candidate => candidate.id === id)
      return board === undefined ? $ : $.run(AskRemove.make({ id, title: board.title }))
    },
    CancelledRemove: $ => $,
    ClickedRemoveConfirmed: ($, { id }) => $.evolve({ busy: true, error: '' }).run(RemoveBoard.make({ id })),
    Removed: ($, { id }) => $.evolve({ boards: $.model.boards.filter(board => board.id !== id), busy: false }),
    // The board of the person this page follows; the tab names it, as an Open press does.
    FollowedToBoard: ($, { id }) => {
      if (id === $.model.openId) return $
      const board = $.model.boards.find(candidate => candidate.id === id)
      const title = board?.title ?? ''
      return $.evolve({
        openId: id,
        openTitle: title,
        status: 'loading',
        error: '',
        notice: '',
        openThread: board?.thread ?? '',
        askStatus: 'idle',
        askMessage: '',
      }).emit(IslandEvents.TitleChanged({ title }))
    },
    ClickedReload: $ => $.evolve({ generation: $.model.generation + 1, status: 'loading', error: '', notice: '', askStatus: 'idle', askMessage: '' }),
    // A board the list did not know yet (followed into before the list caught up) gets its name once it loads.
    CanvasLoaded: ($, { title }) =>
      title === $.model.openTitle ? $.evolve({ status: 'saved' }) : $.evolve({ openTitle: title, status: 'saved' }).emit(IslandEvents.TitleChanged({ title })),
    CanvasSaving: $ => $.evolve({ status: 'saving' }),
    CanvasSaved: $ => $.evolve({ status: 'saved', error: '' }),
    CanvasConflict: $ => $.evolve({ status: 'conflict' }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    CanvasLookOnly: ($, { message }) => $.evolve({ status: 'look-only', notice: message }),
    ClickedAskEdit: $ =>
      $.model.openThread === '' || $.model.askStatus === 'asking'
        ? $
        : $.evolve({ askStatus: 'asking', askMessage: '' }).run(AskEdit.make({ thread: $.model.openThread })),
    AskedEdit: $ => $.evolve({ askStatus: 'asked', askMessage: '' }),
    AskEditFailed: ($, { message }) => $.evolve({ askStatus: 'failed', askMessage: message }),
  },
  // Following somebody onto a board shows it here; following them about it is the canvas's.
  subscriptions: () => [
    Subscription.make(
      'followed-board',
      followedIn(boardPanelKind).pipe(
        Stream.flatMap(followed =>
          followed === null || followed.id === null ? Stream.empty : Stream.make(BoardsMessage.FollowedToBoard({ id: followed.id })),
        ),
      ),
    ),
  ],
  view: (h, model) => (model.openId === '' ? listView(h, model) : boardView(h, model)),
})

export const BoardsEvents = IslandEvents

export const Boards = BoardsNoDeps.pipe(
  Component.provide([
    LoadBoards.layer,
    AskEdit.layer,
    CreateBoard.layer.pipe(Layer.provide(FocusedThread.layer)),
    RemoveBoard.layer,
    AskRemove.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Boards, events: BoardsEvents } satisfies IslandModule
