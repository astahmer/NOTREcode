import { Component, Subscription } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { runsWatchLifecycle } from '@notrecode/runs/contracts'
import { Option, Schema, Stream } from 'effect'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { Link } from '@notrecode/web-plugin/link'
import { tabStrip } from '@notrecode/web-plugin/tab-strip'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import {
  defaultFilters,
  LoadDashboard,
  LoadForecast,
  LoadQuota,
  LoadRequests,
  LoadRuns,
  LoadSkills,
  LoadTools,
  openingSorts,
  ReadInstance,
  type RequestFilters,
  SeedDays,
  type UsageFilters,
  UsageMessage,
  type UsageModel,
  type UsageMsg,
  UsageShape,
  UsageShowChoice,
  type UsageSortTable,
  type UsageSorts,
  type UsageTab,
  UsageUrl,
  usageReloads,
  usageUrl,
} from './usage-model.ts'
import { quotaColumns, requestsColumns, skillsColumns, toolsColumns } from './usage-columns.ts'
import { overview, runsCard } from './usage-overview.ts'
import { UsageSort } from './usage-sort.ts'
import { quotaForecastView } from './usage-forecast.ts'
import { UsageTabs } from './usage-tabs.ts'
import { usageShowEvent } from '../ui-metadata.ts'

/**
 * Usage, the usage plugin's panel kind and Settings section (`ui-metadata.ts`), after dshfiles' Usage page (owner round
 * 28, `plugins/usage/README.md`): Overview, Quota, Requests and Tools under one filter bar whose range,
 * grain, group and purpose live in the URL. Every figure is one operation's answer (`usage.dashboard`,
 * `usage.requests`, `analytics.operations`, `accounts.list`); the view only lays them out.
 */

export {
  LoadDashboard,
  LoadForecast,
  LoadQuota,
  LoadRequests,
  LoadRuns,
  LoadSkills,
  LoadTools,
  ReadInstance,
  SeedDays,
  UsageMessage,
  UsageUrl,
  usageUrl,
} from './usage-model.ts'

/** What the island tells the page: a thread row opens the thread, the empty state starts one (`RunCommand`). */
export const UsageEvents = IslandEvents

const ShowDetail = Schema.Struct({ panel: Schema.String, choice: UsageShowChoice })

/** `page.usage.show`'s page event: each Usage page hears it, and the one in the named panel acts. */
const heard = HtmlSubscription.onCustomEvent(usageShowEvent, ({ detail }) =>
  Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(ShowDetail)(detail), decoded => UsageMessage.Heard(decoded))),
)

const UsageDef = Html.component({ name: 'Usage', model: UsageShape, message: UsageMessage, events: UsageEvents })

/** Whether this instance holds the thread titles its rows name: once read, a usage reload does not read them again. */
const hasTitles = (model: UsageModel) => Object.keys(model.titles).length > 0

/** The reads a tab needs for its filters; Quota's accounts read the dashboard too, for each one's spend in the window. */
const loadsOf = (tab: UsageTab, filters: UsageFilters, requests: RequestFilters, withTitles = true) => {
  const dashboard = LoadDashboard.make({ key: UsageUrl.dashboardKey(filters), filters, withTitles })
  if (tab === 'overview') return [dashboard, LoadRuns.make({ key: UsageUrl.dashboardKey(filters), filters })]
  if (tab === 'quota') return filters.quotaView === 'accounts' ? [LoadQuota.make({}), dashboard] : [LoadForecast.make({})]
  if (tab === 'requests') return [LoadRequests.make({ key: UsageUrl.requestsKey(filters, requests, 0), filters, requests, offset: 0, withTitles })]
  if (tab === 'skills') return [LoadSkills.make({ key: UsageUrl.toolsKey(filters), filters })]
  return [LoadTools.make({ key: UsageUrl.toolsKey(filters), filters })]
}

/** The model's fields a change of tab or filters resets: the reads in flight are the ones `loadsOf` starts. */
const pending = (tab: UsageTab, filters: UsageFilters, requests: RequestFilters) => ({
  tab,
  filters,
  spanAmount: null,
  requestFilters: requests,
  dashboardKey: UsageUrl.dashboardKey(filters),
  dashboardLoading: tab === 'overview' || (tab === 'quota' && filters.quotaView === 'accounts'),
  dashboardError: '',
  runStats: null,
  runsLoading: tab === 'overview',
  cache: null,
  history: null,
  requestsKey: UsageUrl.requestsKey(filters, requests, 0),
  requestsLoading: tab === 'requests',
  requestsError: '',
  toolsKey: UsageUrl.toolsKey(filters),
  toolsLoading: tab === 'tools',
  toolsError: '',
  skillsLoading: tab === 'skills',
  skillsError: '',
  quotaLoading: tab === 'quota' && filters.quotaView === 'accounts',
  quotaError: '',
  forecastLoading: tab === 'quota' && filters.quotaView !== 'accounts',
  forecastError: '',
})

/** A change of tab: the URL names it, and the tab's reads start. */
const toTab = (model: UsageModel, tab: UsageTab) => ({
  fields: pending(tab, model.filters, model.requestFilters),
  loads: [
    UsageUrl.save({ tab, filters: model.filters, requests: model.requestFilters, sorts: UsageUrl.sortsOf(model), mode: 'push' }),
    ...loadsOf(tab, model.filters, model.requestFilters, !hasTitles(model)),
  ],
})

/** The window each period chord of `page.usage.show` picks. */
const periodRanges = { day: 'today', week: '7d', month: '30d', quarter: '90d' } as const

/** A new filter set: written to the URL; the fields to reset and the reads the tab on screen starts again. */
const refilter = (options: {
  readonly model: UsageModel
  readonly filters: UsageFilters
  readonly requests: RequestFilters
  readonly mode?: 'push' | 'replace'
}) => {
  // The write runs before the reads: an update's Commands start in order (PanelUrl.save).
  const save = UsageUrl.save({
    tab: options.model.tab,
    filters: options.filters,
    requests: options.requests,
    sorts: UsageUrl.sortsOf(options.model),
    mode: options.mode ?? 'push',
  })
  return {
    fields: pending(options.model.tab, options.filters, options.requests),
    loads: [save, ...loadsOf(options.model.tab, options.filters, options.requests, !hasTitles(options.model))],
  }
}

/** A change of window. Custom opens on the span the preset on screen covers: no clock is read, so no day can be the epoch's. */
const toRange = (model: UsageModel, range: UsageFilters['range']) => {
  const current = model.filters
  const seeded = range === 'custom' && current.range !== 'custom' && current.last === '' && (current.from === '' || current.to === '')
  const filters: UsageFilters = seeded ? { ...current, range, last: UsageUrl.presetSpans[current.range] } : { ...current, range }

  return refilter({ model, filters, requests: model.requestFilters })
}

/** The model fields one table's order lives in. */
const sortFieldOf = { requests: 'requestsSort', tools: 'toolsSort', skills: 'skillsSort', quota: 'quotaSort' } as const

/** The columns a table declares: every header and every order is read from the same list. */
const sortColumnsOf = (table: UsageSortTable) => {
  if (table === 'requests') return requestsColumns
  if (table === 'tools') return toolsColumns
  if (table === 'skills') return skillsColumns
  return quotaColumns
}

/** The three orders with `table`'s turned to `column`, in the shape the address bar carries them. */
const sortsAfter = (
  model: UsageModel,
  options: { readonly table: UsageSortTable; readonly sort: { readonly column: string; readonly direction: 'asc' | 'desc' } },
): UsageSorts => {
  const sorts = UsageUrl.sortsOf(model)
  if (options.table === 'requests') return { ...sorts, requests: options.sort }
  if (options.table === 'tools') return { ...sorts, tools: options.sort }
  if (options.table === 'skills') return { ...sorts, skills: options.sort }
  return { ...sorts, quota: options.sort }
}

const tabLabels = { overview: 'Overview', quota: 'Quota', requests: 'Requests', tools: 'Tools', skills: 'Skills' } as const satisfies Readonly<
  Record<UsageTab, string>
>

const styles = {
  /** The page is a query container: a narrow dock draws the phone layout of the charts at any viewport width. */
  root: css.class({ containerType: 'inline-size', containerName: 'usage' }),
}

const tabRow = (h: Html.H<UsageMsg>, model: UsageModel) =>
  h.div
    .attr('role', 'tablist')
    .attr('aria-label', 'Usage tabs')
    .class(tabStrip.list)
    .children(
      (['overview', 'quota', 'requests', 'tools', 'skills'] as const).map(tab =>
        h.button
          .key(tab)
          .attr('type', 'button')
          .attr('role', 'tab')
          .attr('id', UsageUrl.scopedId(model.scope, `usage-tab-${tab}`))
          .attr('aria-selected', String(model.tab === tab))
          .attr('aria-controls', UsageUrl.scopedId(model.scope, 'usage-body'))
          .class(tabStrip.tab)
          .on('click', UsageMessage.ChoseTab({ tab }))
          .children(tabLabels[tab]),
      ),
    )

const failure = (h: Html.H<UsageMsg>, message: string) =>
  PanelParts.error(h, {
    id: 'usage-error',
    message,
    recovery: 'Check the connection to the server, then retry.',
    action: { label: 'Retry', onPress: UsageMessage.Retried() },
  })

const loading = (h: Html.H<UsageMsg>) => PanelParts.loading(h, { label: 'Reading usage', rows: 4, marker: 'data-usage-loading' })

const overviewBody = (h: Html.H<UsageMsg>, model: UsageModel) => {
  if (model.dashboardError !== '') return failure(h, model.dashboardError)
  if (model.dashboard === null) return loading(h)
  if (model.dashboard.totals.requests === 0 && model.dashboard.previous.requests === 0)
    return h.div
      .attr('id', 'usage-empty')
      .children(
        runsCard(h, model),
        PanelParts.empty(h, { title: 'No model call in this window', text: 'A model call records its tokens, cost and timing here.' }),
        h.button
          .attr('type', 'button')
          .attr('id', 'usage-start-thread')
          .class(buttonClasses.primarySm)
          .on('click', UsageMessage.ClickedStartThread())
          .children('Start a thread'),
      )
  return overview(h, model, model.dashboard)
}

const body = (h: Html.H<UsageMsg>, model: UsageModel) => {
  if (model.tab === 'overview') return overviewBody(h, model)
  if (model.tab === 'requests') {
    if (model.requestsError !== '') return failure(h, model.requestsError)
    return model.requests === null ? loading(h) : UsageTabs.requestsTab(h, model, model.requests)
  }
  if (model.tab === 'tools') {
    if (model.toolsError !== '') return failure(h, model.toolsError)
    if (model.toolsUnavailable)
      return PanelParts.empty(h, {
        marker: 'data-usage-tools-off',
        title: 'Tools needs tracing',
        text: 'Enable the tracing plugin in Settings › Plugins: it times every operation and tool call, and this tab lists them.',
      })
    return model.tools === null ? loading(h) : UsageTabs.toolsTab(h, model, model.tools)
  }
  if (model.tab === 'skills') {
    if (model.skillsError !== '') return failure(h, model.skillsError)
    if (model.skillsUnavailable)
      return PanelParts.empty(h, {
        marker: 'data-usage-skills-off',
        title: 'Skills needs tracing',
        text: 'Enable the tracing plugin in Settings › Plugins: it counts every skill load, and this tab lists them.',
      })
    return model.skills === null ? loading(h) : UsageTabs.skillsTab(h, model, model.skills)
  }
  if (model.filters.quotaView !== 'accounts') {
    if (model.forecastError !== '') return failure(h, model.forecastError)
    return model.forecast === null ? loading(h) : quotaForecastView(h, model.forecast)
  }
  if (model.quotaError !== '') return failure(h, model.quotaError)
  return model.quota === null ? loading(h) : UsageTabs.quotaTab(h, model, model.quota, model.dashboard)
}

export const UsageNoDeps = UsageDef.make({
  // A link names the tab and the filters: the page reads exactly those, then asks.
  init: $ =>
    $.set({
      scope: '',
      ...pending('overview', defaultFilters, { outcome: '', search: '' }),
      metric: 'cost',
      share: 'model',
      cacheGroup: 'model',
      moreNumbers: false,
      breakdown: false,
      dashboard: null,
      cache: null,
      requests: null,
      requestsTotal: 0,
      requestsUncountedBefore: null,
      outcomes: { succeeded: 0, failed: 0, aborted: 0 },
      tools: null,
      toolsUnavailable: false,
      skills: null,
      skillsUnavailable: false,
      quota: null,
      forecast: null,
      accountNames: [],
      titles: {},
      now: 0,
      ...openingSorts,
    }).run(ReadInstance.make({})),
  update: {
    // The URL is read once the panel is known: the account it was opened on fills in when the URL names none.
    Placed: ($, { scope, account }) =>
      $.evolve({ scope }).run(
        usageUrl.load(values => {
          const view = UsageUrl.viewOf(values, account)
          return values.account === '' && view.filters.account !== '' ? UsageMessage.Opened({ ...view, linked: true }) : UsageMessage.Opened(view)
        }),
      ),
    TurnFinished: $ => $.run(...loadsOf($.model.tab, $.model.filters, $.model.requestFilters, !hasTitles($.model))),
    Retried: $ =>
      $.evolve(pending($.model.tab, $.model.filters, $.model.requestFilters)).run(
        ...loadsOf($.model.tab, $.model.filters, $.model.requestFilters, !hasTitles($.model)),
      ),
    Opened: ($, { tab, filters, requests, sorts, linked }) =>
      $.evolve({
        ...pending(tab, filters, requests),
        requestsSort: sorts.requests,
        toolsSort: sorts.tools,
        skillsSort: sorts.skills,
        quotaSort: sorts.quota,
      }).run(
        // An account the panel was opened on goes in the address bar, so the view on screen is the one a copied link opens.
        ...(linked === true ? [UsageUrl.save({ tab, filters, requests, sorts, mode: 'replace' })] : []),
        ...loadsOf(tab, filters, requests, !hasTitles($.model)),
      ),
    UrlState: ($, { tab, filters, requests, sorts }) => {
      // The orders are drawn from the model, never read: a Back or Forward that only turns a table redraws it.
      const orders = { requestsSort: sorts.requests, toolsSort: sorts.tools, skillsSort: sorts.skills, quotaSort: sorts.quota }
      return tab === $.model.tab &&
        filters.quotaView === $.model.filters.quotaView &&
        UsageUrl.dashboardKey(filters) === UsageUrl.dashboardKey($.model.filters) &&
        UsageUrl.requestsKey(filters, requests, 0) === UsageUrl.requestsKey($.model.filters, $.model.requestFilters, 0)
        ? $.evolve(orders)
        : $.evolve({ ...pending(tab, filters, requests), ...orders }).run(...loadsOf(tab, filters, requests, !hasTitles($.model)))
    },
    ChoseTab: ($, { tab }) => {
      const change = toTab($.model, tab)

      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseSort: ($, { table, column }) => {
      const sort = UsageSort.toggled({ sort: $.model[sortFieldOf[table]], columns: sortColumnsOf(table), column })
      // A column this table does not draw keeps the order it has: a hand-edited link never blanks a table.
      if (sort === null) return $
      const sorts = sortsAfter($.model, { table, sort })
      const write = UsageUrl.save({ tab: $.model.tab, filters: $.model.filters, requests: $.model.requestFilters, sorts, mode: 'push' })
      if (table === 'requests') return $.evolve({ requestsSort: sort }).run(write)
      if (table === 'tools') return $.evolve({ toolsSort: sort }).run(write)
      if (table === 'skills') return $.evolve({ skillsSort: sort }).run(write)
      return $.evolve({ quotaSort: sort }).run(write)
    },
    ChoseRange: ($, { range }) => {
      const change = toRange($.model, range)

      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseCustomKind: ($, { kind }) => {
      const current = $.model.filters
      if (kind === 'dates') return current.last === '' ? $ : $.run(SeedDays.make({ filters: current }))
      if (current.last !== '') return $
      // Two days chosen keep their length as a span; none chosen read as the last 7 days, as the window does.
      const window = UsageUrl.windowOf(current, 0)
      const days = current.from === '' || current.to === '' ? 7 : Math.min(9999, Math.max(1, Math.round((window.to - window.from) / 86_400_000)))
      const change = refilter({ model: $.model, filters: { ...current, last: `${days}d` }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseDays: ($, { from, to }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, last: '', from, to }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseDay: ($, { edge, value }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, last: '', [edge]: value }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    TypedSpanAmount: ($, { text }) => $.evolve({ spanAmount: text }),
    ChoseSpan: ($, { amount, unit }) => {
      const whole = Math.trunc(amount)
      if (!Number.isFinite(whole) || whole < 1 || whole > 9999) return $.evolve({ spanAmount: null })
      const change = refilter({ model: $.model, filters: { ...$.model.filters, last: `${whole}${unit}` }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseGrain: ($, { grain }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, grain }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseGroup: ($, { group }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, group }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChosePurpose: ($, { purpose }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, purpose }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseQuotaView: ($, { view }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, quotaView: view }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseAccount: ($, { account }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, account }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseOutcome: ($, { outcome }) => {
      const change = refilter({ model: $.model, filters: $.model.filters, requests: { ...$.model.requestFilters, outcome } })
      return $.evolve(change.fields).run(...change.loads)
    },
    TypedSearch: ($, { search }) => {
      const change = refilter({ model: $.model, filters: $.model.filters, requests: { ...$.model.requestFilters, search }, mode: 'replace' })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseMetric: ($, { metric }) => $.evolve({ metric }),
    // The t3code keymap's usage chords: c and t measure the overview, l shows the limits, the period chords pick a window.
    Heard: ($, { panel, choice }) => {
      if ($.model.scope !== '' && $.model.scope !== UsageUrl.scopeOf(panel)) return $
      if (choice === 'cost' || choice === 'tokens') {
        if ($.model.tab === 'overview') return $.evolve({ metric: choice })
        const change = toTab($.model, 'overview')

        return $.evolve({ ...change.fields, metric: choice }).run(...change.loads)
      }
      const change = choice === 'limits' ? toTab($.model, 'quota') : toRange($.model, periodRanges[choice])

      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseShare: ($, { share }) => $.evolve({ share }),
    ChoseCacheGroup: ($, { group }) => $.evolve({ cacheGroup: group }),
    ToggledMoreNumbers: $ => $.evolve({ moreNumbers: !$.model.moreNumbers }),
    ToggledBreakdown: $ => $.evolve({ breakdown: !$.model.breakdown }),
    ShowMoreRequests: $ => {
      const offset = $.model.requests?.length ?? 0
      const key = UsageUrl.requestsKey($.model.filters, $.model.requestFilters, offset)
      return $.evolve({ requestsKey: key, requestsLoading: true }).run(
        LoadRequests.make({ key, filters: $.model.filters, requests: $.model.requestFilters, offset, withTitles: !hasTitles($.model) }),
      )
    },
    OpenedThread: ($, { threadId, title, intent }) =>
      $.emit(UsageEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId, title } }, intent ?? 'current'))),
    ClickedStartThread: $ => $.emit(UsageEvents.RunCommand({ command: 'thread.new', input: {} })),
    ClickedOpenAccounts: $ => $.emit(UsageEvents.OpenPanel({ kind: 'ai-accounts', params: {} })),
    LoadedRuns: ($, { key, stats }) => (key === $.model.dashboardKey ? $.evolve({ runStats: stats, runsLoading: false }) : $),
    LoadedDashboard: ($, { key, dashboard, titles, now, cache, history, accounts }) =>
      key === $.model.dashboardKey
        ? $.evolve({
            dashboard,
            cache: cache ?? $.model.cache,
            history: history ?? null,
            accountNames: accounts ?? $.model.accountNames,
            titles: Object.keys(titles).length === 0 ? $.model.titles : titles,
            now,
            dashboardLoading: false,
            dashboardError: '',
          })
        : $,
    LoadedRequests: ($, { key, requests, total, uncountedBefore, outcomes, titles, append, now, accounts }) =>
      key === $.model.requestsKey
        ? $.evolve({
            requests: append ? [...($.model.requests ?? []), ...requests] : requests,
            requestsTotal: total,
            requestsUncountedBefore: uncountedBefore ?? null,
            accountNames: accounts ?? $.model.accountNames,
            outcomes,
            titles: Object.keys(titles).length === 0 ? $.model.titles : titles,
            now,
            requestsLoading: false,
            requestsError: '',
          })
        : $,
    LoadedTools: ($, { key, operations }) =>
      key === $.model.toolsKey ? $.evolve({ tools: operations, toolsLoading: false, toolsError: '', toolsUnavailable: false }) : $,
    ToolsUnavailable: ($, { key }) => (key === $.model.toolsKey ? $.evolve({ tools: [], toolsLoading: false, toolsError: '', toolsUnavailable: true }) : $),
    LoadedSkills: ($, { key, skills, now }) =>
      key === $.model.toolsKey ? $.evolve({ skills, now, skillsLoading: false, skillsError: '', skillsUnavailable: false }) : $,
    SkillsUnavailable: ($, { key }) =>
      key === $.model.toolsKey ? $.evolve({ skills: [], skillsLoading: false, skillsError: '', skillsUnavailable: true }) : $,
    LoadedForecast: ($, { forecast }) => $.evolve({ forecast, now: forecast.now, forecastLoading: false, forecastError: '' }),
    LoadedQuota: ($, { accounts }) => $.evolve({ quota: accounts, quotaLoading: false, quotaError: '' }),
    FailedLoad: ($, { part, key, message }) => {
      if (part === 'dashboard') return key === $.model.dashboardKey ? $.evolve({ dashboardLoading: false, dashboardError: message }) : $
      if (part === 'requests') return key === $.model.requestsKey ? $.evolve({ requestsLoading: false, requestsError: message }) : $
      if (part === 'tools') return key === $.model.toolsKey ? $.evolve({ toolsLoading: false, toolsError: message }) : $
      if (part === 'skills') return key === $.model.toolsKey ? $.evolve({ skillsLoading: false, skillsError: message }) : $
      if (part === 'forecast') return $.evolve({ forecastLoading: false, forecastError: message })
      return $.evolve({ quotaLoading: false, quotaError: message })
    },
  },
  subscriptions: () => [
    heard,
    // The filters live in the URL, so Back and Forward are the same choices again.
    Subscription.make('usageUrl', usageUrl.changes.pipe(Stream.map(values => UsageMessage.UrlState(UsageUrl.viewOf(values))))),
    Subscription.make(
      'turns',
      // A run that changed state (a turn finished) is what records usage: the page reads it again.
      usageReloads(changeEvents({ watch: [runsWatchLifecycle.id] })),
    ),
  ],
  view: (h, model) =>
    h.section
      .attr('id', 'usage')
      .attr('data-panel-page', '')
      .attr('data-tab', model.tab)
      .attr(
        'aria-busy',
        String(model.dashboardLoading || model.requestsLoading || model.toolsLoading || model.skillsLoading || model.quotaLoading || model.forecastLoading),
      )
      .class(panelClasses.page, styles.root)
      .children(
        PanelParts.header(h, { title: 'Usage', subtitle: 'Cost, tokens, requests and limits across models, accounts and projects.' }),
        tabRow(h, model),
        UsageTabs.filterBar(h, model),
        h.div
          .attr('id', UsageUrl.scopedId(model.scope, 'usage-body'))
          .attr('role', 'tabpanel')
          .attr('aria-labelledby', UsageUrl.scopedId(model.scope, `usage-tab-${model.tab}`))
          .children(body(h, model)),
      ),
})

/** Usage on Effect UI: its Commands read through the page's connection, provided by the island at mount. */
export const Usage = UsageNoDeps.pipe(
  Component.provide(LoadRuns.layer),
  Component.provide(LoadDashboard.layer),
  Component.provide(LoadRequests.layer),
  Component.provide(LoadTools.layer),
  Component.provide(LoadSkills.layer),
  Component.provide(LoadQuota.layer),
  Component.provide(LoadForecast.layer),
)

export default { component: Usage, events: UsageEvents } satisfies IslandModule
