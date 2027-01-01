import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { meterBar } from '@notrecode/web-plugin/meter-bar'
import { SelectField } from '@notrecode/web-plugin/select-field'
import type { UsageEntry } from '@notrecode/runtime-contracts/usage'
import type { UsageDashboard } from '../usage-contracts.ts'
import { quotaColumns, quotaRows, requestsColumns, skillsColumns, toolsColumns } from './usage-columns.ts'
import { UsageFormat } from './usage-format.ts'
import { type OperationRow, type QuotaAccount, type SkillRow, UsageMessage, type UsageModel, type UsageMsg, UsageUrl } from './usage-model.ts'
import { UsageParts } from './usage-parts.ts'
import { type SortColumn, type TableSort, UsageSort } from './usage-sort.ts'

/** The filter bar every tab shares, and the Requests, Tools and Quota tabs. */

const styles = {
  bar: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  dates: css.class({ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, minWidth: 0, color: 'fg-subtle', fontSize: 'sm' }),
  amount: css.class({ width: '9ch' }),
  date: css.class({
    boxSizing: 'border-box',
    height: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    phone: { height: 'tap' },
  }),
  search: css.class({
    boxSizing: 'border-box',
    flex: '1 1 220px',
    minWidth: 0,
    maxWidth: '360px',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    phone: { height: 'tap', maxWidth: 'none', fontSize: 'base' },
  }),
  scroll: css.class({ overflowX: 'auto', minWidth: 0 }),
  table: css.class({ width: '100%', borderCollapse: 'collapse', fontSize: 'sm' }),
  th: css.class({
    paddingBlock: 0.75,
    paddingInline: 0.75,
    textAlign: 'left',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  thNumber: css.class({ textAlign: 'right' }),
  /** A header's button: the column's words and its arrow, quiet until hovered, ringed when the keyboard reaches it. */
  sort: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    minHeight: '24px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: 'tap' },
  }),
  /** The column the table is sorted by reads as the table's own ink, not as a quiet label. */
  sorted: css.class({ color: 'fg' }),
  td: css.class({
    paddingBlock: 0.75,
    paddingInline: 0.75,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    verticalAlign: 'top',
  }),
  sub: css.class({ display: 'block', color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  cellText: css.class({ maxWidth: '20ch', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  callerCell: css.class({ whiteSpace: 'nowrap', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  caller: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 0.5 }),
  callerIcon: css.class({ flex: 'none' }),
  callerLegend: css.class({ display: 'flex', flexWrap: 'wrap', gap: 3, marginTop: 1.5, color: 'fg-muted', fontSize: 'sm' }),
  status: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, whiteSpace: 'nowrap' }),
  dot: css.class({ width: '8px', height: '8px', borderRadius: 'full', flex: 'none', backgroundColor: 'currentColor' }),
  ok: css.class({ color: 'success-ink' }),
  failed: css.class({ color: 'danger-ink' }),
  aborted: css.class({ color: 'warning-ink' }),
  more: css.class({ alignSelf: 'center' }),
  tiles: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 2 }),
  tile: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  tileLabel: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  tileValue: css.class({
    fontSize: 'xl',
    fontWeight: 'semibold',
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  meterTrack: css.class({ display: 'block', height: '6px', minWidth: '48px', borderRadius: 'sm', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  meterFill: css.class({ display: 'block', height: '100%', borderRadius: 'sm', backgroundColor: 'accent' }),
  accounts: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 300px), 1fr))', gap: 2 }),
  /** The Quota tab: its order control above the cards, which are what the list draws instead of rows. */
  quota: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  account: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  accountHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  accountName: css.class({
    margin: 0,
    fontSize: 'md',
    fontWeight: 'semibold',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  windows: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  window: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', rowGap: 0.5, columnGap: 1, fontSize: 'sm' }),
  windowMeter: css.class({ gridColumn: '1 / -1' }),
  spent: css.class({ margin: 0, paddingTop: 1, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', fontSize: 'sm', color: 'fg-muted' }),
}

const quotaViewOptions = [
  { value: 'accounts', label: 'Accounts' },
  { value: 'forecast', label: 'Forecast' },
] as const

/** Quota's forecast looks ahead and shows every account: the filters on recorded calls do not touch it. */
const forecasting = (model: UsageModel) => model.tab === 'quota' && model.filters.quotaView !== 'accounts'

const rangeOptions = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: '7 d' },
  { value: '30d', label: '30 d' },
  { value: '90d', label: '90 d' },
  { value: '1y', label: '1 y' },
  { value: 'custom', label: 'Custom' },
] as const

const customKindOptions = [
  { value: 'last', label: 'Last' },
  { value: 'dates', label: 'Dates' },
] as const

const unitOptions = [
  { value: 'm', label: 'Minutes' },
  { value: 'h', label: 'Hours' },
  { value: 'd', label: 'Days' },
  { value: 'w', label: 'Weeks' },
  { value: 'mo', label: 'Months' },
  { value: 'y', label: 'Years' },
] as const

/** The select needs a value for "not chosen": `auto` and `all` stand for the empty filter. */
const grainOptions = [
  { value: 'auto', label: 'Auto grain' },
  { value: 'hour', label: 'Hourly' },
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
  { value: 'month', label: 'Monthly' },
] as const

const purposeOptions = [
  { value: 'all', label: 'All purposes' },
  { value: 'agent', label: 'Agent' },
  { value: 'compaction', label: 'Compaction' },
  { value: 'summary', label: 'Turn summary' },
  { value: 'cache-warm', label: 'Cache keep-warm' },
  { value: 'other', label: 'Other side calls' },
] as const

/** The account filter's "every account" choice: no account id is empty, so it never names one. */
const allAccounts = ''

/** Every account `accounts.list` names, and the one a link chose even when the list does not name it. */
const accountOptions = (model: UsageModel) => {
  const named = model.accountNames.map(account => ({ value: account.id, label: account.name }))
  const chosen = model.filters.account
  const listed = chosen === '' || named.some(option => option.value === chosen) ? named : [...named, { value: chosen, label: chosen }]
  return [{ value: allAccounts, label: 'All accounts' }, ...listed]
}

const pick = <V extends string>(options: ReadonlyArray<{ readonly value: V }>, value: string, fallback: V): V =>
  options.find(option => option.value === value)?.value ?? fallback

/** Custom's window: a span back from now (an amount and a unit), or two days. */
const customRange = (h: Html.H<UsageMsg>, model: UsageModel) => {
  const span = UsageUrl.spanOf(model.filters.last)
  return h.span.class(styles.dates).children(
    UsageParts.segmented(h, {
      label: 'Custom range',
      value: span === undefined ? 'dates' : 'last',
      options: customKindOptions,
      marker: 'data-usage-custom',
      onPick: kind => UsageMessage.ChoseCustomKind({ kind }),
    }),
    span === undefined
      ? [
          h.input
            .key('from')
            .attr('id', UsageUrl.scopedId(model.scope, 'usage-from'))
            .attr('type', 'date')
            .attr('aria-label', 'First day')
            .class(styles.date)
            .value(model.filters.from)
            .on('input', ({ value }) => UsageMessage.ChoseDay({ edge: 'from', value })),
          '–',
          h.input
            .key('to')
            .attr('id', UsageUrl.scopedId(model.scope, 'usage-to'))
            .attr('type', 'date')
            .attr('aria-label', 'Last day')
            .class(styles.date)
            .value(model.filters.to)
            .on('input', ({ value }) => UsageMessage.ChoseDay({ edge: 'to', value })),
        ]
      : [
          h.input
            .key('amount')
            .attr('id', UsageUrl.scopedId(model.scope, 'usage-span-amount'))
            .attr('type', 'number')
            .attr('inputmode', 'numeric')
            .attr('min', '1')
            .attr('max', '9999')
            .attr('step', '1')
            .attr('aria-label', 'How many')
            .class(styles.date, styles.amount)
            .value(model.spanAmount ?? String(span.amount))
            .on('input', ({ value }) => UsageMessage.TypedSpanAmount({ text: value }))
            .on('change', ({ value }) => UsageMessage.ChoseSpan({ amount: Number(value), unit: span.unit })),
          SelectField(h, {
            key: 'span-unit',
            props: { id: UsageUrl.scopedId(model.scope, 'usage-span-unit'), label: 'Unit', value: span.unit, options: unitOptions },
            onEmit: ({ value }) => UsageMessage.ChoseSpan({ amount: span.amount, unit: pick(unitOptions, value, span.unit) }),
          }),
        ],
  )
}

/** The range, Custom's span or two days, then Grain and Group (Overview only) and Purpose: dshfiles' one-row filter bar. */
const filterBar = (h: Html.H<UsageMsg>, model: UsageModel) =>
  h.div
    .attr('id', 'usage-filters')
    .attr('role', 'toolbar')
    .attr('aria-label', 'Usage filters')
    .class(styles.bar)
    .children(
      model.tab === 'quota' &&
        UsageParts.segmented(h, {
          label: 'Quota',
          value: model.filters.quotaView,
          options: quotaViewOptions,
          marker: 'data-usage-quota-view',
          onPick: view => UsageMessage.ChoseQuotaView({ view }),
        }),
      !forecasting(model) &&
        UsageParts.segmented(h, {
          label: 'Time range',
          value: model.filters.range,
          options: rangeOptions,
          marker: 'data-usage-range',
          onPick: range => UsageMessage.ChoseRange({ range }),
        }),
      !forecasting(model) && model.filters.range === 'custom' && customRange(h, model),
      model.tab === 'overview' &&
        SelectField(h, {
          key: 'grain',
          props: {
            id: UsageUrl.scopedId(model.scope, 'usage-grain'),
            label: 'Grain',
            value: model.filters.grain === '' ? 'auto' : model.filters.grain,
            options: grainOptions,
          },
          onEmit: ({ value }) => {
            const grain = pick(grainOptions, value, 'auto')
            return UsageMessage.ChoseGrain({ grain: grain === 'auto' ? '' : grain })
          },
        }),
      model.tab === 'overview' &&
        SelectField(h, {
          key: 'group',
          props: {
            id: UsageUrl.scopedId(model.scope, 'usage-group'),
            label: 'Group',
            value: model.filters.group,
            options: (['model', 'provider', 'account', 'project', 'purpose'] as const).map(group => ({
              value: group,
              label: `By ${UsageParts.dimensionLabels[group].toLowerCase()}`,
            })),
          },
          onEmit: ({ value }) =>
            UsageMessage.ChoseGroup({ group: value === 'provider' || value === 'account' || value === 'project' || value === 'purpose' ? value : 'model' }),
        }),
      model.tab !== 'tools' &&
        !forecasting(model) &&
        SelectField(h, {
          key: 'purpose',
          props: {
            id: UsageUrl.scopedId(model.scope, 'usage-purpose'),
            label: 'Purpose',
            value: model.filters.purpose === '' ? 'all' : model.filters.purpose,
            options: purposeOptions,
          },
          onEmit: ({ value }) => {
            const purpose = pick(purposeOptions, value, 'all')
            return UsageMessage.ChosePurpose({ purpose: purpose === 'all' ? '' : purpose })
          },
        }),
      (model.tab === 'overview' || model.tab === 'requests' || model.tab === 'quota') &&
        !forecasting(model) &&
        SelectField(h, {
          key: 'account',
          props: {
            id: UsageUrl.scopedId(model.scope, 'usage-account'),
            label: 'Account',
            value: model.filters.account === '' ? allAccounts : model.filters.account,
            options: accountOptions(model),
          },
          onEmit: ({ value }) => UsageMessage.ChoseAccount({ account: value === allAccounts ? '' : value }),
        }),
    )

/** A call's status, and the finish or failure reason under it (`tool-calls`, `rate-limited`). */
const outcomeOf = (entry: UsageEntry) =>
  entry.outcome === 'succeeded'
    ? { label: 'OK', tone: styles.ok }
    : entry.outcome === 'failed'
      ? { label: 'Failed', tone: styles.failed }
      : { label: 'Aborted', tone: styles.aborted }

const head = (h: Html.H<UsageMsg>, label: string, text = false) =>
  h.th
    .attr('scope', 'col')
    .class(styles.th, text ? '' : styles.thNumber)
    .children(label)

/** The columns the tables read left to right; every other column holds a figure and reads right. */
const textColumns = new Set(['model', 'thread', 'status', 'operation', 'plugin', 'skill'])

/**
 * A column header that sorts: the column's words in a button, so a click sorts by it and the keyboard reaches it, and
 * the column on screen carries the arrow and `aria-sort` (the cell's, as WAI-ARIA asks). Clicking the column already
 * sorted turns the order around, which `ChoseSort` reads from the sort in the model.
 */
const sortHead = <Row>(
  h: Html.H<UsageMsg>,
  options: { readonly table: 'requests' | 'tools' | 'skills'; readonly sort: TableSort; readonly column: SortColumn<Row> },
) => {
  const column = options.column
  const arrow = UsageSort.arrowOf(options.sort, column.key)
  return h.th
    .attr('scope', 'col')
    .attr('aria-sort', arrow === '' ? 'none' : arrow === ' ↑' ? 'ascending' : 'descending')
    .class(styles.th, textColumns.has(column.key) ? '' : styles.thNumber)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-sort', column.key)
        .class(styles.sort, arrow === '' ? '' : styles.sorted)
        .on('click', UsageMessage.ChoseSort({ table: options.table, column: column.key }))
        .children(column.label, arrow !== '' && arrow),
    )
}

const num = (h: Html.H<UsageMsg>, value: string) => h.td.class(styles.td, UsageParts.partStyles.number).children(value)

/** dshfiles' request log: status chips with counts, search, and one row per call; a row's thread opens it. */
const requestsTab = (h: Html.H<UsageMsg>, model: UsageModel, requests: ReadonlyArray<UsageEntry>) => {
  const outcomes = model.outcomes
  const matching = model.requestFilters.outcome === '' ? model.requestsTotal : outcomes[model.requestFilters.outcome]
  const chips = [
    { value: '', label: `All ${UsageFormat.count(model.requestsTotal)}` },
    { value: 'succeeded', label: `OK ${UsageFormat.count(outcomes.succeeded)}` },
    { value: 'failed', label: `Failed ${UsageFormat.count(outcomes.failed)}` },
    { value: 'aborted', label: `Aborted ${UsageFormat.count(outcomes.aborted)}` },
  ] as const
  const ordered = UsageSort.orderBy(requests, requestsColumns, model.requestsSort)
  const kept =
    model.requestsUncountedBefore === null ? null : `Single requests are listed for the ${UsageFormat.lastDays(model.requestsUncountedBefore, model.now)}.`
  return h.div
    .attr('id', 'usage-requests')
    .class(panelClasses.section)
    .children(
      h.div.class(styles.bar).children(
        UsageParts.segmented(h, {
          label: 'Status',
          value: model.requestFilters.outcome,
          options: chips,
          marker: 'data-usage-outcome',
          onPick: outcome => UsageMessage.ChoseOutcome({ outcome }),
        }),
        h.input
          .attr('id', 'usage-search')
          .attr('type', 'search')
          .attr('aria-label', 'Search requests')
          .attr('placeholder', 'Search model, provider, account or project')
          .class(styles.search)
          .value(model.requestFilters.search)
          .on('input', ({ value }) => UsageMessage.TypedSearch({ search: value })),
      ),
      kept !== null && h.p.attr('data-part', 'usage-requests-kept').class(panelClasses.note).children(kept),
      requests.length === 0
        ? PanelParts.empty(h, { title: 'No request matches', text: 'Change the range, the status or the search.' })
        : h.div.class(styles.scroll).children(
            h.table
              .attr('id', 'usage-requests-table')
              .class(styles.table)
              .children(
                h.thead(h.tr.children(...requestsColumns.map(column => sortHead(h, { table: 'requests', sort: model.requestsSort, column })))),
                h.tbody(
                  ordered.map((entry, index) => {
                    const status = outcomeOf(entry)
                    const thread = entry.thread
                    return h.tr
                      .key(`${entry.at}-${index}`)
                      .attr('data-part', 'usage-request')
                      .attr('data-outcome', entry.outcome)
                      .children(
                        h.td
                          .class(styles.td)
                          .children(
                            h.span
                              .class(UsageParts.partStyles.named)
                              .children(UsageParts.markOf(h, 'model', entry.model), h.span.class(styles.cellText).children(entry.model)),
                            h.span.class(styles.sub).children(`${entry.account ?? entry.provider} · ${UsageParts.nameOf('purpose', entry.purpose)}`),
                          ),
                        h.td
                          .class(styles.td, UsageParts.partStyles.number, UsageParts.partStyles.muted)
                          .attr('data-tip', new Date(entry.at).toLocaleString())
                          .children(UsageFormat.ago(entry.at, model.now)),
                        h.td.class(styles.td).children(
                          thread === undefined
                            ? h.span.class(UsageParts.partStyles.muted).children('–')
                            : Link.on(h.button.attr('type', 'button').class(UsageParts.partStyles.link, styles.cellText), {
                                as: 'button',
                                activate: intent => UsageMessage.OpenedThread({ threadId: thread, title: UsageParts.threadName(model, thread), intent }),
                              }).children(UsageParts.threadName(model, thread)),
                          entry.project !== null && h.span.class(styles.sub).children(UsageParts.nameOf('project', entry.project)),
                        ),
                        num(h, UsageFormat.tokens(Math.max(0, entry.inputTokens - entry.cachedTokens))),
                        num(h, UsageFormat.tokens(entry.cachedTokens)),
                        num(h, UsageFormat.tokens(entry.outputTokens)),
                        num(h, `${entry.measured ? '' : '≈'}${UsageFormat.money(entry.costMicros)}`),
                        num(h, UsageFormat.duration(entry.durationMs)),
                        num(h, UsageFormat.duration(entry.ttftMs)),
                        h.td
                          .class(styles.td)
                          .children(
                            h.span.class(styles.status, status.tone).children(h.span.attr('aria-hidden', 'true').class(styles.dot), status.label),
                            entry.reason !== null && h.span.class(styles.sub).children(entry.reason),
                          ),
                      )
                  }),
                ),
              ),
          ),
      requests.length < matching &&
        h.button
          .attr('type', 'button')
          .attr('id', 'usage-requests-more')
          .class(panelClasses.chip, styles.more)
          .on('click', UsageMessage.ShowMoreRequests())
          .children(model.requestsLoading ? 'Loading…' : `Show more (${UsageFormat.count(matching - requests.length)} left)`),
    )
}

const statTile = (h: Html.H<UsageMsg>, label: string, value: string) =>
  h.div.class(styles.tile).children(h.span.class(styles.tileLabel).children(label), h.span.class(styles.tileValue).attr('data-tip', value).children(value))

/** One glyph per participant kind the kernel names; a kind it does not know draws a neutral one, named by its tip. */
const callerIcons = new Map([
  ['human', iconMasks.users],
  ['agent', iconMasks.bot],
  ['automation', iconMasks.clock],
  ['service', iconMasks.package],
  ['mcp', iconMasks.layers],
  ['webhook', iconMasks.link],
  ['worker', iconMasks.wrench],
  ['bot', iconMasks.command],
])

/** Who each kind really is, read from the producers that stamp it; a kind with no line here is named by itself. */
const callerMeanings = new Map([
  ['human', 'A person, on the web page, the CLI or the TUI'],
  ['agent', 'An agent’s turn: its tools, and the CLI calls its shell makes'],
  ['service', 'A plugin’s own background work: timers, housekeeping, notices'],
  ['mcp', 'An outside MCP client, such as another coding agent, on a person’s behalf'],
  ['automation', 'A scheduled job'],
  ['worker', 'A remote worker running a run'],
  ['bot', 'A chat bridge relaying a message'],
  ['webhook', 'A trigger’s webhook'],
])

const callerLegend = (h: Html.H<UsageMsg>, kinds: ReadonlyArray<string>) =>
  h.div
    .attr('id', 'usage-callers-legend')
    .class(styles.callerLegend)
    .children(
      ...kinds.map(kind =>
        h.span
          .class(styles.caller)
          .attr('data-caller-legend', kind)
          .attr('data-tip', callerMeanings.get(kind) ?? kind)
          .children(h.span.class(styles.callerIcon, callerIcons.get(kind) ?? iconMasks.dots).attr('aria-hidden', 'true'), kind),
      ),
    )

/** The caller kinds the table splits Callers into, busiest over every row first, so each kind keeps one column. */
const callerKinds = (operations: ReadonlyArray<OperationRow>) => {
  const totals = new Map<string, number>()
  for (const row of operations) for (const [caller, calls] of Object.entries(row.callers)) totals.set(caller, (totals.get(caller) ?? 0) + calls)
  return [...totals].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).map(([caller]) => caller)
}

/** Grafana's and PostHog's breakdown: one aligned cell per caller kind, its glyph and count, blank where the kind never called. */
const callerCells = (h: Html.H<UsageMsg>, row: OperationRow, kinds: ReadonlyArray<string>) =>
  kinds.length === 0
    ? [h.td.class(styles.td, UsageParts.partStyles.muted).children('–')]
    : kinds.map(kind => {
        const calls = row.callers[kind] ?? 0
        return h.td
          .class(styles.td, styles.callerCell)
          .attr('data-caller', kind)
          .children(
            calls > 0 &&
              h.span
                .class(styles.caller)
                .attr('data-tip', kind)
                .children(
                  h.span
                    .class(styles.callerIcon, callerIcons.get(kind) ?? iconMasks.dots)
                    .attr('role', 'img')
                    .attr('aria-label', kind),
                  UsageFormat.count(calls),
                ),
          )
      })

/** Where an operation's calls came from, for the tip on its name; nothing when the window recorded no origin. */
const originTip = (row: OperationRow) => {
  const channels = Object.entries(row.channels ?? {})
    .map(([name, calls]) => `${name} ${UsageFormat.count(calls)}`)
    .join(', ')
  const calledBy = (row.topCallers ?? [])
    .map(({ caller, via, calls }) => `${caller}${via === null ? '' : ` via ${via}`} ${UsageFormat.count(calls)}`)
    .join(', ')
  const lines = [channels !== '' && `Through ${channels}`, calledBy !== '' && `Called by ${calledBy}`].filter(line => line !== false)
  return lines.length === 0 ? undefined : lines.join(' · ')
}

/** One table of the Tools tab's operations, in the tab's order. */
const operationsTable = (
  h: Html.H<UsageMsg>,
  model: UsageModel,
  options: { readonly id: string; readonly rows: ReadonlyArray<OperationRow>; readonly kinds: ReadonlyArray<string>; readonly largest: number },
) =>
  h.table
    .attr('id', options.id)
    .class(styles.table)
    .children(
      h.thead(
        h.tr.children(
          ...toolsColumns.slice(0, 3).map(column => sortHead(h, { table: 'tools', sort: model.toolsSort, column })),
          // The meter's column has no words to sort by: it draws the share of the busiest operation.
          head(h, ''),
          h.th
            .attr('scope', 'colgroup')
            .attr('colspan', String(Math.max(1, options.kinds.length)))
            .class(styles.th)
            .children('Callers'),
          ...toolsColumns.slice(3).map(column => sortHead(h, { table: 'tools', sort: model.toolsSort, column })),
        ),
      ),
      h.tbody(
        UsageSort.orderBy(options.rows, toolsColumns, model.toolsSort).map(row =>
          h.tr
            .key(row.operationId)
            .attr('data-part', 'usage-tool')
            .children(
              h.td.class(styles.td).children(h.span.class(styles.cellText).attr('data-tip', originTip(row)).children(row.operationId)),
              h.td.class(styles.td, UsageParts.partStyles.muted).children(row.plugin ?? '–'),
              num(h, UsageFormat.count(row.calls)),
              h.td
                .class(styles.td)
                .children(h.span.class(styles.meterTrack).children(h.span.class(styles.meterFill).style({ width: `${(row.calls / options.largest) * 100}%` }))),
              ...callerCells(h, row, options.kinds),
              num(h, row.failures === 0 ? '–' : UsageFormat.count(row.failures)),
              num(h, row.failures === 0 ? '–' : UsageFormat.percent(row.failures, row.calls)),
              num(h, UsageFormat.duration(row.p50Ms)),
              num(h, UsageFormat.duration(row.p95Ms)),
              num(h, UsageFormat.bytes(row.bytesOut)),
              num(h, UsageFormat.bytes(row.p50Bytes)),
              num(h, UsageFormat.bytes(row.p95Bytes)),
            ),
        ),
      ),
    )

/** Tools: every operation agents and the page called in the window, from the trace store, busiest first. */
const toolsTab = (h: Html.H<UsageMsg>, model: UsageModel, operations: ReadonlyArray<OperationRow>) => {
  const calls = operations.reduce((total, row) => total + row.calls, 0)
  const failures = operations.reduce((total, row) => total + row.failures, 0)
  const busiest = operations[0]
  const largest = Math.max(1, ...operations.map(row => row.calls))
  const kinds = callerKinds(operations)
  // Streams and runs last as long as what they follow: ranked with the calls someone waits on, they hide the slow ones.
  const waited = operations.filter(row => row.openEnded !== true)
  const openEnded = operations.filter(row => row.openEnded === true)
  return h.div
    .attr('id', 'usage-tools')
    .class(panelClasses.section)
    .children(
      UsageParts.card(
        h,
        { id: 'usage-tools-totals', title: 'Operations and tools', note: 'From the stored traces: what agents, the page and plugins called' },
        h.div
          .class(styles.tiles)
          .children(
            statTile(h, 'Calls', UsageFormat.count(calls)),
            statTile(h, 'Success rate', calls === 0 ? '–' : UsageFormat.percent(calls - failures, calls)),
            statTile(h, 'Failures', UsageFormat.count(failures)),
            statTile(h, 'Busiest', busiest?.operationId ?? '–'),
          ),
      ),
      operations.length === 0
        ? PanelParts.empty(h, { title: 'No operation traced in this window', text: 'Tracing stores spans while the tracing plugin is on.' })
        : h.div.class(styles.scroll).children(operationsTable(h, model, { id: 'usage-tools-table', rows: waited, kinds, largest })),
      kinds.length > 0 && callerLegend(h, kinds),
      openEnded.length > 0 &&
        UsageParts.card(
          h,
          { id: 'usage-tools-open', title: 'Streams and runs' },
          h.div.class(styles.scroll).children(operationsTable(h, model, { id: 'usage-tools-open-table', rows: openEnded, kinds, largest })),
        ),
    )
}

/** Skills: each skill loaded in the window, by agents and by people, then the installed skills nobody loaded. */
const skillsTab = (h: Html.H<UsageMsg>, model: UsageModel, skills: ReadonlyArray<SkillRow>) => {
  const loads = skills.reduce((total, row) => total + row.loads, 0)
  const byAgents = skills.reduce((total, row) => total + row.byAgents, 0)
  const unused = skills.filter(row => row.loads === 0).length
  const largest = Math.max(1, ...skills.map(row => row.loads))
  const ordered = UsageSort.orderBy(skills, skillsColumns, model.skillsSort)
  return h.div
    .attr('id', 'usage-skills')
    .class(panelClasses.section)
    .children(
      UsageParts.card(
        h,
        { id: 'usage-skills-totals', title: 'Skills' },
        h.div
          .class(styles.tiles)
          .children(
            statTile(h, 'Loads', UsageFormat.count(loads)),
            statTile(h, 'By agents', UsageFormat.count(byAgents)),
            statTile(h, 'By people', UsageFormat.count(loads - byAgents)),
            statTile(h, 'Never loaded', UsageFormat.count(unused)),
          ),
      ),
      skills.length === 0
        ? PanelParts.empty(h, { title: 'No skill loaded in this window', text: 'Loads are counted while the tracing plugin is on.' })
        : h.div.class(styles.scroll).children(
            h.table
              .attr('id', 'usage-skills-table')
              .class(styles.table)
              .children(
                h.thead(
                  h.tr.children(
                    ...skillsColumns.slice(0, 2).map(column => sortHead(h, { table: 'skills', sort: model.skillsSort, column })),
                    head(h, ''),
                    ...skillsColumns.slice(2).map(column => sortHead(h, { table: 'skills', sort: model.skillsSort, column })),
                  ),
                ),
                h.tbody(
                  ordered.map(row =>
                    h.tr
                      .key(row.skill)
                      .attr('data-part', 'usage-skill')
                      .children(
                        h.td.class(styles.td).children(h.span.class(styles.cellText).children(row.skill)),
                        num(h, row.loads === 0 ? '–' : UsageFormat.count(row.loads)),
                        h.td
                          .class(styles.td)
                          .children(
                            h.span.class(styles.meterTrack).children(h.span.class(styles.meterFill).style({ width: `${(row.loads / largest) * 100}%` })),
                          ),
                        num(h, row.byAgents === 0 ? '–' : UsageFormat.count(row.byAgents)),
                        num(h, row.loads === row.byAgents ? '–' : UsageFormat.count(row.loads - row.byAgents)),
                        num(h, row.lastLoadedAt === null ? '–' : UsageFormat.ago(row.lastLoadedAt, model.now)),
                      ),
                  ),
                ),
              ),
          ),
    )
}

const resetIn = (at: number | null, now: number) => {
  if (at === null) return ''
  const minutes = Math.max(0, Math.round((at - now) / 60_000))
  if (minutes < 60) return `resets in ${minutes}m`
  if (minutes < 2_880) return `resets in ${Math.round(minutes / 60)}h`
  return `resets in ${Math.round(minutes / 1_440)}d`
}

const stateNotes = { unreported: 'This CLI reports no quota', unknown: 'Quota could not be read', never: 'Quota not read yet' } as const

/**
 * The Quota list's order control: its cards have no header row to click, so the tab names the columns the list orders
 * by and shows the arrow on the one in force. Clicking the chosen column again turns the order around, as a header does.
 */
const quotaSortControl = (h: Html.H<UsageMsg>, sort: TableSort) =>
  UsageParts.segmented(h, {
    label: 'Order accounts',
    value: sort.column,
    options: quotaColumns.map(column => ({ value: column.key, label: `${column.label}${UsageSort.arrowOf(sort, column.key)}` })),
    marker: 'data-usage-sort',
    onPick: column => UsageMessage.ChoseSort({ table: 'quota', column }),
  })

/** One account's card: its plan windows beside what it cost in the window. */
const accountCard = (
  h: Html.H<UsageMsg>,
  model: UsageModel,
  quota: QuotaAccount,
  spent: { readonly costMicros: number; readonly requests: number; readonly tokens: number } | undefined,
) => {
  const brand = BrandMarks.of({ kind: quota.kind, provider: quota.provider })
  return h.section
    .key(quota.id)
    .attr('data-part', 'usage-account')
    .attr('data-account', quota.id)
    .class(UsageParts.partStyles.card, styles.account)
    .children(
      h.div
        .class(styles.accountHead)
        .children(
          brand !== null && BrandMarks.mark(h, { brand, size: 'md' }),
          h.h2.class(styles.accountName).children(quota.name),
          h.span.class(panelClasses.chip).children(quota.plan ?? quota.kind),
          !quota.enabled && h.span.class(panelClasses.chip).children('Disabled'),
        ),
      quota.state === 'known' && quota.windows.length > 0
        ? h.ul.class(styles.windows).children(
            quota.windows.map(window =>
              h.li
                .key(window.id)
                .class(styles.window)
                .children(
                  h.span.children(window.label),
                  h.span
                    .class(UsageParts.partStyles.number, UsageParts.partStyles.muted)
                    .children(`${Math.round(window.usedPercent)}% · ${resetIn(window.resetsAt, model.now)}`),
                  h.span.class(styles.windowMeter).children(
                    meterBar(h, {
                      key: `meter-${quota.id}-${window.id}`,
                      value: window.usedPercent,
                      label: `${window.label}: ${Math.round(window.usedPercent)}% used`,
                      tone: 'auto',
                      size: 'md',
                      brand,
                    }),
                  ),
                ),
            ),
          )
        : h.p.class(panelClasses.note).children(quota.state === 'known' ? 'No limit window reported' : stateNotes[quota.state]),
      h.p
        .class(styles.spent)
        .children(
          spent === undefined
            ? 'No request in this window'
            : `${UsageFormat.money(spent.costMicros)} · ${UsageFormat.count(spent.requests)} requests · ${UsageFormat.tokens(spent.tokens)} tokens in this window`,
        ),
    )
}

/** Quota: each account's plan windows beside what it cost in the window (dshfiles' Quota › Accounts), in the order the
 * person last chose. */
const quotaTab = (h: Html.H<UsageMsg>, model: UsageModel, accounts: ReadonlyArray<QuotaAccount>, dashboard: UsageDashboard | null) => {
  if (accounts.length === 0)
    return PanelParts.empty(h, {
      title: 'No AI account yet',
      text: 'Add a subscription or an API key in AI accounts; its limits show here.',
      action: { label: 'Open AI accounts', onPress: UsageMessage.ClickedOpenAccounts() },
    })
  const shown = model.filters.account === '' ? accounts : accounts.filter(account => account.id === model.filters.account)
  return h.div
    .attr('id', 'usage-quota')
    .class(styles.quota)
    .children(
      quotaSortControl(h, model.quotaSort),
      h.div.class(styles.accounts).children(
        UsageSort.orderBy(quotaRows(shown, dashboard), quotaColumns, model.quotaSort).map(row =>
          accountCard(
            h,
            model,
            row.account,
            dashboard?.shares.account.find(share => share.key === row.account.id),
          ),
        ),
      ),
    )
}

/** The filter bar and the Requests, Tools, Skills and Quota tabs. */
export class UsageTabs {
  static readonly filterBar = filterBar
  static readonly requestsTab = requestsTab
  static readonly toolsTab = toolsTab
  static readonly skillsTab = skillsTab
  static readonly quotaTab = quotaTab
}
