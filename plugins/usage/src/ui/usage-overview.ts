import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { panelClasses } from '@notrecode/web-plugin/panel'
import { Link } from '@notrecode/web-plugin/link'
import { tabStrip } from '@notrecode/web-plugin/tab-strip'
import type { QuotaReading, SubscriptionEstimates, UsageDashboard, UsageTotals } from '../usage-contracts.ts'
import { UsageCharts } from './usage-charts.ts'
import { UsageFormat } from './usage-format.ts'
import { type QuotaHistory, type UsageCacheGroup, UsageMessage, type UsageModel, type UsageMsg, type UsageShareBy, UsageUrl } from './usage-model.ts'
import { UsageParts } from './usage-parts.ts'

/** Overview, dshfiles' first tab: totals, usage over time, where it went, the table, the UsageCharts.calendar and the four charts. */

const styles = {
  tiles: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 2 }),
  tile: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  tileLabel: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  tileValue: css.class({ fontSize: 'xl', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', lineHeight: 'tight' }),
  tileDelta: css.class({ display: 'flex', flexWrap: 'wrap', columnGap: 0.5, alignItems: 'baseline', color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  up: css.class({ color: 'warning-ink' }),
  down: css.class({ color: 'success-ink' }),
  more: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 1.5, margin: 0 }),
  moreItem: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0 }),
  moreTerm: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  moreValue: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', fontVariantNumeric: 'tabular-nums' }),
  toggle: css.class({
    alignSelf: 'flex-start',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: '44px' },
  }),
  scroll: css.class({ overflowX: 'auto', minWidth: 0 }),
  table: css.class({ width: '100%', borderCollapse: 'collapse', fontSize: 'sm' }),
  estimate: css.class({
    display: 'grid',
    alignItems: 'center',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    gap: 1.5,
    paddingBlock: 1.25,
    fontVariantNumeric: 'tabular-nums',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    '&[data-meter]': {
      gridTemplateColumns: 'minmax(0, 13rem) minmax(0, 1fr) minmax(5rem, auto)',
      phone: { gridTemplateColumns: 'minmax(0, 1fr) auto' },
      paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr) auto' },
    },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: {
      '&:focus::after': { content: 'attr(data-tip)', gridColumn: '1 / -1', fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' },
    },
  }),
  account: css.class({ display: 'flex', gap: 0.75, alignItems: 'center', fontWeight: 'medium', minWidth: 0 }),
  choices: css.class({ display: 'flex', gap: 3, phone: { gridColumn: '1 / -1' }, paneNarrow: { gridColumn: '1 / -1' } }),
  estimateAction: css.class({ '&[data-usage-plan-prices]': { color: 'accent', fontSize: 'sm', whiteSpace: 'nowrap' } }),
  meter: css.class({
    position: 'relative',
    display: 'grid',
    minWidth: 0,
    phone: { gridColumn: '1 / -1', gridRow: '2' },
    paneNarrow: { gridColumn: '1 / -1', gridRow: '2' },
  }),
  tick: css.class({ display: 'inline-block', width: '2px', height: '16px', backgroundColor: 'fg' }),
  reference: css.class({ position: 'absolute', top: '-4px' }),
  legend: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 'xs' }),
  fill: css.class({ display: 'block', height: '100%', backgroundColor: 'accent', borderRadius: 'sm', '&[data-below]': { opacity: 0.45 } }),
  th: css.class({
    paddingBlock: 0.75,
    paddingInline: 1,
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
  wide: css.class({ paneNarrow: { display: 'none' }, phone: { display: 'none' } }),
  nameCell: css.class({ paneNarrow: { width: '100%', maxWidth: '0px' }, phone: { width: '100%', maxWidth: '0px' } }),
  td: css.class({ paddingBlock: 0.75, paddingInline: 1, borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'border', maxWidth: '28ch' }),
  causeCell: css.class({ width: '100%', maxWidth: 'none' }),
  causeMeaning: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  threads: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  thread: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: 1.5,
    paddingBlock: 0.25,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  threadName: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }),
  threadTitle: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  failed: css.class({ color: 'danger' }),
  root: css.class({ display: 'flex', flexDirection: 'column', gap: 2 }),
  outside: css.class({ color: 'warning', fontWeight: 'medium' }),
  threadMeta: css.class({ color: 'fg-subtle', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
}

/** A tile's change against the previous window. More spend reads warm and less reads cool; nothing before reads nothing. */
const deltaLine = (h: Html.H<UsageMsg>, current: number, previous: number) => {
  const change = UsageFormat.delta(current, previous)
  if (change === null) return h.span.class(styles.tileDelta).children('No previous period')
  const arrow = change.direction === 'up' ? '↑' : change.direction === 'down' ? '↓' : '→'
  return h.span
    .attr('data-part', 'usage-delta')
    .attr('data-direction', change.direction)
    .class(styles.tileDelta)
    .children(
      h.span.class(change.direction === 'up' ? styles.up : change.direction === 'down' ? styles.down : '').children(`${arrow} ${change.text}`),
      'vs previous period',
    )
}

const tokensOfTotals = (totals: UsageTotals) => totals.inputTokens + totals.outputTokens

const tile = (
  h: Html.H<UsageMsg>,
  options: { readonly id: string; readonly label: string; readonly value: string; readonly current: number; readonly previous: number },
) =>
  h.div
    .attr('id', options.id)
    .class(styles.tile)
    .children(
      h.span.class(styles.tileLabel).children(options.label),
      h.span.attr('data-part', 'usage-tile-value').class(styles.tileValue).children(options.value),
      deltaLine(h, options.current, options.previous),
    )

const cacheHit = (totals: UsageTotals) => UsageFormat.percent(totals.cachedTokens, totals.inputTokens)

const totalsCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const totals = dashboard.totals
  const previous = dashboard.previous
  const days = Math.max(1, dashboard.days.length)
  const estimated = totals.estimatedCalls === 0 ? '' : ' (estimate)'
  const since = dashboard.threadsUncountedBefore
  const more: ReadonlyArray<readonly [string, string]> = [
    ['Per day', UsageFormat.money(totals.costMicros / days)],
    ['Per request', totals.requests === 0 ? '–' : UsageFormat.money(totals.costMicros / totals.requests)],
    ['Failures', `${UsageFormat.count(totals.failures)} · ${UsageFormat.percent(totals.failures, totals.requests)}`],
    [since === undefined ? 'Threads' : `Threads since ${UsageFormat.utcDay(since)}`, UsageFormat.count(totals.threads)],
    ['Cache hit', cacheHit(totals)],
    ['Cache reads', UsageFormat.tokens(totals.cachedTokens)],
    ['Cache writes', UsageFormat.tokens(totals.cacheWriteTokens)],
    ['Output tokens', UsageFormat.tokens(totals.outputTokens)],
  ]
  return UsageParts.card(
    h,
    { id: 'usage-totals', title: 'Totals', note: UsageFormat.windowLabel(dashboard.from, dashboard.to) },
    h.div.class(styles.tiles).children(
      tile(h, {
        id: 'usage-total-cost',
        label: `Cost${estimated}`,
        value: UsageFormat.money(totals.costMicros),
        current: totals.costMicros,
        previous: previous.costMicros,
      }),
      tile(h, {
        id: 'usage-total-tokens',
        label: 'Tokens',
        value: UsageFormat.tokens(tokensOfTotals(totals)),
        current: tokensOfTotals(totals),
        previous: tokensOfTotals(previous),
      }),
      tile(h, {
        id: 'usage-total-requests',
        label: 'Requests',
        value: UsageFormat.count(totals.requests),
        current: totals.requests,
        previous: previous.requests,
      }),
    ),
    h.button
      .attr('type', 'button')
      .attr('id', UsageUrl.scopedId(model.scope, 'usage-more-numbers'))
      .attr('aria-expanded', String(model.moreNumbers))
      .attr('aria-controls', UsageUrl.scopedId(model.scope, 'usage-more'))
      .class(styles.toggle)
      .on('click', UsageMessage.ToggledMoreNumbers())
      .children(model.moreNumbers ? 'Fewer numbers' : 'More numbers'),
    model.moreNumbers
      ? h.dl
          .attr('id', UsageUrl.scopedId(model.scope, 'usage-more'))
          .class(styles.more)
          .children(
            more.map(([term, value]) =>
              h.div.key(term).class(styles.moreItem).children(h.dt.class(styles.moreTerm).children(term), h.dd.class(styles.moreValue).children(value)),
            ),
          )
      : null,
  )
}

const overTimeCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const columns = UsageFormat.bucketLabels(dashboard.buckets, dashboard.grain)
  const names = dashboard.series.map(key => ({ key: key ?? '(none)', label: UsageParts.nameOf(dashboard.group, key) }))
  const keys = dashboard.other ? [...names, { key: '(other)', label: 'Other' }] : names
  // `Other` takes the quiet tone whatever its index, so it never reads as one more model.
  const stacks = keys.map((key, index) => ({
    ...key,
    tone: UsageCharts.toneOf(index === dashboard.series.length ? 6 : index),
    values: dashboard.buckets.map(bucket => {
      const amount = bucket.series[index]
      return amount === undefined ? 0 : UsageParts.metricValue(model.metric, amount)
    }),
  }))
  const grain = { hour: 'Hourly', day: 'Daily', week: 'Weekly', month: 'Monthly' }[dashboard.grain]
  return UsageParts.card(
    h,
    {
      id: 'usage-over-time',
      title: 'Usage over time',
      note: `${grain} · by ${UsageParts.dimensionLabels[dashboard.group].toLowerCase()}${model.metric === 'cost' ? ' · list-price estimate' : ''}`,
      control: UsageParts.segmented(h, {
        label: 'Measure',
        value: model.metric,
        options: (['cost', 'tokens', 'requests'] as const).map(metric => ({ value: metric, label: UsageParts.metricLabels[metric] })),
        marker: 'data-usage-metric',
        onPick: metric => UsageMessage.ChoseMetric({ metric }),
      }),
    },
    UsageCharts.barChart(h, {
      id: 'usage-chart',
      label: `${UsageParts.metricLabels[model.metric]} over time by ${UsageParts.dimensionLabels[dashboard.group].toLowerCase()}`,
      columns,
      stacks,
      format: UsageParts.metricFormat(model.metric),
    }),
  )
}

/** A window's used share at `at`: the last reading before it, or none before the first; a window past its reset reads empty. */
const usedAt = (readings: ReadonlyArray<QuotaReading>, id: string, at: number): number | null => {
  const reading = readings.findLast(candidate => candidate.firstAt < at)
  const window = reading?.windows.find(candidate => candidate.id === id)
  if (window === undefined) return null
  return window.resetsAt !== null && window.resetsAt <= at ? 0 : window.usedPercent
}

/** The rises the card lists, newest first. */
const shownRises = 10

/** The chosen account's quota windows over the same buckets as usage over time, and each rise with what NOTREcode recorded. */
const quotaCard = (h: Html.H<UsageMsg>, dashboard: UsageDashboard, history: QuotaHistory) => {
  const readings = history.readings ?? []
  const columns = UsageFormat.bucketLabels(dashboard.buckets, dashboard.grain)
  const ends = dashboard.buckets.map((bucket, index) => dashboard.buckets[index + 1]?.start ?? Math.max(bucket.start, dashboard.to))
  const windows = new Map(readings.flatMap(reading => reading.windows.map(window => [window.id, window.label] as const)))
  const outside = history.rises.filter(rise => rise.requests === 0).length
  const rises = history.rises.toReversed().slice(0, shownRises)
  return UsageParts.card(
    h,
    {
      id: 'usage-quota-history',
      title: 'Quota',
      note: `${UsageFormat.count(history.rises.length)} rises · ${UsageFormat.count(outside)} outside NOTREcode`,
    },
    ...(readings.length === 0
      ? [h.p.class(panelClasses.note).children('No quota reading in this window.')]
      : [
          UsageCharts.lineChart(h, {
            id: 'usage-quota-chart',
            label: 'Quota used over time',
            columns,
            max: 100,
            format: value => `${Math.round(value)}%`,
            lines: [...windows].map(([id, label], index) => ({
              key: id,
              label,
              tone: UsageCharts.toneOf(index),
              values: ends.map(end => usedAt(readings, id, end)),
            })),
          }),
          rises.length > 0 &&
            h.ol
              .class(styles.threads)
              .attr('data-list', '')
              .children(
                rises.map(rise =>
                  h.li
                    .key(`${rise.window}-${rise.to}`)
                    .attr('data-part', 'usage-quota-rise')
                    .attr('data-outside', String(rise.requests === 0))
                    .class(styles.thread)
                    .children(
                      h.span
                        .class(styles.threadName)
                        .children(
                          h.span.class(styles.threadTitle).children(`${rise.label} ${Math.round(rise.fromPercent)}% → ${Math.round(rise.toPercent)}%`),
                          h.span.class(styles.threadMeta).children(UsageFormat.spanLabel(rise.from, rise.to)),
                        ),
                      rise.requests === 0
                        ? h.span.class(UsageParts.partStyles.number, styles.outside).children('Outside NOTREcode')
                        : h.span
                            .class(UsageParts.partStyles.number, UsageParts.partStyles.muted)
                            .children(h.strong.children(UsageFormat.tokens(rise.tokens)), ` · ${UsageFormat.count(rise.requests)} req`),
                    ),
                ),
              ),
        ]),
  )
}

const shareLabels = { model: 'Models', account: 'Accounts', project: 'Projects', purpose: 'Purpose' } as const satisfies Readonly<Record<UsageShareBy, string>>

/** The map draws five rows; the rest add up into one "N more" row, as dshfiles' does. */
const mapRows = 5

const whereCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const shares = dashboard.shares[model.share]
  const total = shares.reduce((sum, share) => sum + UsageParts.metricValue(model.metric, share), 0)
  const format = UsageParts.metricFormat(model.metric)
  const shown = shares.slice(0, mapRows)
  const rest = shares.slice(mapRows)
  const restValue = rest.reduce((sum, share) => sum + UsageParts.metricValue(model.metric, share), 0)
  return UsageParts.card(
    h,
    {
      id: 'usage-where',
      title: 'Where it went',
      control: UsageParts.segmented(h, {
        label: 'Share by',
        value: model.share,
        options: (['model', 'account', 'project', 'purpose'] as const).map(share => ({ value: share, label: shareLabels[share] })),
        marker: 'data-usage-share',
        onPick: share => UsageMessage.ChoseShare({ share }),
      }),
    },
    shares.length === 0
      ? h.p.class(panelClasses.note).children('Nothing to split in this window.')
      : UsageCharts.whereItWent(h, {
          id: 'usage-where-map',
          total: format(total),
          name: model.filters.purpose === '' ? 'All usage' : UsageParts.nameOf('purpose', model.filters.purpose),
          note: UsageFormat.windowLabel(dashboard.from, dashboard.to),
          rows: shown.map(share => ({
            key: share.key ?? '(none)',
            mark: UsageParts.markOf(h, model.share, share.key),
            name: model.share === 'project' ? UsageParts.titleOf('project', share.key) : UsageParts.nameOf(model.share, share.key),
            value: UsageParts.metricValue(model.metric, share),
            amount: format(UsageParts.metricValue(model.metric, share)),
            share: UsageFormat.percent(UsageParts.metricValue(model.metric, share), total),
          })),
          more: rest.length === 0 ? null : { count: rest.length, amount: format(restValue), share: UsageFormat.percent(restValue, total) },
        }),
  )
}

const tableCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const totalCost = dashboard.totals.costMicros
  const head = (label: string, options: { readonly number?: boolean; readonly wide?: boolean } = {}) =>
    h.th
      .attr('scope', 'col')
      .class(styles.th, options.number === false ? '' : styles.thNumber, options.wide === true ? styles.wide : '')
      .children(label)
  const cell = (value: string, wide = false) => h.td.class(styles.td, UsageParts.partStyles.number, wide ? styles.wide : '').children(value)
  return UsageParts.card(
    h,
    {
      id: 'usage-distribution',
      title: 'Usage distribution',
      note: `By ${UsageParts.dimensionLabels[dashboard.group].toLowerCase()}, costliest first${dashboard.threadsUncountedBefore === undefined ? '' : ` · threads since ${UsageFormat.utcDay(dashboard.threadsUncountedBefore)}`}`,
      control: h.button
        .attr('type', 'button')
        .attr('id', 'usage-breakdown')
        .attr('aria-pressed', String(model.breakdown))
        .class(styles.toggle)
        .on('click', UsageMessage.ToggledBreakdown())
        .children(model.breakdown ? 'Hide breakdown' : 'Show breakdown'),
    },
    h.div.class(styles.scroll).children(
      h.table
        .attr('id', 'usage-table')
        .class(styles.table)
        .children(
          h.thead(
            h.tr.children(
              head(UsageParts.dimensionLabels[dashboard.group], { number: false }),
              head('Requests'),
              head('Threads', { wide: true }),
              ...(model.breakdown
                ? [head('Input'), head('Cache read'), head('Cache write'), head('Output'), head('Cache hit')]
                : [head('Tokens', { wide: true })]),
              head('Cost'),
              head('Share'),
            ),
          ),
          h.tbody(
            dashboard.rows.map(row =>
              h.tr
                .key(row.key ?? '(none)')
                .attr('data-part', 'usage-table-row')
                .attr('data-key', row.key ?? '')
                .children(
                  h.td.class(styles.td, styles.nameCell).children(UsageParts.named(h, dashboard.group, row.key)),
                  cell(UsageFormat.count(row.requests)),
                  cell(UsageFormat.count(row.threads), true),
                  ...(model.breakdown
                    ? [
                        cell(UsageFormat.tokens(Math.max(0, row.inputTokens - row.cachedTokens - row.cacheWriteTokens))),
                        cell(UsageFormat.tokens(row.cachedTokens)),
                        cell(UsageFormat.tokens(row.cacheWriteTokens)),
                        cell(UsageFormat.tokens(row.outputTokens)),
                        cell(cacheHit(row)),
                      ]
                    : [cell(UsageFormat.tokens(row.inputTokens + row.outputTokens), true)]),
                  cell(`${row.estimatedCalls === 0 ? '' : '≈'}${UsageFormat.money(row.costMicros)}`),
                  cell(UsageFormat.percent(row.costMicros, totalCost)),
                ),
            ),
          ),
        ),
    ),
  )
}

const cacheGroups = [
  { label: 'Model', key: 'model', dimension: 'model' },
  { label: 'Account', key: 'account', dimension: 'account' },
  { label: 'Harness', key: 'harness', dimension: undefined },
] as const

/** The card's note while the window holds days archived without their thread and harness. */
const uncountedNote = (dashboard: UsageDashboard) =>
  dashboard.threadsUncountedBefore === undefined ? {} : { note: UsageFormat.uncounted(dashboard.threadsUncountedBefore) }

/** Cache hit per model, account or harness (the agent or runtime a call ran through), one tab each. */
const cacheHitCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const cache = model.cache
  if (cache === null) return null
  const group = cacheGroups.find(candidate => candidate.key === model.cacheGroup) ?? cacheGroups[0]
  const rows = cache[group.key].toSorted((left, right) => right.inputTokens - left.inputTokens)
  const head = (label: string, options: { readonly number?: boolean; readonly wide?: boolean } = {}) =>
    h.th
      .attr('scope', 'col')
      .class(styles.th, options.number === false ? '' : styles.thNumber, options.wide === true ? styles.wide : '')
      .children(label)
  const cell = (value: string, wide = false) => h.td.class(styles.td, UsageParts.partStyles.number, wide ? styles.wide : '').children(value)
  const tabId = (key: UsageCacheGroup) => UsageUrl.scopedId(model.scope, `usage-cache-tab-${key}`)
  return UsageParts.card(
    h,
    { id: 'usage-cache-hit', title: 'Cache hit', ...(group.key === 'harness' ? uncountedNote(dashboard) : {}) },
    h.div
      .attr('role', 'tablist')
      .attr('aria-label', 'Cache hit by')
      .class(tabStrip.list)
      .children(
        cacheGroups.map(candidate =>
          h.button
            .key(candidate.key)
            .attr('type', 'button')
            .attr('role', 'tab')
            .attr('id', tabId(candidate.key))
            .attr('aria-selected', String(candidate.key === group.key))
            .attr('aria-controls', UsageUrl.scopedId(model.scope, 'usage-cache-panel'))
            .class(tabStrip.tab)
            .on('click', UsageMessage.ChoseCacheGroup({ group: candidate.key }))
            .children(candidate.label),
        ),
      ),
    h.div
      .attr('id', UsageUrl.scopedId(model.scope, 'usage-cache-panel'))
      .attr('role', 'tabpanel')
      .attr('aria-labelledby', tabId(group.key))
      .children(
        rows.length === 0
          ? h.p.class(panelClasses.note).children('No cached call in this window.')
          : h.div.class(styles.scroll).children(
              h.table
                .attr('id', 'usage-cache-table')
                .class(styles.table)
                .children(
                  h.thead(
                    h.tr.children(
                      head(group.label, { number: false }),
                      head('Requests', { wide: true }),
                      head('Prompt', { wide: true }),
                      head('Cache read'),
                      head('Cache write', { wide: true }),
                      head('Cache hit'),
                    ),
                  ),
                  h.tbody(
                    rows.map(row =>
                      h.tr
                        .key(row.key ?? '(none)')
                        .attr('data-part', 'usage-cache-row')
                        .attr('data-group', group.key)
                        .attr('data-key', row.key ?? '')
                        .children(
                          h.td
                            .class(styles.td, styles.nameCell)
                            .children(group.dimension === undefined ? (row.key ?? '–') : UsageParts.named(h, group.dimension, row.key)),
                          cell(UsageFormat.count(row.calls), true),
                          cell(UsageFormat.tokens(row.inputTokens), true),
                          cell(UsageFormat.tokens(row.cachedTokens)),
                          cell(UsageFormat.tokens(row.cacheWriteTokens), true),
                          cell(UsageFormat.percent(row.cachedTokens, row.inputTokens)),
                        ),
                    ),
                  ),
                ),
            ),
      ),
  )
}

/** What each cause means, in the reader's words; `Not classified` closes the list whatever its size. */
const missCauses = [
  ['newText', 'New text', 'Messages, tool results and files'],
  ['compaction', 'After compaction', 'Shortened prompt, written again'],
  ['expired', 'Cache expired', 'Paused longer than the cache lasts'],
  ['rewritten', 'Prompt changed', 'Different tools or instructions'],
  ['firstCall', 'First request', 'Start of a session'],
  ['switched', 'Account or model switched', 'Each has its own cache'],
] as const

const points = (part: number, whole: number) => (whole === 0 ? 0 : (part / whole) * 100)

const pointsText = (value: number) => (value > 0 && value < 0.05 ? '<0.1%' : `${value.toFixed(1)}%`)

/** The prompt tokens the cache did not serve, by cause, against the previous period: a lower cache hit names its reason. */
const cacheMissesCard = (h: Html.H<UsageMsg>, dashboard: UsageDashboard) => {
  const { current, previous } = dashboard.cacheMisses
  const input = dashboard.totals.inputTokens
  const before = dashboard.previous.inputTokens
  const missedBefore = Math.max(0, before - dashboard.previous.cachedTokens)
  // Most of the previous period named no cause: its causes are unknown, not zero.
  const comparable = before > 0 && previous.unclassified * 2 <= missedBefore
  const missedShare = points(Math.max(0, input - dashboard.totals.cachedTokens), input)
  const rows = [
    ...missCauses.filter(([cause]) => current[cause] > 0 || previous[cause] > 0).toSorted(([left], [right]) => current[right] - current[left]),
    ...(current.unclassified > 0 ? [['unclassified', 'Not classified', 'Subagents and agents that report only totals'] as const] : []),
  ]
  const head = (label: string, options: { readonly number?: boolean; readonly wide?: boolean } = {}) =>
    h.th
      .attr('scope', 'col')
      .class(styles.th, options.number === false ? '' : styles.thNumber, options.wide === true ? styles.wide : '')
      .children(label)
  const movedText = (moved: number) => (Math.abs(moved) < 0.05 ? '→ 0.0 pt' : `${moved > 0 ? '↑' : '↓'} ${Math.abs(moved).toFixed(1)} pt`)
  const change = (cause: (typeof rows)[number][0]) => {
    if (!comparable) return '–'
    const moved = points(current[cause], input) - points(previous[cause], before)
    // More unnamed misses is a gap in the reports, neither better nor worse.
    if (Math.abs(moved) < 0.05 || cause === 'unclassified') return movedText(moved)
    return h.span.class(moved > 0 ? styles.up : styles.down).children(movedText(moved))
  }
  return UsageParts.card(
    h,
    {
      id: 'usage-cache-misses',
      title: 'Cache misses',
      note: `${pointsText(missedShare)} of input tokens not read from the cache${before > 0 ? ` · ${movedText(missedShare - points(missedBefore, before))} since the previous period` : ''}`,
    },
    rows.length === 0
      ? h.p.class(panelClasses.note).children('No cache miss in this window.')
      : h.div.class(styles.scroll).children(
          h.table
            .attr('id', 'usage-cache-misses-table')
            .class(styles.table)
            .children(
              h.thead(h.tr.children(head('Cause', { number: false }), head('Tokens', { wide: true }), head('Of input'), head('Change'))),
              h.tbody(
                rows.map(([cause, label, meaning]) =>
                  h.tr
                    .key(cause)
                    .attr('data-part', 'usage-cache-miss')
                    .attr('data-cause', cause)
                    .children(
                      h.td
                        .class(styles.td, styles.causeCell)
                        .children(h.span.class(styles.threadName).children(h.span.children(label), h.span.class(styles.causeMeaning).children(meaning))),
                      h.td.class(styles.td, UsageParts.partStyles.number, styles.wide).children(UsageFormat.tokens(current[cause])),
                      h.td.class(styles.td, UsageParts.partStyles.number).children(pointsText(points(current[cause], input))),
                      h.td.class(styles.td, UsageParts.partStyles.number).children(change(cause)),
                    ),
                ),
              ),
            ),
        ),
  )
}

/** Monday first: the weekday header starts on the day a week bar starts on. */
const weekdayIndex = (at: number) => (new Date(at).getDay() + 6) % 7
const monday = new Date(2024, 0, 1).getTime()
const weekdays = Array.from({ length: 7 }, (_, index) => UsageFormat.weekdayLabel(monday + index * 86_400_000))

const calendarCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const values = dashboard.days.map(cell => UsageParts.metricValue(model.metric, cell))
  const largest = Math.max(0, ...values)
  const format = UsageParts.metricFormat(model.metric)
  return UsageParts.card(
    h,
    { id: 'usage-calendar', title: 'Daily calendar', note: `${UsageParts.metricLabels[model.metric]} per day` },
    UsageCharts.calendar(h, {
      id: 'usage-calendar-grid',
      weekdays,
      days: dashboard.days.map((cell, index) => ({
        start: cell.start,
        day: String(new Date(cell.start).getDate()),
        weekday: weekdayIndex(cell.start),
        heat: largest === 0 ? 0 : (values[index] ?? 0) / largest,
        title: `${UsageFormat.dayTitle(cell.start)}: ${format(values[index] ?? 0)} · ${UsageFormat.count(cell.requests)} requests`,
      })),
    }),
  )
}

const tokenTones = [UsageCharts.toneOf(0), UsageCharts.toneOf(1), UsageCharts.toneOf(2), UsageCharts.toneOf(3)] as const

const chartsCards = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const columns = UsageFormat.bucketLabels(dashboard.buckets, dashboard.grain)
  const buckets = dashboard.buckets
  const timedSince = dashboard.latenciesUncountedBefore
  return [
    UsageParts.card(
      h,
      { id: 'usage-tokens', title: 'Tokens', note: 'Input, cache reads, cache writes and output' },
      UsageCharts.barChart(h, {
        id: 'usage-tokens-chart',
        label: 'Tokens by type over time',
        columns,
        format: UsageFormat.tokens,
        stacks: [
          { key: 'input', label: 'Input', tone: tokenTones[0], values: buckets.map(bucket => bucket.uncachedTokens) },
          { key: 'cache-read', label: 'Cache read', tone: tokenTones[1], values: buckets.map(bucket => bucket.cachedTokens) },
          { key: 'cache-write', label: 'Cache write', tone: tokenTones[2], values: buckets.map(bucket => bucket.cacheWriteTokens) },
          { key: 'output', label: 'Output', tone: tokenTones[3], values: buckets.map(bucket => bucket.outputTokens) },
        ],
      }),
    ),
    UsageParts.card(
      h,
      { id: 'usage-cache', title: 'Cache hit ratio', note: `${cacheHit(dashboard.totals)} of input tokens read from the cache` },
      UsageCharts.lineChart(h, {
        id: 'usage-cache-chart',
        label: 'Cache hit ratio over time',
        columns,
        max: 100,
        format: value => `${Math.round(value)}%`,
        lines: [
          {
            key: 'hit',
            label: 'Cache hit',
            tone: UsageCharts.toneOf(1),
            values: buckets.map(bucket => {
              const input = bucket.uncachedTokens + bucket.cachedTokens + bucket.cacheWriteTokens
              return input === 0 ? null : (bucket.cachedTokens / input) * 100
            }),
          },
        ],
      }),
    ),
    UsageParts.card(
      h,
      {
        id: 'usage-requests-chart-card',
        title: 'Requests and failures',
        note: `${UsageFormat.count(dashboard.totals.failures)} failed of ${UsageFormat.count(dashboard.totals.requests)}`,
      },
      UsageCharts.barChart(h, {
        id: 'usage-requests-chart',
        label: 'Requests and failures over time',
        columns,
        format: UsageFormat.count,
        stacks: [
          { key: 'ok', label: 'Answered', tone: UsageCharts.toneOf(0), values: buckets.map(bucket => bucket.requests - bucket.failures) },
          { key: 'failed', label: 'Failed', tone: styles.failed, values: buckets.map(bucket => bucket.failures) },
        ],
      }),
    ),
    UsageParts.card(
      h,
      {
        id: 'usage-latency',
        title: 'Latency percentiles',
        note: `Time to first token and duration, answered calls${timedSince === undefined ? '' : ` of the ${UsageFormat.lastDays(timedSince, model.now)}`}`,
      },
      UsageCharts.lineChart(h, {
        id: 'usage-latency-chart',
        label: 'Latency percentiles over time',
        columns,
        format: UsageFormat.duration,
        lines: [
          { key: 'ttft-p50', label: 'TTFT p50', tone: UsageCharts.toneOf(0), values: buckets.map(bucket => bucket.ttftP50) },
          { key: 'ttft-p90', label: 'TTFT p90', tone: UsageCharts.toneOf(1), values: buckets.map(bucket => bucket.ttftP90) },
          { key: 'duration-p50', label: 'Duration p50', tone: UsageCharts.toneOf(2), values: buckets.map(bucket => bucket.durationP50) },
          { key: 'duration-p90', label: 'Duration p90', tone: UsageCharts.toneOf(3), values: buckets.map(bucket => bucket.durationP90) },
        ],
      }),
    ),
  ]
}

const topThreadsCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) =>
  UsageParts.card(
    h,
    { id: 'usage-top-threads', title: 'Top threads by cost', ...uncountedNote(dashboard) },
    dashboard.topThreads.length === 0
      ? h.p
          .class(panelClasses.note)
          .children(dashboard.threadsUncountedBefore === undefined ? 'No call ran in a thread in this window.' : 'No thread to list yet.')
      : h.ol
          .class(styles.threads)
          .attr('data-list', '')
          .children(
            dashboard.topThreads.map(thread => {
              const title = UsageParts.threadName(model, thread.thread)
              return h.li
                .key(thread.thread)
                .attr('data-part', 'usage-top-thread')
                .class(styles.thread)
                .children(
                  Link.on(h.button.attr('type', 'button').attr('data-usage-thread', '').attr('data-list-row', '').class(UsageParts.partStyles.link), {
                    as: 'button',
                    activate: intent => UsageMessage.OpenedThread({ threadId: thread.thread, title, intent }),
                  }).children(
                    h.span
                      .class(styles.threadName)
                      .children(
                        h.span.class(styles.threadTitle).children(title),
                        thread.project !== null && h.span.class(styles.threadMeta).children(UsageParts.nameOf('project', thread.project)),
                      ),
                  ),
                  h.span
                    .class(UsageParts.partStyles.number, UsageParts.partStyles.muted)
                    .children(h.strong.children(UsageFormat.money(thread.costMicros)), ` · ${UsageFormat.count(thread.requests)} req`),
                )
            }),
          ),
  )

// A full track is always three plans. Even 10× fills only this row and keeps its actual number.
const fullTrack = 3
const subscriptionRow = (h: Html.H<UsageMsg>, model: UsageModel, row: SubscriptionEstimates['rows'][number], prices: string) => {
  const { plan, planMicros, apiMicros, timesPlan, unpricedModels, account } = row
  const name = model.accountNames.find(entry => entry.id === account)?.name ?? account
  const rate = plan?.currency === 'USD' ? 1 : plan?.usdPerUnit
  const noPlan = row.source.kind === 'choice' ? 'Choose your Max plan' : 'Add plan price'
  const action = plan === null ? noPlan : rate === undefined ? `Add ${plan.currency} rate` : null
  const missing = unpricedModels.length
  const api = apiMicros === null ? 'API price unknown' : `${missing ? '≥ ' : ''}${UsageFormat.money(apiMicros)} API`
  const amounts = [api]
  if (plan !== null && planMicros !== null) amounts.push(`${UsageFormat.priceIn(planMicros / 1_000_000, plan.currency)} plan`)
  if (missing) amounts.push(`${missing} model${missing === 1 ? '' : 's'} unpriced`)
  const detail = amounts.join(' · ')
  const multiple = timesPlan === null ? '?' : `${missing ? '≥' : ''}${timesPlan.toFixed(1)}×`
  const { source } = row
  const facts: string[] = []
  if (source.kind === 'choice') facts.push('Choose your Max plan. Change it later in Settings.')
  else if (source.kind === 'unknown') facts.push(source.reason)
  else if (plan !== null) {
    const monthly = UsageFormat.priceIn(plan.amount, plan.currency)
    if (source.kind === 'official') facts.push(`${monthly} a month, official US price of ${UsageFormat.utcDay(Date.parse(source.read))}, without tax.`)
    else {
      const conversion = plan.currency !== 'USD' && rate !== undefined ? ` (1 ${plan.currency} = ${UsageFormat.priceIn(rate, 'USD')})` : ''
      facts.push(`Your price of ${monthly} a month${conversion}.`)
    }
  }
  if (apiMicros !== null && planMicros !== null && rate !== undefined) {
    const difference = apiMicros - Math.round(planMicros * rate)
    const dollars = UsageFormat.money(Math.abs(difference))
    if (missing && difference < 0) facts.push('Full difference unknown.')
    else facts.push(difference === 0 && !missing ? 'Costs match.' : `${missing ? 'At least ' : ''}${dollars} ${difference >= 0 ? 'above' : 'below'} the plan.`)
  }
  const tip = facts.join(' ')
  if (source.kind === 'official') facts.push('Excludes annual billing and discounts.')
  if (missing) facts.push(`No API price for ${unpricedModels.join(', ')}.`)
  facts.push(prices)
  return h.div
    .key(account)
    .attr('role', 'group')
    .attr('tabindex', '0')
    .attr('data-part', 'usage-subscription')
    .attr('data-account', account)
    .attr('data-meter', timesPlan === null ? undefined : '')
    .attr('data-tip', tip)
    .attr('aria-label', `${name}. ${detail}. ${action ?? (timesPlan === null ? 'Comparison unknown' : multiple + ' the plan')}. ${facts.join(' ')}`)
    .class(styles.estimate)
    .children(
      h.div
        .class(styles.tile)
        .children(
          h.span
            .class(styles.account)
            .children(
              UsageParts.markOf(h, 'account', name) ?? UsageParts.markOf(h, 'account', account),
              h.span.class(UsageParts.partStyles.nameText).children(name),
            ),
          h.span.class(styles.causeMeaning).children(detail),
        ),
      timesPlan !== null &&
        h.span
          .class(styles.meter)
          .attr('aria-hidden', 'true')
          .children(
            h.span.class(UsageCharts.track).children(
              h.span
                .class(styles.fill)
                .attr('data-below', timesPlan < 1 ? '' : undefined)
                .style({ width: `${Math.min(timesPlan / fullTrack, 1) * 100}%` }),
            ),
            h.span.class(styles.tick, styles.reference).style({ left: `${100 / fullTrack}%` }),
          ),
      source.kind === 'choice'
        ? h.div.class(styles.choices).children(
            source.choices.map(({ multiple, usd }) =>
              h.button
                .key(String(multiple))
                .attr('type', 'button')
                .attr('data-usage-plan-prices', '')
                .class(UsageParts.partStyles.link, styles.estimateAction)
                .on('click', UsageMessage.ChosePlan({ account, amount: usd }))
                .children(`${multiple}× · $${usd}`),
            ),
          )
        : action === null
          ? h.span.class(styles.tileValue, UsageParts.partStyles.number).children(multiple)
          : h.button
              .attr('type', 'button')
              .attr('data-usage-plan-prices', '')
              .class(UsageParts.partStyles.link, styles.estimateAction)
              .on('click', UsageMessage.ClickedPlanPrices())
              .children(action),
    )
}

const subscriptionsCard = (h: Html.H<UsageMsg>, model: UsageModel, { pricedAt, rows }: SubscriptionEstimates, dates: string) => {
  const prices = pricedAt === null ? 'No public API price was read yet.' : `API prices from ${UsageFormat.utcDay(pricedAt)}.`
  return UsageParts.card(
    h,
    {
      id: 'usage-subscriptions',
      title: 'Subscription estimates',
      note: `API cost vs. plan cost · ${dates}`,
      control: rows.some(row => row.timesPlan !== null)
        ? h.span.class(styles.legend).children(h.span.class(styles.tick), `1× plan · ${fullTrack}× full`)
        : null,
    },
    h.div.children(rows.map(row => subscriptionRow(h, model, row, prices))),
  )
}

export const overview = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const [tokensCard, cacheCard, requestsCard, latencyCard] = chartsCards(h, model, dashboard)
  return h.div
    .attr('id', 'usage-overview')
    .class(styles.root)
    .children(
      totalsCard(h, model, dashboard),
      dashboard.subscriptions !== undefined && subscriptionsCard(h, model, dashboard.subscriptions, UsageFormat.windowLabel(dashboard.from, dashboard.to)),
      overTimeCard(h, model, dashboard),
      model.history !== null && model.history.readings !== null && quotaCard(h, dashboard, model.history),
      whereCard(h, model, dashboard),
      tableCard(h, model, dashboard),
      cacheHitCard(h, model, dashboard),
      cacheMissesCard(h, dashboard),
      h.div.class(UsageParts.partStyles.twoUp).children(calendarCard(h, model, dashboard), tokensCard ?? null),
      h.div.class(UsageParts.partStyles.twoUp).children(cacheCard ?? null, requestsCard ?? null),
      h.div.class(UsageParts.partStyles.twoUp).children(latencyCard ?? null, topThreadsCard(h, model, dashboard)),
    )
}
