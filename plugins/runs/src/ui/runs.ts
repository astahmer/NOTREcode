import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, srOnly } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { explainError } from '@notrecode/web-plugin/errors'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { readThreadTitles, ThreadTitle, titleOfThread } from '@notrecode/web-plugin/thread-titles'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { RunSummary, RunWaits, runsList } from '../contracts.ts'
import { runMarkOf, runShortId, runStateMarks } from './run-states.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The Runs panel (`plans/work/plugin-ui.md` §4, chunk G), rebuilt after GitHub Actions' run list, Inngest's filter bar
 * and Temporal's state words (plugins/runs/README.md): one row per run, named by the thread it drives
 * (its title from `threads.list`, an optional peer) or by its kind, a state mark, the first line of a failure under the
 * name in red, the duration and age at the end, the short id muted; running runs first, a running run nothing moved for
 * ten minutes flagged as maybe stuck; All / Running / Failed as the state filter; the row opens its turn and the activity icon opens its trace.
 *
 * An Effect UI island (`effect-ui/island.ts`): it reads through the page's connection and the shell gives it a palette
 * row and a panel kind from the plugin's own `ui-metadata.ts` (`contributeUi`), never a line in `apps/web`.
 *
 * The trace is looked up through `invokeById` and decoded with the two fields this view needs, so the tracing plugin stays
 * an optional peer: without it `traces.list` is unexposed and the panel says tracing is off instead of failing. The run's
 * own spans come first (the `run.id` a mutation carries), then the newest trace of the run's thread inside its lifetime,
 * which is how the Traces panel finds the spans of a run whose engine ran elsewhere: a real installation stores a turn's
 * spans under its thread, and `run.id` only on the `runs.drive` call one process drove. The panel navigates with the
 * island's one upward event (`IslandEvents.OpenPanel`) and the trace URL key (`trace`, `apps/web/src/web/url-state.ts`),
 * never through `location`: the shell owns the address bar.
 *
 * One read keeps its reason and adds one step (golden rule 4): a list the kernel could not resolve or refused says the
 * runs plugin is off and prints the command that turns it back on, any other failure points at Refresh, and a trace
 * that failed to open names its run so `notre runs show <id>` reads it without the row.
 *
 * Live narrows the read to the runs nothing has finished yet (`running`, `parked`): what other agents are doing right
 * now. Like Linear's view filter chips, it is one instance's own state, so a Live panel beside an All one stays apart.
 * The filter and the Live choice are this panel's URL state (`p.runs.<panel>.q`, `.show`): a link, a reload and Back
 * land on the same list.
 */

/** The run's stored traces, newest first, in the fields a lookup reads: the id the traces view opens and when it began. */
const RunTraces = Schema.Struct({ traces: Schema.Array(Schema.Struct({ traceId: Schema.String, startedAt: Schema.Number })) })

/** How many traces of a run's thread one lookup reads: the window the Traces panel itself lists. */
const traceWindow = 200

/** How many runs one read asks for: the newest that fit a panel without scrolling for minutes. */
const runLimit = 50

/** The states a run is live in: `parked` is `waitingApproval` or `paused`, the two nothing drives on its own. */
const liveStates = ['running', 'parked'] as const

const shows = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Running' },
  { value: 'failed', label: 'Failed' },
]

const Show = Schema.Literals(['all', 'live', 'failed'])
type Show = typeof Show.Type

/** How long a running run may go without an update before its row says it may be stuck. */
const stuckAfter = 10 * 60_000

/** This panel's shareable state: the filter and the All or Live choice. */
export const runsUrl = PanelUrl.make({ plugin: 'runs', fields: { q: Schema.String, show: Show }, defaults: { q: '', show: 'all' } })

/** The server answers an operation no loaded plugin serves like an unexposed one, so the tracing plugin is simply off. */
const tracingOff = ({ tag, message }: { tag: string; message: string }) =>
  tag === 'ResolutionError' || (tag === 'OperationDenied' && message.includes('traces.list'))

/** The one command that loads the runs plugin again: its own read is what the list failed to reach. */
const runsOff = 'the runs plugin is off: enable it with `notre plugins enable runs`'

/**
 * What a failed list offers next: the turn-on command when the kernel could not resolve or refused `runs.list`, the
 * panel's own Refresh button for a read that merely failed. Never the reason alone (golden rule 4).
 */
const listStep = ({ tag, message }: { tag: string; message: string }): string =>
  tag === 'ResolutionError' || (tag === 'OperationDenied' && message.includes('runs.list')) ? runsOff : 'Refresh to retry'

/** A trace that failed to open still names its run, so the run is read on the CLI without the panel's row in hand. */
const traceStep = (runId: string): string => `read the run with \`notre runs show ${runId === '' ? '<id>' : runId}\``

export const RunsMessage = UiSchema.TaggedEnum({
  /** The runs, the titles of the threads they drive (empty when the threads plugin is off), and when the read answered. */
  /** `focus`: the run the panel was opened on (its `runId` param), which the filter starts on. */
  Loaded: { rows: Schema.Array(RunSummary), titles: Schema.Array(ThreadTitle), now: Schema.Int, focus: Schema.optionalKey(Schema.String) },
  Failed: { message: Schema.String, tag: Schema.String },
  TypedQuery: { value: Schema.String },
  ClickedOpen: { runId: Schema.String, trace: Schema.Boolean },
  /** The run has a stored trace: the shell opens it in Settings › Traces. */
  OpenedTrace: { traceId: Schema.String },
  /** Tracing is on and the store holds no span of this run: pruned by retention, recorded by another process, or tracing was off then. */
  TraceMissing: { runId: Schema.String },
  TraceFailed: { message: Schema.String, tag: Schema.String },
  Refreshed: {},
  PickedShow: { show: Show },
  /** This panel's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: { q: Schema.String, show: Show },
})

/** What one state filter asks `runs.list` for. */
const statesOf = (show: Show) => (show === 'live' ? { states: [...liveStates] } : show === 'failed' ? { states: ['failed' as const] } : {})

/**
 * `runs.list`: every run this installation holds, most recently updated first, narrowed by the state filter; with the
 * titles of the threads those rows drive, read by id through `threads.get` so the threads plugin stays an optional peer.
 */
export class LoadRuns extends Command.Service<LoadRuns>()('runs-island/LoadRuns', {
  args: { show: Show },
  success: RunsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const focus = Option.match(yield* Effect.serviceOption(IslandParams), { onNone: () => '', onSome: params => params['runId'] ?? '' })

      // One `threads.get` per drawn thread, shared through the page's client with every panel that draws it; the threads
      // plugin stays an optional peer, so a title it cannot give leaves that row named by its kind.
      const titlesOf = (threads: ReadonlyArray<string | null>) => readThreadTitles(client, threads)
      return ({ show }: { readonly show: Show }) =>
        client.invoke(runsList, { limit: runLimit, ...statesOf(show) }).pipe(
          Effect.flatMap(rows => Effect.map(titlesOf(rows.map(row => row.threadId)), titles => ({ rows, titles }))),
          Effect.flatMap(read =>
            Effect.map(Clock.currentTimeMillis, now =>
              RunsMessage.Loaded(focus === '' ? { rows: read.rows, titles: [...read.titles], now } : { rows: read.rows, titles: [...read.titles], now, focus }),
            ),
          ),
          Effect.catch(error => {
            const explained = explainError(error)
            return Effect.succeed(RunsMessage.Failed({ message: explained.text, tag: explained.tag }))
          }),
        )
    }),
  )
}

/**
 * The trace a run recorded: the newest trace its own spans name it in, else the newest trace of its thread inside the run's
 * lifetime — which is how the Traces panel finds a run whose spans carry the thread but not the id (a turn driven by
 * another process, or on a pin from before tracing was on). A store that answers never means "tracing was off": the panel's
 * own reads are traced too, so it is never empty for long. Only a server that serves no `traces.list` says that.
 */
export class LoadRunTrace extends Command.Service<LoadRunTrace>()('runs-island/LoadRunTrace', {
  args: {
    runId: Schema.String,
    /** The thread the run drives: the span attribute a run's work carries when its own id is not on any span. */
    threadId: Schema.NullOr(Schema.String),
    /** The run's `createdAt`: no trace of its thread began before it. */
    since: Schema.Number,
    /** The run's `updatedAt`: a trace that began after the run settled belongs to a later run of the thread. */
    until: Schema.Number,
  },
  success: RunsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const tracesOf = (query: Schema.Json) =>
        client.invokeById('traces.list', query).pipe(
          Effect.flatMap(value => Schema.decodeUnknownEffect(RunTraces)(value)),
          Effect.map(found => found.traces),
        )
      const traceOf = (input: { readonly runId: string; readonly threadId: string | null; readonly since: number; readonly until: number }) =>
        Effect.gen(function* () {
          // The run's own spans: the `run.id` its engine's mutations carry, so the exact trace when it is there.
          const [tagged] = yield* tracesOf({ runId: input.runId, limit: 1 })
          if (tagged !== undefined) return RunsMessage.OpenedTrace({ traceId: tagged.traceId })
          const ofThread = input.threadId === null ? [] : yield* tracesOf({ thread: input.threadId, since: input.since, limit: traceWindow })
          const [own] = ofThread.filter(trace => trace.startedAt <= input.until)
          if (own !== undefined) return RunsMessage.OpenedTrace({ traceId: own.traceId })

          return RunsMessage.TraceMissing({ runId: input.runId })
        })
      return (input: { readonly runId: string; readonly threadId: string | null; readonly since: number; readonly until: number }) =>
        traceOf(input).pipe(
          Effect.catch(error => {
            const explained = explainError(error)
            return Effect.succeed(RunsMessage.TraceFailed({ message: explained.text, tag: explained.tag }))
          }),
        )
    }),
  )
}

const styles = {
  item: css.class({ display: 'flex', alignItems: 'center', '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } }),

  open: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1.25,
    flex: 1,
    minWidth: 0,
    minHeight: '52px',
    paddingBlock: 1.25,
    paddingInline: 2,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    _disabled: { cursor: 'progress' },
    phone: { paddingInline: 1.5, flexWrap: 'wrap' },
  }),
  glyph: css.class({ flex: 'none', width: '16px', textAlign: 'center', fontSize: 'sm', lineHeight: 'tight' }),
  // On a phone the duration and age wrap under the name instead of squeezing it.
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0', phone: { flexBasis: 'calc(100% - 32px)' } }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  meta: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, color: 'fg-muted', fontSize: 'sm' }),
  reason: css.class({ margin: 0, fontSize: 'sm', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  aside: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: 0.25,
    flex: 'none',
    color: 'fg-subtle',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    phone: { flexDirection: 'row', gap: 1, marginLeft: 3 },
  }),
}

const RunsModel = Schema.Struct({
  rows: Schema.Array(RunSummary),
  /** The filter the field holds: what narrows the list, kept in this instance alone. */
  query: Schema.String,
  /** The state filter, read again from the server: every run, the live ones or the failed ones; this instance's own. */
  show: Show,
  /** The titles of the threads the rows drive, by id. */
  titles: Schema.Array(ThreadTitle),
  /** When the last read answered: the clock ages and “stuck” are measured from. */
  now: Schema.Int,
  notice: Schema.String,
  /** The failure exactly as the operation described it, and the one step that follows it. */
  error: Schema.String,
  step: Schema.String,
  /** The run whose trace is being opened: a trace that fails still names it. */
  opening: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
  /** The run this panel was opened on: the filter while the address bar names none. */
  focus: Schema.String,
})

type RunsModel = typeof RunsModel.Type
type RunRow = typeof RunSummary.Type

const RunsDef = Html.component({ name: 'Runs', model: RunsModel, message: RunsMessage, events: IslandEvents })

/** `2026-11-29 14:02` in UTC: when the run last moved, the same in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** The run's name: the title of the thread it drives, else its kind; never its raw id. */
const titleOf = (model: RunsModel, row: RunRow): string => {
  const title = titleOfThread(model.titles, row.threadId)
  return title === '' ? row.kind : title
}

const isAtWork = (row: RunRow) => row.state === 'running' && row.held === undefined

/** Running runs first (what a person looks for), then the list's own order: most recently updated first. */
const ordered = (rows: ReadonlyArray<RunRow>): ReadonlyArray<RunRow> => rows.toSorted((a, b) => Number(isAtWork(b)) - Number(isAtWork(a)))

const isStuck = (model: RunsModel, row: RunRow) => isAtWork(row) && model.now - row.updatedAt > stuckAfter

/** What a waiting or parked run waits for: the decision or the timer the row would otherwise hide. */
const waitingFor = (row: RunRow, now: number): string | undefined => {
  if (row.pendingApproval !== null) return `Asks: ${row.pendingApproval.reason}`
  if (row.held !== undefined) return row.held.why
  if (row.pendingWait === null) return undefined
  if (row.pendingWait.reason !== undefined) return RunWaits.line({ reason: row.pendingWait.reason, until: row.pendingWait.until, now })
  const until = row.pendingWait.until === null ? '' : ` until ${moment(row.pendingWait.until)}`
  return row.pendingWait.kind === 'child' ? `Waiting for child run ${row.pendingWait.event ?? ''}` : `Waiting for ${row.pendingWait.kind}${until}`
}

/** The rows the filter leaves: a run matches on its name, id, kind, state (its word or its id) or thread, so a pasted id finds its run. */
const visible = (model: RunsModel): ReadonlyArray<RunRow> => {
  const query = model.query.trim().toLowerCase()
  const rows = ordered(model.rows)
  if (query === '') return rows
  return rows.filter(row =>
    `${titleOf(model, row)} ${row.runId} ${row.kind} ${row.state} ${runStateMarks[row.state].word} ${row.threadId ?? ''}`.toLowerCase().includes(query),
  )
}

/** One run: the turn and its trace — state mark, name, kind and short id, the failure's first line, time. */
const rowView = RunsDef.fragment((h, model: RunsModel, row: RunRow) => {
  const mark = runMarkOf(row)
  const reason = row.reason?.split('\n')[0]?.trim() ?? ''
  const waiting = waitingFor(row, model.now)
  return h.li
    .key(row.runId)
    .attr('data-run', row.runId)
    .class(styles.item)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-run-open', row.runId)
        .attr('aria-label', `${titleOf(model, row)}, ${mark.word}: open its ${row.threadId === null ? 'trace' : 'thread'}`)
        .class(styles.open)
        .disabled(model.busy)
        .on('click', () => RunsMessage.ClickedOpen({ runId: row.runId, trace: false }))
        .children(
          h.span.attr('aria-hidden', 'true').attr('data-run-state', row.state).class(classes(styles.glyph, mark.tone)).children(mark.glyph),
          h.span.class(styles.main).children(
            h.span.attr('data-run-title', row.runId).class(styles.title).children(titleOf(model, row)),
            h.span.class(styles.meta).children(
              h.span.children(mark.word),
              h.span.attr('aria-hidden', 'true').children('·'),
              h.span.children(row.kind),
              h.span.class(panelClasses.mono).attr('data-tip', row.runId).children(runShortId(row.runId)),
              isStuck(model, row)
                ? h.span
                    .attr('data-run-stuck', row.runId)
                    .class(panelClasses.chipWarning)
                    .children(`No update for ${TextKit.age({ now: model.now, at: row.updatedAt, style: 'row' })}`)
                : [],
            ),
            reason === ''
              ? []
              : h.span
                  .attr('data-run-reason', row.runId)
                  .class(classes(styles.reason, mark.reasonTone))
                  .attr('data-tip', row.reason ?? '')
                  .children(reason),
            waiting === undefined ? [] : h.span.class(panelClasses.note).children(waiting),
          ),
          h.span
            .class(styles.aside)
            .children(
              row.state === 'running' ? [] : h.span.attr('data-run-duration', row.runId).children(TextKit.duration({ millis: row.updatedAt - row.createdAt })),
              h.span.attr('data-tip', TextKit.timestamp({ at: row.updatedAt })).children(TextKit.age({ now: model.now, at: row.updatedAt, style: 'detail' })),
            ),
        ),
      row.threadId === null
        ? []
        : h.button
            .attr('type', 'button')
            .attr('data-run-trace', row.runId)
            .attr('aria-label', `Open trace for ${titleOf(model, row)}`)
            .attr('data-tip', 'Open trace')
            .class(buttonClasses.icon)
            .disabled(model.busy)
            .on('click', () => RunsMessage.ClickedOpen({ runId: row.runId, trace: true }))
            .children(h.span.attr('aria-hidden', 'true').class(iconMasks.activity)),
    )
})

export const RunsNoDeps = RunsDef.make({
  init: $ =>
    $.set({ received: false, rows: [], query: '', show: 'all', titles: [], now: 0, notice: '', error: '', step: '', opening: '', busy: false, focus: '' }).run(
      runsUrl.load(values => RunsMessage.ReadUrl(values)),
      LoadRuns.make({ show: 'all' }),
    ),
  update: {
    Loaded: ($, { rows, titles, now, focus }) => {
      const loaded = $.evolve({ received: true, rows, titles, now, busy: false, error: '', step: '' })
      return focus === undefined || focus === '' ? loaded : loaded.evolve({ focus, query: $.model.query === '' ? focus : $.model.query })
    },
    Failed: ($, { message, tag }) => {
      const step = listStep({ message, tag })
      return $.evolve({ busy: false, error: step === runsOff ? (message.split(' — ')[0] ?? message) : message, step })
    },
    TypedQuery: ($, { value }) => $.evolve({ query: value }).run(runsUrl.save({ q: value })),
    ReadUrl: ($, { q, show }) => {
      const next = $.evolve({ query: q === '' ? $.model.focus : q, show })
      return show === $.model.show ? next : next.evolve({ busy: true, error: '', step: '' }).run(LoadRuns.make({ show }))
    },
    ClickedOpen: ($, { runId, trace }) => {
      // The row carries what the lookup needs beyond the id: the thread its spans are scoped to and the run's lifetime.
      const row = $.model.rows.find(candidate => candidate.runId === runId)
      if (row === undefined) return $
      if (!trace && row.threadId !== null)
        return $.emit(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: row.threadId } }),
          IslandEvents.RunCommand({ command: 'timeline.turn.reveal', input: { runId } }),
        )
      return $.evolve({ busy: true, notice: '', error: '', step: '', opening: runId }).run(
        LoadRunTrace.make({ runId, threadId: row.threadId, since: row.createdAt, until: row.updatedAt }),
      )
    },
    OpenedTrace: ($, { traceId }) => $.evolve({ busy: false, notice: '' }).emit(IslandEvents.OpenPanel({ kind: 'traces', params: { trace: traceId } })),
    // The store answered, so tracing is on; this run's spans are not in it. Never the turn-it-on line, which would be a lie.
    TraceMissing: ($, { runId }) =>
      $.evolve({
        busy: false,
        notice: `The store kept no span of this run, and tracing is on: Settings › Traces lists the newest spans, and \`notre runs timeline ${runId}\` reads what the run journaled. (Run ${runId}.)`,
      }),
    TraceFailed: ($, { message, tag }) =>
      tracingOff({ message, tag })
        ? $.evolve({
            busy: false,
            notice: `Tracing was off while this run ran: Settings › Traces enables it, and runs after that keep their span. (Run ${$.model.opening}.)`,
          })
        : $.evolve({ busy: false, error: message, step: traceStep($.model.opening) }),
    Refreshed: $ => $.evolve({ busy: true, error: '', step: '' }).run(LoadRuns.make({ show: $.model.show })),
    PickedShow: ($, { show }) => $.evolve({ show, busy: true, error: '', step: '' }).run(runsUrl.save({ show }, 'push'), LoadRuns.make({ show })),
  },
  subscriptions: () => [Subscription.make('runsUrl', runsUrl.changes.pipe(Stream.map(values => RunsMessage.ReadUrl(values))))],
  view: (h, model) => {
    const rows = visible(model)
    const filtered = model.query.trim() !== ''
    return (
      h.section
        .attr('id', 'runs-panel')
        .attr('data-panel-page', '')
        .attr('aria-busy', String(model.busy))
        // The filter field is a bare `<input>` a browser draws 32 px tall: the phone rule lifts it to the 44 px target.
        .class(classes(panelClasses.page, phoneTargets))
        .children(
          PanelParts.header(h, {
            title: 'Runs',
            count: model.error === '' ? model.rows.length : undefined,
            actions: [
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: RunsMessage.Refreshed() })
                .attr('data-runs-refresh', '')
                .class(buttonClasses.secondarySm)
                .children('Refresh'),
            ],
          }),
          model.error === ''
            ? h.p.attr('id', 'runs-error').attr('data-runs-error', '')
            : h.div
                .attr('id', 'runs-error')
                .attr('data-runs-error', '')
                .children(PanelParts.error(h, { message: model.step === '' ? model.error : `${model.error} — ${model.step}` })),
          model.notice === ''
            ? []
            : h.p.attr('id', 'runs-notice').attr('data-runs-notice', '').attr('role', 'status').class(panelClasses.notice).children(model.notice),
          h.label.class(panelClasses.toolbar).children(
            h.span.class(srOnly).children('Filter runs'),
            h.input
              .class(panelClasses.search)
              .attr('id', 'runs-filter')
              .attr('data-runs-filter', '')
              .attr('type', 'search')
              .attr('aria-label', 'Filter runs')
              .attr('placeholder', 'Filter by thread, kind, state or id')
              .value(model.query)
              .on('input', ({ value }) => RunsMessage.TypedQuery({ value })),
          ),
          h.div.class(panelClasses.toolbar).children(
            PanelParts.segmented(h, {
              label: 'Show',
              value: model.show,
              options: shows,
              onPick: value => RunsMessage.PickedShow({ show: value === 'live' ? 'live' : value === 'failed' ? 'failed' : 'all' }),
              marker: 'data-runs-show',
            }),
          ),
          filtered ? h.p.class(panelClasses.note).children(`${rows.length} of ${model.rows.length} runs match “${model.query.trim()}”.`) : [],
          !model.received
            ? model.error === ''
              ? PanelParts.loading(h, { label: 'Reading runs', marker: 'data-runs-loading' })
              : []
            : rows.length === 0
              ? model.error === ''
                ? // An empty list and an empty filter read differently: the recovery is clearing it, not starting a run.
                  filtered
                  ? h.div.attr('data-runs-empty', '').children(
                      PanelParts.empty(h, {
                        icon: panelIcons.search,
                        title: `No run matches “${model.query.trim()}”`,
                        text: 'Clear the filter to see them all.',
                      }),
                    )
                  : model.show !== 'all'
                    ? h.div.attr('data-runs-empty', '').children(
                        PanelParts.empty(h, {
                          icon: model.show === 'failed' ? panelIcons.check : panelIcons.bolt,
                          title: model.show === 'failed' ? 'No run failed' : 'Nothing is running',
                          action: { label: 'Show all runs', onPress: RunsMessage.PickedShow({ show: 'all' }) },
                        }),
                      )
                    : h.div.attr('data-runs-empty', '').children(
                        PanelParts.empty(h, {
                          icon: panelIcons.bolt,
                          title: 'No run recorded yet',
                          text: 'A turn in a thread, or any durable job, starts one, and it appears here.',
                        }),
                      )
                : []
              : h.ul
                  .attr('id', 'runs-list')
                  .attr('data-runs-list', '')
                  .class(panelClasses.list)
                  .children(...rows.map(row => rowView(h, model, row))),
        )
    )
  },
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const RunsEvents = IslandEvents

/** Runs on Effect UI: its two reads and its navigation all run through the page's connection. */
export const Runs = RunsNoDeps.pipe(Component.provide([LoadRuns.layer, LoadRunTrace.layer], { local: true }))

export default { component: Runs, events: RunsEvents } satisfies IslandModule
