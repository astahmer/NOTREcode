import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { focusedThread } from '@notrecode/web-plugin/focused-thread'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Clock, Effect, Schema, Stream } from 'effect'
import { FactsList, ListedThread, RowFacts, type SidebarRow, SidebarRows, ThreadList } from '../rows.ts'

/**
 * t3code's thread sidebar (`apps/web/src/components/Sidebar.tsx` at `4ecc20bc`, MIT; reimplemented, no code copied): a
 * search row with a filter and a new-thread button, two-line rows (project and status on top, the title under them,
 * where it runs below) and the Snoozed and Settled folds at its foot. The panel's own foot (settings, links) is the
 * dock's, under it. Reads only; every press is a page command.
 */

/** How many root threads one read asks for: what a sidebar shows before a person searches. */
const pageSize = 100

export const SidebarMessage = UiSchema.TaggedEnum({
  Loaded: { threads: Schema.Array(ListedThread), facts: Schema.Array(RowFacts), now: Schema.Number },
  Failed: { message: Schema.String },
  Changed: {},
  Focused: { thread: Schema.String },
  Searched: { query: Schema.String },
  FilterPressed: {},
  NewPressed: {},
  Opened: { thread: Schema.String },
  FoldPressed: { fold: Schema.Literals(['snoozed', 'settled']) },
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
            ids.length === 0
              ? { facts: [] }
              : yield* client.invokeById('threads.facts', { threads: ids }, { readOnly: true }).pipe(Effect.flatMap(decodeFacts))
          const now = yield* Clock.currentTimeMillis

          return SidebarMessage.Loaded({ threads: listed.threads, facts: facts.facts, now })
        }).pipe(Effect.catch(error => Effect.succeed(SidebarMessage.Failed({ message: `The threads could not be read (${describeError(error)}).` }))))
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
})
type SidebarModel = typeof SidebarModel.Type

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, color: 'fg' }),
  search: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, paddingInline: 1, paddingBlock: 0.75, flex: 'none' }),
  searchField: css.class({
    flex: 1,
    minWidth: 0,
    backgroundColor: 'transparent',
    borderWidth: 0,
    color: 'fg',
    fontSize: 'sm',
    outline: 'none',
    '&::placeholder': { color: 'fg-muted' },
  }),
  glyph: css.class({ width: '16px', height: '16px', flex: 'none', color: 'fg-muted' }),
  small: css.class({ width: '12px', height: '12px', flex: 'none' }),
  list: css.class({ listStyle: 'none', margin: 0, padding: 0, paddingInline: 0.5, display: 'flex', flexDirection: 'column', gap: 0.25 }),
  scroll: css.class({ flex: 1, minHeight: 0, overflowY: 'auto' }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    width: '100%',
    textAlign: 'left',
    paddingInline: 1,
    paddingBlock: 0.75,
    borderRadius: 'sm',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    cursor: 'pointer',
    minHeight: '44px',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  selected: css.class({ backgroundColor: 'bg-active', _hover: { backgroundColor: 'bg-active' } }),
  line: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, fontSize: 'xs', color: 'fg-muted' }),
  project: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  status: css.class({ marginLeft: 'auto', flex: 'none', display: 'inline-flex', alignItems: 'center', gap: 0.25 }),
  title: css.class({ fontSize: 'sm', color: 'fg', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  unread: css.class({ fontWeight: 'semibold' }),
  model: css.class({ marginLeft: 'auto', flex: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '50%' }),
  foot: css.class({ flex: 'none', display: 'flex', flexDirection: 'column', paddingInline: 0.5, paddingBlock: 0.5 }),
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
    color: 'fg-muted',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  foldCount: css.class({ marginLeft: 'auto' }),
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

const rowView = SidebarDef.fragment((h, model: SidebarModel, row: SidebarRow) =>
  h.li.key(row.id).children(
    h.button
      .attr('type', 'button')
      .class(row.id === model.focused ? classes(styles.row, styles.selected) : styles.row)
      .attr('data-sidebar-row', row.id)
      .attr('aria-current', row.id === model.focused ? 'page' : undefined)
      .on('click', SidebarMessage.Opened({ thread: row.id }))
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
        h.span.class(row.unread ? classes(styles.title, styles.unread) : styles.title).children(row.title),
        h.span
          .class(styles.line)
          .attr('data-sidebar-meta', '')
          .children(glyph(h, model, 'monitor', styles.small), row.host, row.model === '' ? h.span : h.span.class(styles.model).children(row.model)),
      ),
  ),
)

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
    $.set({ threads: [], facts: [], now: 0, loaded: false, error: '', focused: focusedThread.current(), query: '', filtered: false, fold: '' }).run(
      LoadSidebar.make({}),
    ),
  update: {
    Loaded: ($, { threads, facts, now }) => $.evolve({ threads, facts, now, loaded: true, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    Changed: $ => $.run(LoadSidebar.make({})),
    Focused: ($, { thread }) => (thread === $.model.focused ? $ : $.evolve({ focused: thread })),
    Searched: ($, { query }) => $.evolve({ query }),
    FilterPressed: $ => $.evolve({ filtered: !$.model.filtered }),
    NewPressed: $ => $.emit(IslandEvents.RunCommand({ command: 'thread.new', input: {} })),
    Opened: ($, { thread }) => $.emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: thread } })),
    FoldPressed: ($, { fold }) => $.evolve({ fold: $.model.fold === fold ? '' : fold }),
  },
  subscriptions: () => [
    Subscription.make('notret3-sidebar-changes', changeSignals({ watch: ['threads.watch'], reloads: true }).pipe(Stream.map(() => SidebarMessage.Changed()))),
    Subscription.make('notret3-sidebar-focus', focusedThread.changes.pipe(Stream.map(thread => SidebarMessage.Focused({ thread })))),
  ],
  view: (h, model) => {
    const rows = SidebarRows.matching(SidebarRows.of({ threads: model.threads, facts: model.facts, now: model.now }), model.query)
    const shown = rows.filter(row => row.shelf === 'list' && (!model.filtered || SidebarRows.wantingALook(row)))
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
      return h.ul.class(styles.list).attr('aria-label', 'Threads').children(...shown.map(row => rowView(h, model, row)))
    }
    return h.section
      .attr('data-panel-page', '')
      .attr('data-notret3-sidebar', '')
      .class(styles.root)
      .children(
        h.div.class(styles.search).children(
          glyph(h, model, 'search', styles.glyph),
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
            .class(buttonClasses.iconHeader)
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
                .children(...folded.map(row => rowView(h, model, row))),
        ),
        h.div.class(styles.foot).children(foldView(h, model, 'snoozed', snoozed.length), foldView(h, model, 'settled', settled.length)),
      )
  },
})

export const Sidebar = SidebarNoDeps.pipe(Component.provide([LoadSidebar.layer]))

export default { component: Sidebar, events: IslandEvents } satisfies IslandModule
