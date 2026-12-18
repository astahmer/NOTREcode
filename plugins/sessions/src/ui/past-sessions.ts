import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose as markdownProse } from '@notrecode/web-plugin/markdown-blocks'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { SearchHit, SessionMessage, SessionSummary, sessionsImport, sessionsSearch, sessionsShow } from '../contracts.ts'
import { Effect, Layer, Schema, Stream } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { SessionSources } from './session-sources.ts'

/**
 * Settings › Past sessions (channel parity rank 7): the sessions Claude Code, Codex, opencode and pi already recorded,
 * found with `sessions.search`, read again with `sessions.show`, and turned into a real notrecode thread by
 * `sessions.import` behind a confirmation. Until this section the archive had a CLI and an agent surface only, so a
 * browser could not reach a session it had recorded in another tool.
 *
 * Read-first: the section searches and reads, and the one write it has is named, per session, and asked before it runs.
 * Snippets and messages arrive redacted from the plugin; the raw file is never changed. An Effect UI island
 * (`effect-ui/island.ts`) opened as a Settings tab; the query and the open session are the URL's `sessionQ` and
 * `session` (`url-state.ts`), so a reload or a link opens the same search and the same session.
 */

/** The hits one search asks for: a settings list's worth, ranked by the operation. */
const hitLimit = 20

/** One page of a session's messages: enough to recognize it, short enough to draw on a phone. */
const pageSize = 50

/** Settings › Past sessions' own URL state (`p.past-sessions.q`, `.session`): the search and the session a link opens. */
export const pastSessionsUrl = PanelUrl.make({
  plugin: 'past-sessions',
  fields: { q: Schema.String, session: Schema.String },
  defaults: { q: '', session: '' },
})

const openedByUrl = (values: typeof pastSessionsUrl.defaults) => PastSessionsMessage.OpenedByUrl({ query: values.q, id: values.session })

export const PastSessionsMessage = UiSchema.TaggedEnum({
  Searched: { hits: Schema.Array(SearchHit), indexing: Schema.Boolean },
  /** One session read again: `append` says whether it is the next page of the open one or a session just opened. */
  Loaded: { session: SessionSummary, messages: Schema.Array(SessionMessage), next: Schema.NullOr(Schema.Int), append: Schema.Boolean },
  /** A session read that failed for `id`: a section that moved on to another session shows none of it. */
  DetailFailed: { id: Schema.String, message: Schema.String },
  /** The thread `sessions.import` made, named in the notice so the reader knows where to find it. */
  Imported: { threadId: Schema.String, title: Schema.String },
  TypedQuery: { value: Schema.String },
  /** The section opened, or the address bar moved (Back or Forward): this is the search and the session it names now. */
  OpenedByUrl: { query: Schema.String, id: Schema.String },
  ClickedSearch: {},
  ClickedOpen: { id: Schema.String },
  ClickedMore: {},
  /** Import is asked first: `ClickedImport` opens the question, `Confirmed` runs it. */
  ClickedImport: { id: Schema.String },
  Cancelled: {},
  Confirmed: {},
  Failed: { message: Schema.String },
})

/** `sessions.search`: the archive's hits, ranked by distinct query words, then relevance, then newest. */
export class SearchSessions extends Command.Service<SearchSessions>()('past-sessions-island/SearchSessions', {
  args: { query: Schema.String },
  success: PastSessionsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ query }: { readonly query: string }) =>
        client.invoke(sessionsSearch, { query, limit: hitLimit }).pipe(
          Effect.match({
            onSuccess: result => PastSessionsMessage.Searched({ hits: result.hits, indexing: result.indexing }),
            onFailure: error => PastSessionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `sessions.show`: one session read again from its raw file, a page of redacted messages at a time. */
export class ShowSession extends Command.Service<ShowSession>()('past-sessions-island/ShowSession', {
  args: { id: Schema.String, offset: Schema.Int },
  success: PastSessionsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, offset }: { readonly id: string; readonly offset: number }) =>
        client.invoke(sessionsShow, { id, offset, limit: pageSize }).pipe(
          Effect.match({
            onSuccess: result => PastSessionsMessage.Loaded({ session: result.session, messages: result.messages, next: result.next, append: offset > 0 }),
            onFailure: error => PastSessionsMessage.DetailFailed({ id, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `sessions.import`: this session as a thread, through `threads.import`; the raw file stays as it is. */
/** Import asks first: a person answers it in the page dialog, and their answer is `Confirmed` or `Cancelled`. */
export class AskConfirm extends Command.Service<AskConfirm>()('past-sessions-island/AskConfirm', {
  args: { title: Schema.String, body: Schema.String, confirmLabel: Schema.String, danger: Schema.Boolean },
  success: PastSessionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({
        title,
        body,
        confirmLabel,
        danger,
      }: {
        readonly title: string
        readonly body: string
        readonly confirmLabel: string
        readonly danger: boolean
      }) =>
        askPerson<typeof PastSessionsMessage.Type>(dialogs, {
          plugin: 'sessions',
          title,
          body,
          confirmLabel,
          tone: danger ? 'danger' : 'primary',
          yes: PastSessionsMessage.Confirmed(),
          no: PastSessionsMessage.Cancelled(),
          busy: message => PastSessionsMessage.Failed({ message }),
        })
    }),
  )
}

export class ImportSession extends Command.Service<ImportSession>()('past-sessions-island/ImportSession', {
  args: { id: Schema.String },
  success: PastSessionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(sessionsImport, { id }).pipe(
          Effect.match({
            onSuccess: thread => PastSessionsMessage.Imported({ threadId: thread.id, title: thread.title }),
            onFailure: error => PastSessionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const pillBase = { paddingBlock: 0, $raw: { paddingInline: '7px' }, borderRadius: 'xs', fontSize: '2xs', fontWeight: 'medium' } as const

const styles = {
  search: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5, marginBottom: 1.5 }),
  searchField: css.class({
    boxSizing: 'border-box',
    flex: '1 1 200px',
    minWidth: 0,
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    _focusVisible: { borderColor: 'accent' },
    phone: { minHeight: '44px' },
  }),
  list: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', listStyle: 'none' }),
  row: css.class({ '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } }),
  head: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, paddingBlock: 1.25, paddingInline: 1.75, phone: { flexWrap: 'wrap' } }),
  /** The whole row of facts is the tap target: 44 px on a phone, and the keyboard reaches it as one button. */
  facts: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 0.5,
    flex: '1 1 auto',
    minWidth: '0px',
    padding: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  source: css.class(pillBase, { backgroundColor: 'bg-muted', color: 'fg-muted' }),
  title: css.class({ fontSize: 'md', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  snippet: css.class({ color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  factsLine: css.class({ color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap', flexShrink: 0 }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, paddingBottom: 1.25, paddingInline: 1.75 }),
  detail: css.class({ paddingTop: 0.5 }),
  messages: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 1, paddingInline: 1.75, paddingBottom: 1.25 }),
  message: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, fontSize: 'sm', overflowWrap: 'anywhere' }),
  role: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  text: css.class({ margin: 0 }),
}

const PastSessionsModel = Schema.Struct({
  /** The search's hits; `null` until a search ran, which is not the same as a search that matched nothing. */
  hits: Schema.NullOr(Schema.Array(SearchHit)),
  query: Schema.String,
  /** A bulk index is still running: the hits can grow while the reader looks at them. */
  indexing: Schema.Boolean,
  /** The session whose messages are open; `''` when every row is collapsed. */
  open: Schema.String,
  session: Schema.NullOr(SessionSummary),
  messages: Schema.Array(SessionMessage),
  next: Schema.NullOr(Schema.Int),
  /** The session whose import waits for its confirmation; `''` when none does. */
  pending: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  /** The page offset Load more asked for and has not received: `null` when no page is on its way. */
  more: Schema.NullOr(Schema.Int),
})

type PastSessionsModel = typeof PastSessionsModel.Type

const PastSessionsDef = Html.component({ name: 'PastSessions', model: PastSessionsModel, message: PastSessionsMessage, events: IslandEvents })

/** `2026-11-26 18:02` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** One row of facts, beside the source's own pill: how many messages, and when the session last changed. */
const rowFacts = (row: SessionSummary): string => `${TextKit.plural({ count: row.messages, one: 'message' })} · ${moment(row.updatedAt)}`

/** The whole row of facts opens the session: one button, so the keyboard reaches it and a phone taps it once. */
const hitRow = PastSessionsDef.fragment((h, model: PastSessionsModel, match: SearchHit) =>
  h.li
    .key(match.session.id)
    .attr('data-session-hit', match.session.id)
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        Button(h, { props: { type: 'button' }, onPress: PastSessionsMessage.ClickedOpen({ id: model.open === match.session.id ? '' : match.session.id }) })
          .attr('data-session-open', match.session.id)
          .attr('aria-expanded', String(model.open === match.session.id))
          .class(styles.facts)
          .children(
            h.span
              .attr('data-session-title', match.session.id)
              .class(styles.title)
              .children(match.session.title === '' ? match.session.id : match.session.title),
            h.span.attr('data-session-snippet', match.session.id).class(styles.snippet).children(match.snippet),
          ),
        h.span.class(styles.source).attr('data-session-source', match.session.source).children(match.session.source),
        h.span.class(styles.factsLine).children(rowFacts(match.session)),
      ),
      model.open === match.session.id ? detailView(h, model, match.session) : [],
    ),
)

/** The open session: its facts, a page of messages, the next page, and the one write this section has. */
const detailView = PastSessionsDef.fragment((h, model: PastSessionsModel, row: SessionSummary) =>
  h.div
    .attr('data-session-detail', row.id)
    .class(styles.detail)
    .children(
      model.messages.length === 0
        ? model.busy || model.error !== ''
          ? []
          : h.p.attr('data-session-messages-empty', row.id).class(classes(settingsNote, styles.snippet)).children('This session has no message yet.')
        : h.ul
            .attr('data-session-messages', row.id)
            .class(styles.messages)
            .children(
              ...model.messages.map(entry =>
                h.li
                  .key(`${row.id}:${entry.seq}`)
                  .attr('data-session-message', `${row.id}:${entry.seq}`)
                  .class(styles.message)
                  .children(
                    h.span.attr('data-session-role', String(entry.seq)).class(styles.role).children(entry.role),
                    h.div
                      .attr('data-session-text', String(entry.seq))
                      .class(classes(markdownProse, styles.text))
                      .children(...markdownNodes(h, entry.text)),
                  ),
              ),
            ),
      h.div.class(styles.actions).children(
        model.next === null
          ? []
          : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PastSessionsMessage.ClickedMore() })
              .attr('data-action', 'more')
              .class(buttonClasses.secondarySm)
              .children('Load more'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PastSessionsMessage.ClickedImport({ id: row.id }) })
          .attr('data-session-action', 'import')
          .attr('aria-label', `Import ${row.title === '' ? row.id : row.title} as a thread`)
          .class(buttonClasses.secondarySm)
          .children('Import as a thread'),
      ),
    ),
)

/** The session `id` open: keep the messages of the session already open, drop another one's. */
const opened = (model: PastSessionsModel, id: string): PastSessionsModel =>
  id === ''
    ? // Nothing is being read for the section any more, and the page offset a closed session was still owed is gone.
      { ...model, open: '', session: null, messages: [], next: null, pending: '', more: null, busy: false }
    : { ...model, open: id, session: null, messages: [], next: null, pending: '', notice: '', error: '', busy: true, more: null }

export const PastSessionsNoDeps = PastSessionsDef.make({
  // A link may carry the search and the session it opened: both load with the section.
  init: $ =>
    $.set({
      hits: null,
      query: '',
      indexing: false,
      open: '',
      session: null,
      messages: [],
      next: null,
      pending: '',
      notice: '',
      error: '',
      busy: false,
      more: null,
    }).run(pastSessionsUrl.load(openedByUrl)),
  update: {
    Searched: ($, { hits, indexing }) => $.evolve({ hits, indexing, busy: false, error: '' }),
    // A page answers the session the reader has open and the page that asked for it, not the panel: closing a session
    // or leaving it through Back keeps its read alive, so that read still lands on a section that moved on.
    Loaded: ($, { session, messages, next, append }) => {
      if ($.model.open !== session.id) return $.evolve({})
      if (append ? $.model.more === null : $.model.session !== null) return $.evolve({})
      return $.evolve({ session, messages: append ? [...$.model.messages, ...messages] : messages, next, more: null, busy: false, error: '' })
    },
    DetailFailed: ($, { id, message }) => ($.model.open === id ? $.evolve({ busy: false, more: null, error: message }) : $.evolve({})),
    Imported: ($, { threadId, title }) =>
      $.evolve({
        pending: '',
        busy: false,
        // The palette and the thread list own opening a thread; the notice names where it is instead of leaving a dead end.
        notice: `Imported “${title === '' ? threadId : title}” as a thread. It is in the thread list.`,
        error: '',
      }),
    TypedQuery: ($, { value }) => $.evolve({ query: value }).run(pastSessionsUrl.save({ q: value.trim() === '' ? '' : value })),
    OpenedByUrl: ($, { query, id }) => {
      const next = $.evolve({ ...opened($.model, id), query })
      return next.run(
        ...(query.trim() === '' ? [] : [SearchSessions.make({ query: query.trim() })]),
        ...(id === '' ? [] : [ShowSession.make({ id, offset: 0 })]),
      )
    },
    ClickedSearch: $ => $.evolve({ busy: true, notice: '', error: '' }).run(SearchSessions.make({ query: $.model.query.trim() })),
    ClickedOpen: ($, { id }) => {
      // The row that is open closes it, whether the command names it or names nothing: one session at a time.
      const closing = id === '' || $.model.open === id
      return closing
        ? $.evolve(opened($.model, '')).run(pastSessionsUrl.save({ session: '' }))
        : $.evolve(opened($.model, id)).run(pastSessionsUrl.save({ session: id }), ShowSession.make({ id, offset: 0 }))
    },
    ClickedMore: $ => {
      const next = $.model.next
      // One page at a time: a press while a page is on its way would read the same offset again.
      if (next === null || $.model.open === '' || $.model.more !== null) return $.evolve({})
      return $.evolve({ busy: true, error: '', more: next }).run(ShowSession.make({ id: $.model.open, offset: next }))
    },
    ClickedImport: ($, { id }) => {
      const row = $.model.session?.id === id ? $.model.session : $.model.hits?.find(hit => hit.session.id === id)?.session
      const name = row === undefined || row.title === '' ? id : row.title
      return $.evolve({ pending: id, notice: '' }).run(
        AskConfirm.make({
          title: `Import “${name}” as a thread?`,
          body: `Its messages become a notrecode thread, its tool calls and results as typed parts, redacted; ${row?.path === null ? 'the source' : 'its raw file'} stays as it is.`,
          confirmLabel: 'Import',
          danger: false,
        }),
      )
    },
    Cancelled: $ => $.evolve({ pending: '' }),
    Confirmed: $ => {
      const pending = $.model.pending
      if (pending === '') return $.evolve({})
      return $.evolve({ pending: '', busy: true, error: '' }).run(ImportSession.make({ id: pending }))
    },
    Failed: ($, { message }) => $.evolve({ busy: false, pending: '', error: message }),
  },
  subscriptions: () => [
    // The search and the open session are what a link carries, so Back and Forward are those choices again.
    Subscription.make('pastSessionsUrl', pastSessionsUrl.changes.pipe(Stream.map(openedByUrl))),
  ],
  view: (h, model) =>
    h.section
      .attr('id', 'past-sessions-panel')
      .attr('aria-busy', String(model.busy))
      .class(classes(settingsPanel, phoneTargets))
      .children(
        model.error === ''
          ? h.p.attr('id', 'past-sessions-error')
          : h.p.attrs({ id: 'past-sessions-error', role: 'alert' }).class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('id', 'past-sessions-notice').attr('role', 'status').class(settingsNote).children(model.notice),
        h.div
          .attr('data-past-sessions-search', '')
          .class(styles.search)
          .children(
            h.input
              .attr('id', 'past-sessions-search')
              .attr('type', 'search')
              .attr('aria-label', 'Search archived sessions')
              .attr('placeholder', 'Search archived sessions')
              .class(styles.searchField)
              .value(model.query)
              .on('input', ({ value }) => PastSessionsMessage.TypedQuery({ value })),
            Button(h, { props: { type: 'button', disabled: model.busy || model.query.trim() === '' }, onPress: PastSessionsMessage.ClickedSearch() })
              .attr('data-action', 'search')
              .class(buttonClasses.secondarySm)
              .children('Search'),
          ),
        model.indexing
          ? h.p.attr('data-past-sessions-indexing', '').class(settingsNote).children('The archive is still being indexed, so more sessions may match.')
          : [],
        model.hits === null
          ? model.error !== ''
            ? []
            : h.p.attr('id', 'past-sessions-empty').class(settingsNote).children('No search yet.')
          : model.hits.length === 0
            ? model.error !== ''
              ? []
              : h.p.attr('id', 'past-sessions-none').class(settingsNote).children(`No session matches “${model.query.trim()}”.`)
            : h.ul
                .attr('data-session-list', '')
                .class(styles.list)
                .children(...model.hits.map(match => hitRow(h, model, match))),
        // Linear's and Raycast's settings: the search first, then what it searches, one switch per source.
        SessionSources(h, { key: 'session-sources', props: {} }),
      ),
})

/** What the section tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const PastSessionsEvents = IslandEvents

/** Past sessions on Effect UI: its Commands read the archive and import through the page's connection. */
export const PastSessions = PastSessionsNoDeps.pipe(
  Component.provide([SearchSessions.layer, ShowSession.layer, ImportSession.layer, AskConfirm.layer.pipe(Layer.provide(PageDialog.layer))]),
)

export default { component: PastSessions, events: PastSessionsEvents } satisfies IslandModule
