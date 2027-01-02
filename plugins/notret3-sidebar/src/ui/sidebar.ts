import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { DragPreview, DragPreviews, DropEdge, dragPreviewRow } from '@notrecode/web-plugin/drag-preview'
import { describeError } from '@notrecode/web-plugin/errors'
import { focusedThread } from '@notrecode/web-plugin/focused-thread'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Clock, Effect, Schema, Stream } from 'effect'
import { FactsList, ListedThread, RowFacts, type SidebarRow, SidebarRows, ThreadList } from '../rows.ts'

/**
 * t3code's thread sidebar (`apps/web/src/components/Sidebar.tsx` at `4ecc20bc`, MIT; reimplemented, no code copied): a
 * search row with a filter and a new-thread button, two-line rows (project and status on top, the title under them,
 * where it runs below) and the Snoozed and Settled folds at its foot. The panel's own foot (settings, links) is the
 * dock's, under it; a phone, with no dock, draws the sidebar toggle above Search and Settings, Pull requests, Usage and Arrange under the folds (t3code's foot in its order; its What's new and issue buttons have no page here). Dragging a row (or Alt+Arrow, or the phone's Arrange buttons) places it, as t3code's manual order
 * does: the place is the reader's `orderAt` mark (`threads.mark`), kept on the server. Every other press is a page command.
 */

/** What a dragged row carries. */
const dragType = 'application/x-notrecode-sidebar-thread'

/** How many root threads one read asks for: what a sidebar shows before a person searches. */
const pageSize = 100

/** This panel's shareable state: its search (`p.notret3-sidebar.<panel>.q`), so a link opens the same rows. */
export const sidebarUrl = PanelUrl.make({ plugin: 'notret3-sidebar', fields: { q: Schema.String }, defaults: { q: '' } })

export const SidebarMessage = UiSchema.TaggedEnum({
  Loaded: { threads: Schema.Array(ListedThread), facts: Schema.Array(RowFacts), now: Schema.Number },
  Failed: { message: Schema.String },
  Changed: {},
  Focused: { thread: Schema.String },
  ReadUrl: { q: Schema.String },
  Searched: { query: Schema.String },
  FilterPressed: {},
  NewPressed: {},
  Opened: { thread: Schema.String },
  FoldPressed: { fold: Schema.Literals(['snoozed', 'settled']) },
  DragStarted: { thread: Schema.String },
  DraggedOver: { thread: Schema.String, edge: DropEdge },
  DragLeft: { thread: Schema.String },
  DragEnded: {},
  Dropped: { dragged: Schema.String, target: Schema.String, edge: DropEdge },
  Stepped: { thread: Schema.String, direction: Schema.Literals(['up', 'down']) },
  ArrangePressed: {},
  SettingsPressed: {},
  PullRequestsPressed: {},
  UsagePressed: {},
  ClosePressed: {},
})

const decodeList = Schema.decodeUnknownEffect(ThreadList)
const decodeFacts = Schema.decodeUnknownEffect(FactsList)

/** `threads.list { roots }` then `threads.facts` for those ids: the rows and what each row says of its thread. */
export class LoadSidebar extends Command.Service<LoadSidebar>()('notret3-sidebar/LoadSidebar', {
  args: {},
  success: SidebarMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const listed = yield* client.invokeById('threads.list', { roots: true, limit: pageSize }, { readOnly: true }).pipe(Effect.flatMap(decodeList))
          const ids = listed.threads.slice(0, 100).map(thread => thread.id)
          const facts =
            ids.length === 0 ? { facts: [] } : yield* client.invokeById('threads.facts', { threads: ids }, { readOnly: true }).pipe(Effect.flatMap(decodeFacts))
          const now = yield* Clock.currentTimeMillis

          return SidebarMessage.Loaded({ threads: listed.threads, facts: facts.facts, now })
        }).pipe(Effect.catch(error => Effect.succeed(SidebarMessage.Failed({ message: `The threads could not be read (${describeError(error)}).` }))))
    }),
  )
}

/** `threads.mark { thread, orderAt }`: the reader's place for one thread, then a fresh read. */
export class PlaceThread extends Command.Service<PlaceThread>()('notret3-sidebar/PlaceThread', {
  args: { thread: Schema.String, orderAt: Schema.Number },
  success: SidebarMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, orderAt }) =>
        client.invokeById('threads.mark', { thread, orderAt }).pipe(
          Effect.as(SidebarMessage.Changed()),
          Effect.catch(error => Effect.succeed(SidebarMessage.Failed({ message: `The thread could not be moved (${describeError(error)}).` }))),
        )
    }),
  )
}

const SidebarModel = Schema.Struct({
  threads: Schema.Array(ListedThread),
  facts: Schema.Array(RowFacts),
  now: Schema.Number,
  loaded: Schema.Boolean,
  error: Schema.String,
  focused: Schema.String,
  query: Schema.String,
  /** The filter button: only the threads that want a look. */
  filtered: Schema.Boolean,
  /** The fold open at the foot, `''` for none. */
  fold: Schema.Literals(['', 'snoozed', 'settled']),
  /** The row a drag carries and where it would land. */
  drag: DragPreview,
  /** The phone's Arrange mode: each row shows Move up and Move down. */
  arranging: Schema.Boolean,
})
type SidebarModel = typeof SidebarModel.Type

/** The rows the list shows, top first: what a drag reorders. */
const shownRows = (model: SidebarModel) =>
  SidebarRows.matching(SidebarRows.of({ threads: model.threads, facts: model.facts, now: model.now }), model.query).filter(
    row => row.shelf === 'list' && (!model.filtered || SidebarRows.wantingALook(row)),
  )

const styles = {
  // t3code's phone drawer is a sheet a step lighter than the page, 12 px short of the right edge, with a line there.
  root: css.class({
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    color: 'fg',
    phoneLayout: {
      boxSizing: 'border-box',
      width: 'calc(100% - 12px)',
      backgroundColor: 'bg-raised',
      borderRightWidth: '1px',
      borderRightStyle: 'solid',
      borderRightColor: 'border-strong',
    },
  }),
  // t3code's search row: 28 px high, 10 px under the header, its glyph 16 px in, the rows 12 px under it.
  search: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '28px',
    paddingLeft: 2,
    paddingRight: 1,
    $raw: { marginTop: '10px', marginBottom: '10px' },
    flex: 'none',
    // t3code's phone drawer: Search 4 px closer to the toggle, the first row 11 px higher than the wide page's spacing gives.
    phoneLayout: { $raw: { marginTop: '6px', marginBottom: '3px' } },
  }),
  searchField: css.class({
    flex: 1,
    minWidth: 0,
    backgroundColor: 'transparent',
    borderWidth: 0,
    color: 'fg',
    fontSize: 'sm',
    outline: 'none',
    // t3code's Search reads in the text colour, as its glyph does, not muted.
    '&::placeholder': { color: 'fg' },
    // t3code's phone Search reads at the wide page's size; a phone's 16 px field size would draw it larger.
    '[data-phone] &': { fontSize: 'sm' },
  }),
  glyph: css.class({ width: '16px', height: '16px', flex: 'none', color: 'fg-muted' }),
  searchGlyph: css.class({ color: 'fg' }),
  // t3code's filter sits 28 px left of the new-thread button; the icon buttons' own room put ours 10 px further off.
  filter: css.class({ $raw: { marginRight: '-10px' }, phoneLayout: { marginRight: 0 } }),
  small: css.class({ width: '12px', height: '12px', flex: 'none' }),
  list: css.class({ listStyle: 'none', margin: 0, paddingBlock: 0, paddingInline: 1, display: 'flex', flexDirection: 'column', $raw: { gap: '5px' } }),
  scroll: css.class({ flex: 1, minHeight: 0, overflowY: 'auto' }),
  item: css.class({ display: 'flex', alignItems: 'stretch', gap: 0.25, borderRadius: 'md' }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    // t3code's SidebarThreadRow: a 78 px row inset 8 px from the sidebar's edges, its text 10 px in, `rounded-md`; the
    // project line, 6 px, the title, 2 px, the host line (`title`, `meta`).
    flex: 1,
    minWidth: 0,
    width: '100%',
    textAlign: 'left',
    paddingInline: 1.25,
    paddingTop: 1.25,
    paddingBottom: 1,
    borderRadius: 'md',
    borderWidth: 0,
    color: 'fg',
    cursor: 'pointer',
    minHeight: '78px',
  }),
  // The wash is on one class or the other, never both: two atomic backgrounds on one row follow the stylesheet's order.
  idle: css.class({ backgroundColor: 'transparent', _hover: { backgroundColor: 'bg-hover' } }),
  selected: css.class({ backgroundColor: 'bg-active' }),
  meta: css.class({ marginTop: 0.25 }),
  line: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, fontSize: 'xs', color: 'fg-muted' }),
  project: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  status: css.class({ marginLeft: 'auto', flex: 'none', display: 'inline-flex', alignItems: 'center', gap: 0.25 }),
  // t3code's title: `text-sm` at three quarters of the foreground; the open thread's and an unread one's are `font-medium` in full.
  title: css.class({
    marginTop: 0.75,
    fontSize: 'sm',
    fontWeight: 'normal',
    color: 'fg',
    opacity: 0.75,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  strong: css.class({ fontWeight: 'medium', opacity: 1 }),
  // t3code's row ends in the provider's small mark, not the model's name (the name is its tip and label).
  model: css.class({ marginLeft: 'auto', flex: 'none', display: 'inline-flex', alignItems: 'center', '& > span': { width: '14px', height: '14px' } }),
  foot: css.class({ flex: 'none', display: 'flex', flexDirection: 'column', paddingInline: 1, paddingBlock: 1 }),
  // t3code's icon foot under the folds. A wide page has the dock's foot row there; a phone opens this panel over the whole
  // page with no dock, so the panel draws the row itself, 44 px targets.
  phoneFoot: css.class({ display: 'none', phoneLayout: { display: 'flex', alignItems: 'center', gap: 0.5, paddingInline: 0.5 } }),
  phoneFootButton: css.class({ phoneLayout: { minWidth: 'tap', minHeight: 'tap' } }),
  // t3code's phone drawer keeps the sidebar toggle at its top left, above Search; a wide page has the dock's own toggle.
  phoneHead: css.class({ display: 'none', phoneLayout: { display: 'flex', alignItems: 'center', paddingInline: 0.5, paddingTop: 0.5 } }),
  fold: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    width: '100%',
    paddingInline: 1,
    minHeight: '32px',
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    // t3code's Snoozed and Settled read in the text colour.
    color: 'fg',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  foldCount: css.class({ marginLeft: 'auto' }),
  move: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 'tap',
    minHeight: 'tap',
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _disabled: { opacity: 0.4, cursor: 'default' },
  }),
  note: css.class({ paddingInline: 1.5, paddingBlock: 1, fontSize: 'xs', color: 'fg-muted' }),
}

const tones = {
  success: css.class({ color: 'success-ink' }),
  accent: css.class({ color: 'accent-ink' }),
  warning: css.class({ color: 'warning-ink' }),
  danger: css.class({ color: 'danger-ink' }),
}

const toneIcons = { success: 'circleCheck', accent: 'activity', warning: 'alert', danger: 'triangleAlert' } as const

const SidebarDef = Html.component({ name: 'Notret3Sidebar', model: SidebarModel, message: SidebarMessage, events: IslandEvents })

const glyph = SidebarDef.fragment((h, _model: SidebarModel, name: keyof typeof iconMasks, size: string) =>
  h.span.class(classes(iconMasks[name], size)).attr('aria-hidden', 'true'),
)

/** One row; `place` is its index in the shown list and how many it holds, `null` in a fold, where nothing moves. */
const rowView = SidebarDef.fragment((h, model: SidebarModel, row: SidebarRow, place: { readonly at: number; readonly of: number } | null) => {
  const moving = place !== null
  const button = h.button
    .attr('type', 'button')
    .class(classes(styles.row, row.id === model.focused ? styles.selected : styles.idle))
    .attr('data-sidebar-row', row.id)
    .attr('aria-current', row.id === model.focused ? 'page' : undefined)
    .attr('aria-keyshortcuts', moving ? 'Alt+ArrowUp Alt+ArrowDown' : undefined)
    .on('click', SidebarMessage.Opened({ thread: row.id }))
    .on(
      'keydown',
      ({ key, alt }) => {
        if (place === null || !alt) return undefined
        if (key === 'ArrowUp' && place.at > 0) return SidebarMessage.Stepped({ thread: row.id, direction: 'up' })
        if (key === 'ArrowDown' && place.at < place.of - 1) return SidebarMessage.Stepped({ thread: row.id, direction: 'down' })

        return undefined
      },
      { preventDefault: true },
    )
    .children(
      h.span.class(styles.line).children(
        h.span
          .class(styles.project)
          .attr('data-sidebar-project', '')
          .children(glyph(h, model, 'folder', styles.small), row.project === '' ? 'No project' : row.project),
        row.status._tag === 'state'
          ? h.span
              .class(classes(styles.status, tones[row.status.tone]))
              .attr('data-sidebar-status', row.status.label)
              .children(glyph(h, model, toneIcons[row.status.tone], styles.small), row.status.label)
          : h.span.class(styles.status).attr('data-sidebar-age', '').children(row.status.label),
      ),
      h.span.class(row.unread || row.id === model.focused ? classes(styles.title, styles.strong) : styles.title).children(row.title),
      h.span
        .class(classes(styles.line, styles.meta))
        .attr('data-sidebar-meta', '')
        .children(
          glyph(h, model, 'server', styles.small),
          row.host,
          row.model === ''
            ? h.span
            : h.span
                .class(styles.model)
                .attr('role', 'img')
                .attr('aria-label', row.model)
                .attr('data-tip', row.model)
                .attr('data-sidebar-model', row.model)
                .children(providerIcon(h, { agent: '', provider: row.model.split('/')[0] ?? '', model: row.model })),
        ),
    )
  if (place === null) return h.li.key(row.id).class(styles.item).children(button)
  const moves = model.arranging
    ? [
        h.button
          .attr('type', 'button')
          .class(styles.move)
          .attr('aria-label', `Move ${row.title} up`)
          .attr('data-sidebar-move', 'up')
          .attr('disabled', place.at === 0 ? '' : undefined)
          .on('click', SidebarMessage.Stepped({ thread: row.id, direction: 'up' }))
          .children(glyph(h, model, 'arrowUp', styles.glyph)),
        h.button
          .attr('type', 'button')
          .class(styles.move)
          .attr('aria-label', `Move ${row.title} down`)
          .attr('data-sidebar-move', 'down')
          .attr('disabled', place.at === place.of - 1 ? '' : undefined)
          .on('click', SidebarMessage.Stepped({ thread: row.id, direction: 'down' }))
          .children(glyph(h, model, 'arrowDown', styles.glyph)),
      ]
    : []

  return h.li
    .key(row.id)
    .class(styles.item, dragPreviewRow)
    .attr('data-sidebar-item', row.id)
    .attr('data-dragging', DragPreviews.draggingAttr(model.drag, row.id))
    .attr('data-drop-edge', DragPreviews.dropEdgeAttr(model.drag, row.id))
    .draggable({ [dragType]: row.id }, { effectAllowed: 'move' })
    .on('dragstart', () => SidebarMessage.DragStarted({ thread: row.id }))
    .on('dragend', () => SidebarMessage.DragEnded())
    .dropTarget({ accepts: [dragType], dropEffect: 'move' })
    .on('dragover', ({ y, height }) => SidebarMessage.DraggedOver({ thread: row.id, edge: DragPreviews.edgeAt({ y, height }) }))
    .on('dragleave', () => SidebarMessage.DragLeft({ thread: row.id }))
    .on('drop', ({ data, y, height }) => {
      const dragged = data[dragType] ?? ''

      return dragged === '' ? SidebarMessage.DragEnded() : SidebarMessage.Dropped({ dragged, target: row.id, edge: DragPreviews.edgeAt({ y, height }) })
    })
    .children(button, ...moves)
})

/**
 * The model once `dragged` lands on `edge` of `target`: its new rank in the facts at once (so the row stays where it
 * was dropped while the write runs), and the `orderAt` to write; `null` when nothing moves.
 */
const placedAt = (model: SidebarModel, input: { readonly dragged: string; readonly target: string; readonly edge: DropEdge }) => {
  const shown = shownRows(model)
  const before = shown.map(row => row.id)
  const ids = DragPreviews.placed({ order: before, ...input })
  const byId = new Map(shown.map(row => [row.id, row]))
  const order = ids.flatMap(id => {
    const found = byId.get(id)

    return found === undefined ? [] : [found]
  })
  // Dropped where it already was: nothing to write.
  const orderAt = ids.join('\n') === before.join('\n') ? null : SidebarRows.rankBetween({ order, dragged: input.dragged })
  if (orderAt === null) return null
  const facts = model.facts.map(fact => (fact.thread === input.dragged ? { ...fact, orderAt } : fact))

  return { facts, orderAt }
}

const foldView = SidebarDef.fragment((h, model: SidebarModel, fold: 'snoozed' | 'settled', count: number) =>
  h.button
    .attr('type', 'button')
    .class(styles.fold)
    .attr('data-sidebar-fold', fold)
    .attr('aria-expanded', String(model.fold === fold))
    .on('click', SidebarMessage.FoldPressed({ fold }))
    .children(
      fold === 'snoozed' ? 'Snoozed' : 'Settled',
      h.span.class(styles.foldCount).children(String(count)),
      glyph(h, model, model.fold === fold ? 'chevronDown' : 'chevron', styles.small),
    ),
)

export const SidebarNoDeps = SidebarDef.make({
  init: $ =>
    $.set({
      threads: [],
      facts: [],
      now: 0,
      loaded: false,
      error: '',
      focused: focusedThread.current(),
      query: '',
      filtered: false,
      fold: '',
      drag: DragPreviews.idle,
      arranging: false,
    }).run(
      sidebarUrl.load(values => SidebarMessage.ReadUrl(values)),
      LoadSidebar.make({}),
    ),
  update: {
    Loaded: ($, { threads, facts, now }) => $.evolve({ threads, facts, now, loaded: true, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    Changed: $ => $.run(LoadSidebar.make({})),
    Focused: ($, { thread }) => (thread === $.model.focused ? $ : $.evolve({ focused: thread })),
    ReadUrl: ($, { q }) => $.evolve({ query: q }),
    Searched: ($, { query }) => $.evolve({ query }).run(sidebarUrl.save({ q: query })),
    FilterPressed: $ => $.evolve({ filtered: !$.model.filtered }),
    NewPressed: $ => $.emit(IslandEvents.RunCommand({ command: 'thread.new', input: {} })),
    Opened: ($, { thread }) => $.emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: thread } })),
    FoldPressed: ($, { fold }) => $.evolve({ fold: $.model.fold === fold ? '' : fold }),
    DragStarted: ($, { thread }) => $.evolve({ drag: DragPreviews.started(thread) }),
    DraggedOver: ($, { thread, edge }) => $.evolve({ drag: DragPreviews.pointed($.model.drag, { id: thread, edge }) }),
    DragLeft: ($, { thread }) => $.evolve({ drag: DragPreviews.left($.model.drag, thread) }),
    DragEnded: $ => $.evolve({ drag: DragPreviews.idle }),
    Dropped: ($, input) => {
      const placed = placedAt($.model, input)
      if (placed === null) return $.evolve({ drag: DragPreviews.idle })

      return $.evolve({ drag: DragPreviews.idle, facts: placed.facts }).run(PlaceThread.make({ thread: input.dragged, orderAt: placed.orderAt }))
    },
    Stepped: ($, { thread, direction }) => {
      const ids = shownRows($.model).map(row => row.id)
      const at = ids.indexOf(thread)
      const target = ids[direction === 'up' ? at - 1 : at + 1]
      if (at === -1 || target === undefined) return $
      const placed = placedAt($.model, { dragged: thread, target, edge: direction === 'up' ? 'before' : 'after' })

      return placed === null ? $ : $.evolve({ facts: placed.facts }).run(PlaceThread.make({ thread, orderAt: placed.orderAt }))
    },
    ArrangePressed: $ => $.evolve({ arranging: !$.model.arranging }),
    SettingsPressed: $ => $.emit(IslandEvents.RunCommand({ command: 'settings.open', input: {} })),
    PullRequestsPressed: $ => $.emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'pull-requests' } })),
    UsagePressed: $ => $.emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'usage' } })),
    // The phone draws this panel over the page it was opened from (the header's sidebar button): its toggle goes back there.
    ClosePressed: $ => $.emit(IslandEvents.RunCommand({ command: 'history.back', input: {} })),
  },
  subscriptions: () => [
    Subscription.make('notret3-sidebar-changes', changeSignals({ watch: ['threads.watch'], reloads: true }).pipe(Stream.map(() => SidebarMessage.Changed()))),
    Subscription.make('notret3-sidebar-focus', focusedThread.changes.pipe(Stream.map(thread => SidebarMessage.Focused({ thread })))),
    Subscription.make('notret3-sidebar-url', sidebarUrl.changes.pipe(Stream.map(values => SidebarMessage.ReadUrl(values)))),
  ],
  view: (h, model) => {
    const rows = SidebarRows.matching(SidebarRows.of({ threads: model.threads, facts: model.facts, now: model.now }), model.query)
    const shown = shownRows(model)
    const snoozed = rows.filter(row => row.shelf === 'snoozed')
    const settled = rows.filter(row => row.shelf === 'settled')
    const folded = model.fold === 'snoozed' ? snoozed : model.fold === 'settled' ? settled : []
    // The list, or the one line that says why there is none.
    const listBody = () => {
      if (model.error !== '')
        return h.p.class(styles.note).attr('role', 'alert').children(`${model.error} Check that the threads plugin is on with \`notre plugins list\`.`)
      if (!model.loaded) return h.p.class(styles.note).children('Reading the threads…')
      if (shown.length === 0 && folded.length === 0)
        return h.p
          .class(styles.note)
          .attr('data-sidebar-empty', '')
          .children(model.query !== '' || model.filtered ? 'No thread matches.' : 'No threads yet.')
      return h.ul
        .class(styles.list)
        .attr('aria-label', 'Threads')
        .children(...shown.map((row, at) => rowView(h, model, row, { at, of: shown.length })))
    }
    return h.section
      .attr('data-panel-page', '')
      .attr('data-panel-flush', '')
      .attr('data-notret3-sidebar', '')
      .class(styles.root)
      .children(
        h.div
          .class(styles.phoneHead)
          .attr('data-sidebar-phone-head', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(buttonClasses.iconHeader, styles.phoneFootButton))
              .attr('aria-label', 'Toggle sidebar')
              .attr('data-tip', 'Toggle sidebar')
              .attr('data-sidebar-close', '')
              .on('click', SidebarMessage.ClosePressed())
              .children(glyph(h, model, 'sidebar', styles.glyph)),
          ),
        h.div.class(styles.search).children(
          glyph(h, model, 'search', classes(styles.glyph, styles.searchGlyph)),
          h.input
            .class(styles.searchField)
            .attr('type', 'search')
            .attr('placeholder', 'Search')
            .attr('aria-label', 'Search threads')
            .attr('data-sidebar-search', '')
            .value(model.query)
            .on('input', ({ value }) => SidebarMessage.Searched({ query: value })),
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.iconHeader, styles.filter))
            .attr('aria-label', model.filtered ? 'Show every thread' : 'Show only threads that want a look')
            .attr('aria-pressed', String(model.filtered))
            .attr('data-sidebar-filter', '')
            .on('click', SidebarMessage.FilterPressed())
            .children(glyph(h, model, 'filter', styles.glyph)),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.iconHeader)
            .attr('aria-label', 'New thread')
            .attr('data-sidebar-new', '')
            .on('click', SidebarMessage.NewPressed())
            .children(glyph(h, model, 'compose', styles.glyph)),
        ),
        h.div.class(styles.scroll).children(
          listBody(),
          folded.length === 0
            ? h.span
            : h.ul
                .class(styles.list)
                .attr('aria-label', model.fold === 'snoozed' ? 'Snoozed' : 'Settled')
                .attr('data-sidebar-folded', model.fold)
                .children(...folded.map(row => rowView(h, model, row, null))),
        ),
        h.div.class(styles.foot).children(foldView(h, model, 'snoozed', snoozed.length), foldView(h, model, 'settled', settled.length)),
        h.div
          .class(styles.phoneFoot)
          .attr('data-sidebar-phone-foot', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(buttonClasses.iconHeader, styles.phoneFootButton))
              .attr('aria-label', 'Settings')
              .attr('data-sidebar-settings', '')
              .on('click', SidebarMessage.SettingsPressed())
              .children(glyph(h, model, 'settings', styles.glyph)),
            h.button
              .attr('type', 'button')
              .class(classes(buttonClasses.iconHeader, styles.phoneFootButton))
              .attr('aria-label', 'Pull requests')
              .attr('data-sidebar-pull-requests', '')
              .on('click', SidebarMessage.PullRequestsPressed())
              .children(glyph(h, model, 'pullRequest', styles.glyph)),
            h.button
              .attr('type', 'button')
              .class(classes(buttonClasses.iconHeader, styles.phoneFootButton))
              .attr('aria-label', 'Usage')
              .attr('data-sidebar-usage', '')
              .on('click', SidebarMessage.UsagePressed())
              .children(glyph(h, model, 'chart', styles.glyph)),
            h.button
              .attr('type', 'button')
              .class(classes(buttonClasses.iconHeader, styles.phoneFootButton))
              .attr('aria-label', model.arranging ? 'Done arranging threads' : 'Arrange threads')
              .attr('aria-pressed', String(model.arranging))
              .attr('data-sidebar-arrange', '')
              .on('click', SidebarMessage.ArrangePressed())
              .children(glyph(h, model, 'rows', styles.glyph)),
          ),
      )
  },
})

export const Sidebar = SidebarNoDeps.pipe(Component.provide([LoadSidebar.layer, PlaceThread.layer]))

export default { component: Sidebar, events: IslandEvents } satisfies IslandModule
