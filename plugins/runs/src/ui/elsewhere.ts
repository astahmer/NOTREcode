import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { srOnly } from '@notrecode/web-plugin/design'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { type DescribedError, explainError } from '@notrecode/web-plugin/errors'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Schema, Stream } from 'effect'
import { type ElsewherePlace, ElsewhereReport, elsewherePlaces, elsewhereProbed } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The "Running elsewhere" panel (batch T, §2.1 of the team plan): what runs on the servers I reach, the machines I
 * paired, the fleet workers and the threads I hold a cached view of — the one place a person or an agent asks "what is
 * running there now" instead of `notre status` on each peer by hand.
 *
 * `runs.elsewhere` answers it, and this panel only draws: without `probe` the operation reads this installation alone
 * and touches no network, and `Check now` asks again with `{ probe: true }`, which is the one moment a peer gets dialled.
 * Nothing here runs on a timer, for the same reason the operation keeps its network half opt-in.
 *
 * An Effect UI island (`apps/web/src/web/effect-ui/island.ts`): it reads through the page's own connection and the
 * shell gives it a palette row and a panel kind from the plugin's own `ui-metadata.ts` (`contributeUi`), never a line in
 * `apps/web`.
 *
 * The operation is reached by id through `invokeById` and its own `ElsewhereReport` is decoded, then turned into rows by
 * `elsewherePlaces` — the same reading the TUI draws — so the panel keeps working on a kernel whose runs plugin predates
 * `runs.elsewhere`: what answers nothing is a notice naming the update, never a broken panel. Navigating to a thread uses the island's one upward event
 * (`IslandEvents.OpenPanel`) and the thread URL key, never `location`: the shell owns the address bar.
 */

/**
 * One place work runs, as `runs.elsewhere` answers it. `kind` names where it is (`server`, `peer`, `worker`, `thread`,
 * `team`), `state` what the answer can say about it (`running`, `idle`, `unreachable`, `unknown`), and `thread` the
 * thread a row opens — `null` on a machine nobody can open a thread on.
 */
export const ElsewhereRow = Schema.Struct({
  /** What makes the row one row: a server name, a peer id, a worker id, a thread id. */
  id: Schema.String,
  /** What a person calls it: the server's name, the machine's, the thread's title. */
  title: Schema.String,
  kind: Schema.String,
  state: Schema.String,
  thread: Schema.NullOr(Schema.String),
  /** How many runs the answer counts there, `0` when nothing runs or nothing was probed. */
  runs: Schema.Number,
  /** The one next step when the row is not reachable, or what the row leaves out. */
  hint: Schema.NullOr(Schema.String),
  /**
   * `true` when the row's state is only the cache this installation keeps: a shared or team row that no check answered.
   * A live check that refused or timed out still answered about the place, so its row shows that answer instead.
   */
  cached: Schema.Boolean,
})
export type ElsewhereRow = typeof ElsewhereRow.Type

/** The panel's reading of `runs.elsewhere`: every place it knows about, and whether the peers were actually asked. */
export const ElsewhereAnswer = Schema.Struct({
  rows: Schema.Array(ElsewhereRow),
  /** `true` once a probe ran: `false` is a local read, and the panel says so rather than reading a silence as idle. */
  probed: Schema.Boolean,
})
export type ElsewhereAnswer = typeof ElsewhereAnswer.Type

/** This panel's shareable state: its filter (`p.elsewhere.<panel>.q`). */
export const elsewhereUrl = PanelUrl.make({ plugin: 'elsewhere', fields: { q: Schema.String, state: Schema.String }, defaults: { q: '', state: '' } })

export const ElsewhereMessage = UiSchema.TaggedEnum({
  /** This panel's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: { q: Schema.String, state: Schema.String },
  Loaded: { answer: ElsewhereAnswer },
  Failed: { message: Schema.String },
  TypedQuery: { value: Schema.String },
  PickedState: { state: Schema.String },
  ClickedCheck: {},
  ClickedOpen: { thread: Schema.String },
})

/** `runs.elsewhere`: what runs on the places this installation knows, with `probe` asking each peer once. */
export class LoadElsewhere extends Command.Service<LoadElsewhere>()('runs-island/LoadElsewhere', {
  args: { probe: Schema.Boolean },
  success: ElsewhereMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ probe }: { readonly probe: boolean }) =>
        client.invokeById('runs.elsewhere', { probe }).pipe(
          Effect.flatMap(value => Schema.decodeUnknownEffect(ElsewhereReport)(value)),
          Effect.match({
            onSuccess: report => ElsewhereMessage.Loaded({ answer: answerOf(report) }),
            onFailure: error => ElsewhereMessage.Failed({ message: unmet(explainError(error)) }),
          }),
        )
    }),
  )
}

/** The source a place came from, read off the report's own id: `shared`, `team`, `run`, `server`, `worker`, … */
const sourceOf = (place: ElsewherePlace): string => place.id.slice(0, place.id.indexOf(':'))

/**
 * Whether a row's state is only this installation's cache: a shared or team row whose own place id no check answered,
 * and whose exact resource no live row named. A check that refused, timed out or stopped early still answered about
 * the place it names, so that row draws the check's answer rather than the cache's — and a team row, which no check
 * asks, stays cached until a live row names the very thread the feed listed.
 */
const fromCache = (place: ElsewherePlace, report: ElsewhereReport): boolean => {
  const source = sourceOf(place)
  if (source !== 'shared' && source !== 'team') return false
  if (report.probes?.[place.id] !== undefined) return false
  // `elsewherePlaces` folds a live row into the cached row that already names its thread, so that row was answered.
  return !(report.runs ?? []).some(row => row.owner === place.detail && row.threadId === place.thread)
}

export const answerOf = (report: ElsewhereReport): ElsewhereAnswer => ({
  rows: elsewherePlaces(report).map(place => ({
    id: place.id,
    title: place.label,
    kind: place.kind,
    state: place.state,
    thread: place.thread,
    runs: place.runs,
    hint: place.hint,
    cached: fromCache(place, report),
  })),
  probed: elsewhereProbed(report),
})

/**
 * A failure this panel can name, in the panel's words: the two ways `runs.elsewhere` is out of reach have two different
 * fixes — a refused read is an access decision, a missing operation is an outdated plugin — so they never share a
 * sentence, and anything else keeps the page's own words.
 */
export const unmet = (explained: DescribedError): string =>
  explained.tag === 'OperationDenied'
    ? 'This connection may not read `runs.elsewhere`: ask this installation’s owner for the access grant, then Check now.'
    : explained.tag === 'ResolutionError'
      ? 'This installation’s runs plugin does not answer `runs.elsewhere` yet: update it, then Check now.'
      : explained.text

const styles = {
  summary: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  searchBox: css.class({ display: 'flex', flex: '1 1 200px', minWidth: 0, maxWidth: '320px', '& > input': { maxWidth: 'none' } }),
  groups: css.class({ display: 'flex', flexDirection: 'column', gap: 2.5, minWidth: 0 }),
  groupHead: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 1,
    margin: 0,
    marginBottom: 0.75,
    fontSize: 'sm',
    fontWeight: 'medium',
    color: 'fg-muted',
  }),
  groupCount: css.class({ color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '44px',
    paddingBlock: 1,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0' }),
  title: css.class({ fontWeight: 'medium', fontSize: 'sm', overflowWrap: 'anywhere' }),
  hint: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  facts: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
}

/** Green runs, grey idles, red does not answer, hollow is unknown. */
const dots = new Map([
  ['running', statusDot.success],
  ['idle', statusDot.neutral],
  ['unreachable', statusDot.danger],
])

const dotOf = (state: string): string => dots.get(state) ?? statusDot.unknown

const ElsewhereModel = Schema.Struct({
  rows: Schema.Array(ElsewhereRow),
  /** `false`: the answer came from this installation alone, so a silent peer is not drawn as idle. */
  probed: Schema.Boolean,
  /** `false` until an answer arrived: a panel still asking knows no place yet, which is not "nothing runs". */
  answered: Schema.Boolean,
  /** The last answer came from an explicit `Check now`, so `probed: false` there means the live check was unavailable. */
  checked: Schema.Boolean,
  /** The filter this instance holds: what narrows the rows, and nothing of the other panels of this kind. */
  query: Schema.String,
  /** The state segment this instance holds: `''` for every state. */
  state: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})

type ElsewhereModel = typeof ElsewhereModel.Type

const ElsewhereDef = Html.component({ name: 'Elsewhere', model: ElsewhereModel, message: ElsewhereMessage, events: IslandEvents })

/** The groups the list draws, in this order (VS Code's Remote Explorer groups by target type); an unknown kind goes last. */
const groupOrder: ReadonlyArray<{ readonly kind: string; readonly title: string }> = [
  { kind: 'thread', title: 'Threads' },
  { kind: 'server', title: 'Servers' },
  { kind: 'peer', title: 'Peers' },
  { kind: 'machine', title: 'Machines' },
  { kind: 'worker', title: 'Workers' },
  { kind: 'team', title: 'Team' },
]

const groupsOf = (rows: ReadonlyArray<ElsewhereRow>): ReadonlyArray<{ readonly title: string; readonly rows: ReadonlyArray<ElsewhereRow> }> => {
  const known = new Set(groupOrder.map(group => group.kind))
  const others = rows.filter(row => !known.has(row.kind))
  return [...groupOrder.map(group => ({ title: group.title, rows: rows.filter(row => row.kind === group.kind) })), { title: 'Other', rows: others }].filter(
    group => group.rows.length > 0,
  )
}

/**
 * What the row says at its end: its state, then how many runs the answer counts there — and `cached` when that state is
 * the cache this installation keeps rather than a check's answer, so a cached team row is never read as live.
 */
const facts = (row: ElsewhereRow): string =>
  `${row.runs === 0 ? row.state : `${row.state} · ${TextKit.plural({ count: row.runs, one: 'run' })}`}${row.cached ? ' · cached' : ''}`

/** What the answer covered, or nothing while none arrived: a local read says so, and a check that reached no peer says that. */
const notice = (model: ElsewhereModel): string => {
  if (!model.answered || model.probed) return ''
  return model.checked
    ? 'Live check unavailable on this connection: this server answered from its own data.'
    : 'From this installation’s cache: Check now asks each server and peer.'
}

/** The rows the filters leave: the state segment, then the query on what a row is called, where it is, and its state. */
const visible = (model: ElsewhereModel): ReadonlyArray<ElsewhereRow> => {
  const query = model.query.trim().toLowerCase()
  return model.rows.filter(
    row =>
      (model.state === '' || row.state === model.state) && (query === '' || `${row.id} ${row.kind} ${row.title} ${row.state}`.toLowerCase().includes(query)),
  )
}

const states = ['running', 'idle', 'unreachable', 'unknown'] as const

/** One place: its state dot, its name and why it is unreachable, its state at the end; a row with a thread opens it. */
const rowView = ElsewhereDef.fragment((h, model: ElsewhereModel, row: ElsewhereRow) => {
  const thread = row.thread
  return h.li
    .key(row.id)
    .attr('data-elsewhere', row.id)
    .attr('data-elsewhere-state', row.state)
    .class(styles.row)
    .children(
      h.span.attr('aria-hidden', 'true').class(dotOf(row.state)),
      h.div
        .class(styles.main)
        .children(
          h.span.class(styles.title).children(row.title),
          row.hint === null ? [] : h.p.attr('data-elsewhere-hint', row.id).class(styles.hint).children(row.hint),
        ),
      h.span.class(styles.facts).children(facts(row)),
      // A machine has no thread to open: the row offers no action that goes nowhere.
      thread === null
        ? []
        : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ElsewhereMessage.ClickedOpen({ thread }) })
            .attr('data-elsewhere-open', row.id)
            .attr('aria-label', `Open the thread ${row.title}`)
            .class(buttonClasses.secondarySm)
            .children('Open'),
    )
})

export const ElsewhereNoDeps = ElsewhereDef.make({
  // One local read at mount, no network: the probe is the only thing that dials a peer, and only a person asks for it.
  init: $ =>
    $.set({ rows: [], probed: false, answered: false, checked: false, query: '', state: '', error: '', busy: true }).run(
      LoadElsewhere.make({ probe: false }),
      elsewhereUrl.load(values => ElsewhereMessage.ReadUrl(values)),
    ),
  update: {
    Loaded: ($, { answer }) => $.evolve({ rows: answer.rows, probed: answer.probed, answered: true, busy: false, error: '' }),
    // A refresh that fails keeps the last good read: the rows a person already sees are still the last thing known.
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ReadUrl: ($, { q, state }) => $.evolve({ query: q, state }),
    TypedQuery: ($, { value }) => $.evolve({ query: value }).run(elsewhereUrl.save({ q: value })),
    PickedState: ($, { state }) => $.evolve({ state }).run(elsewhereUrl.save({ state })),
    ClickedCheck: $ => $.evolve({ busy: true, error: '', checked: true }).run(LoadElsewhere.make({ probe: true })),
    // One upward event, never a navigation: the shell owns the address bar and the panel that opens.
    ClickedOpen: ($, { thread }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: thread } })),
  },
  subscriptions: () => [Subscription.make('elsewhereUrl', elsewhereUrl.changes.pipe(Stream.map(values => ElsewhereMessage.ReadUrl(values))))],
  view: (h, model) => {
    const rows = visible(model)
    const filtered = model.query.trim() !== '' || model.state !== ''
    const noticeLine = notice(model)
    const check = Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ElsewhereMessage.ClickedCheck() })
      .attr('data-elsewhere-probe', '')
      .class(buttonClasses.secondarySm)
      .children(model.busy && model.checked ? 'Checking…' : 'Check now')
    return h.section
      .attr('id', 'elsewhere-panel')
      .attr('data-elsewhere-panel', '')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Running elsewhere',
          count: model.answered && model.error === '' ? model.rows.length : undefined,
          actions: [check],
        }),
        model.error === ''
          ? h.p.attr('id', 'elsewhere-error').attr('data-elsewhere-error', '')
          : h.div
              .attr('id', 'elsewhere-error')
              .attr('data-elsewhere-error', '')
              .children(PanelParts.error(h, { message: model.error })),
        noticeLine === ''
          ? []
          : h.p.attr('id', 'elsewhere-notice').attr('data-elsewhere-notice', '').attr('role', 'status').class(panelClasses.notice).children(noticeLine),
        model.rows.length === 0
          ? []
          : h.div.class(styles.summary).children(
              h.label.class(styles.searchBox).children(
                h.span.class(srOnly).children('Filter places'),
                h.input
                  .class(panelClasses.search)
                  .attr('id', 'elsewhere-filter')
                  .attr('data-elsewhere-filter', '')
                  .attr('type', 'search')
                  .attr('aria-label', 'Filter places')
                  .attr('placeholder', 'Filter by name')
                  .value(model.query)
                  .on('input', ({ value }) => ElsewhereMessage.TypedQuery({ value })),
              ),
              // One state for every place says nothing a segment could narrow: it draws from two states on.
              new Set(model.rows.map(row => row.state)).size < 2
                ? []
                : PanelParts.segmented(h, {
                    label: 'State',
                    value: model.state,
                    marker: 'data-elsewhere-state-filter',
                    options: [
                      { value: '', label: `All ${String(model.rows.length)}` },
                      ...states.flatMap(state => {
                        const count = model.rows.filter(row => row.state === state).length
                        return count === 0 ? [] : [{ value: state, label: `${state[0]?.toUpperCase() ?? ''}${state.slice(1)} ${String(count)}` }]
                      }),
                    ],
                    onPick: state => ElsewhereMessage.PickedState({ state }),
                  }),
            ),
        rows.length === 0
          ? model.error !== '' || !model.answered
            ? // A read that has not answered draws no claim at all: the panel is still asking, so nothing is known yet.
              []
            : filtered
              ? // An empty answer and an empty filter read differently: the recovery is clearing the filter.
                h.div.attr('data-elsewhere-empty', '').children(
                  PanelParts.empty(h, {
                    icon: panelIcons.search,
                    title: 'No place matches the filters',
                    action: { label: 'Clear filters', onPress: ElsewhereMessage.PickedState({ state: '' }) },
                  }),
                )
              : h.div.attr('data-elsewhere-empty', '').children(
                  model.probed
                    ? PanelParts.empty(h, {
                        icon: panelIcons.box,
                        title: 'No active work reported by the places checked',
                        text: 'Pair a server with notre servers add, then check again.',
                      })
                    : PanelParts.empty(h, {
                        icon: panelIcons.box,
                        title: 'Nothing known here yet',
                        text: 'Check now asks each paired server and peer what it runs.',
                        action: { label: 'Check now', onPress: ElsewhereMessage.ClickedCheck() },
                      }),
                )
          : h.div
              .attr('id', 'elsewhere-list')
              .attr('data-elsewhere-list', '')
              .class(styles.groups)
              .children(
                ...groupsOf(rows).map(group =>
                  h.section
                    .key(group.title)
                    .attr('data-elsewhere-group', group.title)
                    .children(
                      h.h2.class(styles.groupHead).children(group.title, h.span.class(styles.groupCount).children(String(group.rows.length))),
                      h.ul.class(panelClasses.list).children(...group.rows.map(row => rowView(h, model, row))),
                    ),
                ),
              ),
      )
  },
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const ElsewhereEvents = IslandEvents

/** Running elsewhere on Effect UI: its one read runs through the page's connection, and a row opens a thread. */
export const Elsewhere = ElsewhereNoDeps.pipe(Component.provide([LoadElsewhere.layer]))

export default { component: Elsewhere, events: ElsewhereEvents } satisfies IslandModule
