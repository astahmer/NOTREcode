import { Command, UiSchema } from '@effect/ui'
import { threadsList } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, Schema, Stream, type Types } from 'effect'
import { IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelUrl, type PanelUrlValues } from '@notrecode/web-plugin/url-state'
import { UsageEntry } from '@notrecode/runtime-contracts/usage'
import { QuotaForecast, usageQuotaForecast } from '../usage-forecast-contracts.ts'
import {
  QuotaReading,
  QuotaRise,
  UsageDashboard,
  usageDashboard,
  usageRunStats,
  UsageDimension,
  UsageGrain,
  usageQuotaRises,
  usageRequests,
} from '../usage-contracts.ts'
import { TableSort } from './usage-sort.ts'

/**
 * The Usage page's state, URL and reads (dshfiles' Usage page, `plugins/usage/README.md`): four tabs,
 * a range preset or a custom window, the grain, the group and the purpose, all in the address bar, so a link opens the
 * same view. The reads are `usage.dashboard`, `usage.requests`, `analytics.operations` and `accounts.list`.
 */

export const UsageTab = Schema.Literals(['overview', 'quota', 'requests', 'tools', 'skills'])
export type UsageTab = typeof UsageTab.Type

/** The range presets, dshfiles' four, and `custom`: a span back from now (`last`) or its own two days. */
const UsageRange = Schema.Literals(['today', '7d', '30d', '90d', '1y', 'custom'])
type UsageRange = typeof UsageRange.Type

/** A day as the date input writes it: `2026-12-05`. */
const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

/** A custom span's units: minutes, hours, days, weeks, months, years. */
const SpanUnit = Schema.Literals(['m', 'h', 'd', 'w', 'mo', 'y'])
type SpanUnit = typeof SpanUnit.Type

/** A span back from now as the URL writes it: `10m`, `2h`, `6mo`. */
const Span = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,3}(?:m|h|d|w|mo|y)$/))

/** What the usage-over-time chart and the calendar measure. */
export const UsageMetric = Schema.Literals(['cost', 'tokens', 'requests'])

/** What `page.usage.show` asks for: the overview measuring cost or tokens, the limits (Quota tab), or a window. */
export const UsageShowChoice = Schema.Literals(['cost', 'tokens', 'limits', 'day', 'week', 'month', 'quarter'])
export type UsageMetric = typeof UsageMetric.Type

/** What "Where it went" splits the window by. */
export const UsageShareBy = Schema.Literals(['model', 'account', 'project', 'purpose'])
export type UsageShareBy = typeof UsageShareBy.Type
/** The cache hit card's tab: one group of its reads at a time. */
export const UsageCacheGroup = Schema.Literals(['model', 'account', 'harness'])
export type UsageCacheGroup = typeof UsageCacheGroup.Type

/** What the Quota tab shows: each account's windows, or when they run out and which account to use next. */
const QuotaView = Schema.Literals(['accounts', 'forecast'])

/** The filters every tab reads: the window, the grain, the group and the purpose. `''` is "not chosen". */
export const UsageFilters = Schema.Struct({
  range: UsageRange,
  /** A custom span back from now (`Span`); `''` reads the two days instead. */
  last: Schema.String,
  from: Schema.String,
  to: Schema.String,
  /** `''` picks the grain the range draws best: hours for today, days otherwise. */
  grain: Schema.Literals(['', 'hour', 'day', 'week', 'month']),
  group: UsageDimension,
  purpose: Schema.Literals(['', 'agent', 'compaction', 'summary', 'cache-warm', 'other']),
  /** The account the calls were billed to (`accounts.list`'s id). */
  account: Schema.String,
  quotaView: QuotaView,
})
export type UsageFilters = typeof UsageFilters.Type

/** The request log's own filters: the outcome chip and the search text. */
export const RequestFilters = Schema.Struct({ outcome: Schema.Literals(['', 'succeeded', 'failed', 'aborted']), search: Schema.String })
export type RequestFilters = typeof RequestFilters.Type

/** A table whose rows the panel orders: the request log, the traced operations, or the quota cards. */
export const UsageSortTable = Schema.Literals(['requests', 'tools', 'skills', 'quota'])
export type UsageSortTable = typeof UsageSortTable.Type

/** Each table's order: the column it sorts on, and the way. */
export const UsageSorts = Schema.Struct({ requests: TableSort, tools: TableSort, skills: TableSort, quota: TableSort })
export type UsageSorts = typeof UsageSorts.Type

export const defaultFilters: UsageFilters = {
  range: '7d',
  last: '',
  from: '',
  to: '',
  grain: '',
  group: 'model',
  purpose: '',
  account: '',
  quotaView: 'accounts',
}

/** The order each table opens with: the newest call first, the busiest operation first, the accounts A to Z. */
const defaultSorts: UsageSorts = {
  requests: { column: 'when', direction: 'desc' },
  tools: { column: 'calls', direction: 'desc' },
  skills: { column: 'loads', direction: 'desc' },
  quota: { column: 'name', direction: 'asc' },
}

/** `defaultSorts` in the shape the Model holds them: the three fields a page opens on. */
export const openingSorts = {
  requestsSort: defaultSorts.requests,
  toolsSort: defaultSorts.tools,
  skillsSort: defaultSorts.skills,
  quotaSort: defaultSorts.quota,
}

/**
 * The page's own URL state (`p.usage.*`, PanelUrl): a value this build cannot decode reads as its default and a default
 * is never written, so a bare link is the default view and each Usage panel keeps its own.
 */
export const usageUrl = PanelUrl.make({
  plugin: 'usage',
  fields: {
    tab: UsageTab,
    range: UsageRange,
    last: Schema.Union([Span, Schema.Literal('')]),
    from: Schema.Union([Day, Schema.Literal('')]),
    to: Schema.Union([Day, Schema.Literal('')]),
    grain: UsageFilters.fields.grain,
    group: UsageDimension,
    purpose: UsageFilters.fields.purpose,
    account: Schema.String,
    quotaView: QuotaView,
    outcome: RequestFilters.fields.outcome,
    q: Schema.String,
    requestsSort: TableSort,
    toolsSort: TableSort,
    skillsSort: TableSort,
    quotaSort: TableSort,
  },
  defaults: {
    tab: 'overview',
    ...defaultFilters,
    outcome: '',
    q: '',
    requestsSort: defaultSorts.requests,
    toolsSort: defaultSorts.tools,
    skillsSort: defaultSorts.skills,
    quotaSort: defaultSorts.quota,
  },
})

type UsageUrlValues = PanelUrlValues<typeof usageUrl.fields>

/**
 * The tab, filters, request filters and table orders one URL reading names; `linked` is the account the panel was
 * opened on (the AI accounts page's row), read when the URL names none.
 */
const viewOf = (values: UsageUrlValues, linked = '') => ({
  tab: values.tab,
  filters: {
    range: values.range,
    last: values.last,
    from: values.from,
    to: values.to,
    grain: values.grain,
    group: values.group,
    purpose: values.purpose,
    account: values.account === '' ? linked : values.account,
    quotaView: values.quotaView,
  },
  requests: { outcome: values.outcome, search: values.q.slice(0, 200) } satisfies RequestFilters,
  sorts: { requests: values.requestsSort, tools: values.toolsSort, skills: values.skillsSort, quota: values.quotaSort } satisfies UsageSorts,
})

/** The URL values one view names; a custom span, or else its two days, only while the range is custom. */
const valuesOf = (options: {
  readonly tab: UsageTab
  readonly filters: UsageFilters
  readonly requests: RequestFilters
  readonly sorts: UsageSorts
}): UsageUrlValues => ({
  tab: options.tab,
  range: options.filters.range,
  last: options.filters.range === 'custom' ? options.filters.last : '',
  from: options.filters.range === 'custom' && options.filters.last === '' ? options.filters.from : '',
  to: options.filters.range === 'custom' && options.filters.last === '' ? options.filters.to : '',
  grain: options.filters.grain,
  group: options.filters.group,
  purpose: options.filters.purpose,
  account: options.filters.account,
  quotaView: options.filters.quotaView,
  outcome: options.requests.outcome,
  q: options.requests.search,
  requestsSort: options.sorts.requests,
  toolsSort: options.sorts.tools,
  skillsSort: options.sorts.skills,
  quotaSort: options.sorts.quota,
})

/** The Command writing the view to the address bar. */
const save = (options: {
  readonly tab: UsageTab
  readonly filters: UsageFilters
  readonly requests: RequestFilters
  readonly sorts: UsageSorts
  readonly mode: 'push' | 'replace'
}) => usageUrl.save(valuesOf(options), options.mode)

/** The three orders a panel holds, in the shape the address bar and the view's messages carry them. */
const sortsOf = (model: Pick<UsageModel, 'requestsSort' | 'toolsSort' | 'skillsSort' | 'quotaSort'>): UsageSorts => ({
  requests: model.requestsSort,
  tools: model.toolsSort,
  skills: model.skillsSort,
  quota: model.quotaSort,
})

const day = 86_400_000

/** Midnight on the reader's clock, for the day holding `at`. */
const midnightOf = (at: number) => {
  const date = new Date(at)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

const parseDay = (value: string): number | undefined => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match === null) return undefined
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
}

/** `2026-12-05` for the reader's day holding `at`: what a date input shows. */
const dayValue = (at: number) => {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const presetDays = { today: 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365 } as const

/** The span Custom opens on for each preset, so picking Custom keeps the window on screen. */
const presetSpans = { today: '24h', '7d': '7d', '30d': '30d', '90d': '90d', '1y': '1y', custom: '7d' } as const

const spanPattern = /^([1-9]\d{0,3})(mo|m|h|d|w|y)$/

/** A span's amount and unit, or `undefined` for `''` or anything the URL could not have written. */
const spanOf = (last: string): { readonly amount: number; readonly unit: SpanUnit } | undefined => {
  const match = spanPattern.exec(last)
  if (match === null) return undefined
  const unit = match[2]
  return unit === 'm' || unit === 'h' || unit === 'd' || unit === 'w' || unit === 'mo' || unit === 'y' ? { amount: Number(match[1]), unit } : undefined
}

const unitMs = { m: 60_000, h: 3_600_000, d: day, w: 7 * day } as const

/** Where a span back from `now` starts: months and years on the calendar, the rest by their length. */
const spanStart = (span: { readonly amount: number; readonly unit: SpanUnit }, now: number) => {
  if (span.unit !== 'mo' && span.unit !== 'y') return now - span.amount * unitMs[span.unit]
  const date = new Date(now)
  date.setMonth(date.getMonth() - span.amount * (span.unit === 'y' ? 12 : 1))
  return date.getTime()
}

/**
 * The window a range covers on the reader's clock. A preset is whole days, today included, so each day bar is a full
 * day and the previous window (the same length before it) compares like with like. A custom span runs from that long
 * ago to now; custom days run from the first to the end of the last; a custom range naming neither reads as the last
 * 7 days. No window starts before the epoch: every read refuses a negative time.
 */
const windowOf = (filters: UsageFilters, now: number) => {
  const tomorrow = midnightOf(now) + day
  const clamped = (window: { readonly from: number; readonly to: number }) => ({ from: Math.max(0, window.from), to: Math.max(0, window.to) })
  if (filters.range !== 'custom') return clamped({ from: tomorrow - presetDays[filters.range] * day, to: tomorrow })
  const span = spanOf(filters.last)
  if (span !== undefined) return clamped({ from: spanStart(span, now), to: now })
  const from = parseDay(filters.from)
  const to = parseDay(filters.to)
  if (from !== undefined && to !== undefined) return clamped(from <= to ? { from, to: to + day } : { from: to, to: from + day })
  return clamped({ from: tomorrow - 7 * day, to: tomorrow })
}

/** A custom span of two days or less draws hours. */
const isShortSpan = (last: string) => {
  const span = spanOf(last)
  return span !== undefined && (span.unit === 'm' || (span.unit === 'h' && span.amount <= 48) || (span.unit === 'd' && span.amount <= 2))
}

/** The grain drawn: the chosen one, else hours for one day or a short span, and days for longer. */
const grainOf = (filters: UsageFilters): UsageGrain => {
  if (filters.grain !== '') return filters.grain
  return filters.range === 'today' || (filters.range === 'custom' && isShortSpan(filters.last)) ? 'hour' : 'day'
}

/** `analytics.operations`' answer, only what the Tools tab draws: the tracing plugin is reached by id, never imported. */
export const OperationRow = Schema.Struct({
  operationId: Schema.String,
  plugin: Schema.NullOr(Schema.String),
  calls: Schema.Number,
  failures: Schema.Number,
  /** Calls per caller kind (`agent`, `human`, `service`…); empty for an operation nobody called in the window. */
  callers: Schema.Record(Schema.String, Schema.Number),
  /** Calls per channel, busiest first, and who called by name; absent from a server that does not record them yet. */
  channels: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  topCallers: Schema.optionalKey(Schema.Array(Schema.Struct({ caller: Schema.String, via: Schema.NullOr(Schema.String), calls: Schema.Number }))),
  /** `null` once the window's spans are gone: the hourly totals keep counts, not durations. */
  p50Ms: Schema.NullOr(Schema.Number),
  p95Ms: Schema.NullOr(Schema.Number),
  /** Absent from a server that does not measure answers yet; `null` when none of the window's calls was measured. */
  bytesOut: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  p50Bytes: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  p95Bytes: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /** A stream, a subscription or a call that lasts as long as what it runs: its durations are not a wait. Absent from an older server. */
  openEnded: Schema.optionalKey(Schema.Boolean),
})
export type OperationRow = typeof OperationRow.Type
const decodeOperations = Schema.decodeUnknownEffect(
  Schema.Struct({
    operations: Schema.Array(OperationRow),
    idle: Schema.Array(Schema.Struct({ operationId: Schema.String, plugin: Schema.NullOr(Schema.String) })),
  }),
)

/** `analytics.skills`' answer as the Skills tab draws it, plus the installed skills nobody loaded at zero loads. */
export const SkillRow = Schema.Struct({
  skill: Schema.String,
  loads: Schema.Number,
  byAgents: Schema.Number,
  lastLoadedAt: Schema.NullOr(Schema.Number),
})
export type SkillRow = typeof SkillRow.Type
const decodeSkills = Schema.decodeUnknownEffect(
  Schema.Struct({ skills: Schema.Array(Schema.Struct({ skill: Schema.String, loads: Schema.Number, byAgents: Schema.Number, lastLoadedAt: Schema.Number })) }),
)
const decodeInstalled = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Schema.String })))

/** One row of the cache hit card: `usage.report`'s group for a model, an account or a harness (participant). */
const UsageCacheRow = Schema.Struct({
  key: Schema.NullOr(Schema.String),
  calls: Schema.Number,
  inputTokens: Schema.Number,
  cachedTokens: Schema.Number,
  cacheWriteTokens: Schema.Number,
})
type UsageCacheRow = typeof UsageCacheRow.Type

/** Cache hit per model, account and harness (the agent or runtime participant), over the window. */
const UsageCache = Schema.Struct({
  model: Schema.Array(UsageCacheRow),
  account: Schema.Array(UsageCacheRow),
  harness: Schema.Array(UsageCacheRow),
})
const decodeReport = Schema.decodeUnknownEffect(Schema.Struct({ groups: Schema.Array(UsageCacheRow) }))

/** `accounts.list`'s answer, only what the Quota tab draws: ai-accounts depends on this plugin, so it is read by id. */
export const QuotaAccount = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  provider: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  state: Schema.Literals(['known', 'unreported', 'unknown', 'never']),
  plan: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Number),
  windows: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, usedPercent: Schema.Number, resetsAt: Schema.NullOr(Schema.Number) })),
})
export type QuotaAccount = typeof QuotaAccount.Type
const decodeAccounts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      account: Schema.Struct({
        id: Schema.String,
        kind: Schema.String,
        displayName: Schema.String,
        provider: Schema.NullOr(Schema.String),
        enabled: Schema.Boolean,
      }),
      quota: Schema.NullOr(
        Schema.Struct({
          state: Schema.Literals(['known', 'unreported', 'unknown']),
          plan: Schema.optional(Schema.String),
          checkedAt: Schema.Number,
          windows: QuotaAccount.fields.windows,
        }),
      ),
    }),
  ),
)

/** `usage.quotaRises`' answer: what the account's quota card draws. */
const QuotaHistory = Schema.Struct({ readings: Schema.NullOr(Schema.Array(QuotaReading)), rises: Schema.Array(QuotaRise) })
export type QuotaHistory = typeof QuotaHistory.Type

/** An account the account filter offers: its id and the name the AI accounts page shows. */
const AccountName = Schema.Struct({ id: Schema.String, name: Schema.String })
type AccountName = typeof AccountName.Type

export const UsageMessage = UiSchema.TaggedEnum({
  TurnFinished: {},
  /**
   * Which panel this page is drawn in: its control ids carry it, so two Usage panels never share an anchor. `account`
   * is the account the panel was opened on (`IslandParams`).
   */
  Placed: { scope: Schema.String, account: Schema.optionalKey(Schema.String) },
  /** The address bar moved (Back or Forward): the page follows it. */
  UrlState: { tab: UsageTab, filters: UsageFilters, requests: RequestFilters, sorts: UsageSorts },
  /** The page opened on the view its URL names; `linked`: its account came from the panel's opening, not the URL. */
  Opened: { tab: UsageTab, filters: UsageFilters, requests: RequestFilters, sorts: UsageSorts, linked: Schema.optionalKey(Schema.Boolean) },
  ChoseTab: { tab: UsageTab },
  /** A header (or the Quota list's order control) was clicked: that table sorts by that column, or turns the order. */
  ChoseSort: { table: UsageSortTable, column: Schema.String },
  ChoseRange: { range: UsageRange },
  ChoseDay: { edge: Schema.Literals(['from', 'to']), value: Schema.String },
  /** Custom switched between a span back from now and two days. */
  ChoseCustomKind: { kind: Schema.Literals(['last', 'dates']) },
  /** Custom's two days at once: the window on screen when Dates was picked. */
  ChoseDays: { from: Schema.String, to: Schema.String },
  /** Custom's amount as typed, before the edit is committed. */
  TypedSpanAmount: { text: Schema.String },
  ChoseSpan: { amount: Schema.Number, unit: SpanUnit },
  ChoseGrain: { grain: UsageFilters.fields.grain },
  ChoseGroup: { group: UsageDimension },
  ChosePurpose: { purpose: UsageFilters.fields.purpose },
  ChoseAccount: { account: Schema.String },
  ChoseQuotaView: { view: QuotaView },
  ChoseMetric: { metric: UsageMetric },
  /** A key chord's `page.usage.show` reached this page (`panel`: the focused panel it names). */
  Heard: { panel: Schema.String, choice: UsageShowChoice },
  ChoseShare: { share: UsageShareBy },
  ChoseCacheGroup: { group: UsageCacheGroup },
  ToggledMoreNumbers: {},
  ToggledBreakdown: {},
  ChoseOutcome: { outcome: RequestFilters.fields.outcome },
  TypedSearch: { search: Schema.String },
  ShowMoreRequests: {},
  OpenedThread: { threadId: Schema.String, title: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  Retried: {},
  ClickedStartThread: {},
  /** Quota's empty state: the AI accounts panel adds the account whose limits this tab shows. */
  ClickedOpenAccounts: {},
  LoadedRuns: { key: Schema.String, stats: Schema.NullOr(usageRunStats.output) },
  LoadedDashboard: {
    key: Schema.String,
    dashboard: UsageDashboard,
    titles: Schema.Record(Schema.String, Schema.String),
    now: Schema.Number,
    cache: Schema.optionalKey(UsageCache),
    /** The account filter's quota readings and rises in the window: read only while one account is chosen. */
    history: Schema.optionalKey(QuotaHistory),
    accounts: Schema.optionalKey(Schema.Array(AccountName)),
  },
  LoadedRequests: {
    key: Schema.String,
    requests: Schema.Array(UsageEntry),
    total: Schema.Number,
    uncountedBefore: Schema.optionalKey(Schema.Number),
    outcomes: Schema.Struct({ succeeded: Schema.Number, failed: Schema.Number, aborted: Schema.Number }),
    titles: Schema.Record(Schema.String, Schema.String),
    append: Schema.Boolean,
    now: Schema.Number,
    accounts: Schema.optionalKey(Schema.Array(AccountName)),
  },
  LoadedTools: { key: Schema.String, operations: Schema.Array(OperationRow) },
  LoadedSkills: { key: Schema.String, skills: Schema.Array(SkillRow), now: Schema.Number },
  SkillsUnavailable: { key: Schema.String },
  /** This server serves no trace analytics (the tracing plugin is off, or this credential may not read it). */
  ToolsUnavailable: { key: Schema.String },
  LoadedQuota: { accounts: Schema.Array(QuotaAccount) },
  LoadedForecast: { forecast: QuotaForecast },
  FailedLoad: { part: Schema.Literals(['dashboard', 'requests', 'tools', 'skills', 'quota', 'forecast']), key: Schema.String, message: Schema.String },
})
export type UsageMsg = typeof UsageMessage.Type

/**
 * The page's reloads from the runs it watches. A reload reads `usage.dashboard` and three `usage.report` groupings, and
 * a busy installation changes some run every few seconds: the changes of each 30 s are read once, and a quiet
 * installation is not read at all.
 */
export const usageReloads = <E, R>(changes: Stream.Stream<unknown, E, R>) =>
  changes.pipe(
    Stream.groupedWithin(Number.MAX_SAFE_INTEGER, '30 seconds'),
    Stream.map(() => UsageMessage.TurnFinished()),
  )

/** One read's identity: an answer to an older filter set is dropped, never drawn over the newer one. */
const keyOf = (...parts: ReadonlyArray<string | number>) => parts.join('|')

const dashboardKey = (filters: UsageFilters) =>
  keyOf(filters.range, filters.last, filters.from, filters.to, filters.grain, filters.group, filters.purpose, filters.account)
const requestsKey = (filters: UsageFilters, requests: RequestFilters, offset: number) => keyOf(dashboardKey(filters), requests.outcome, requests.search, offset)
const toolsKey = (filters: UsageFilters) => keyOf(filters.range, filters.last, filters.from, filters.to)

/** Thread titles by id, so a row names the thread; empty when the read fails, and a row shows the id. */
const titles = (client: KernelClient['Service']): Effect.Effect<Readonly<Record<string, string>>> =>
  client.invoke(threadsList, { limit: 200 }).pipe(
    Effect.map(page => Object.fromEntries(page.threads.map(thread => [thread.id, thread.title]))),
    Effect.catch(() => Effect.succeed<Readonly<Record<string, string>>>({})),
  )

/** One `usage.report` grouping of the window, read by id: the cache hit card splits by model, account and harness. */
const reportGroup = (
  client: KernelClient['Service'],
  groupBy: 'model' | 'account' | 'participant',
  window: { readonly from: number; readonly to: number },
  account: string,
) =>
  client
    .invokeById('usage.report', account === '' ? { groupBy, from: window.from, to: window.to } : { groupBy, from: window.from, to: window.to, account })
    .pipe(
      Effect.flatMap(decodeReport),
      Effect.map(report => report.groups),
      Effect.orElseSucceed((): ReadonlyArray<UsageCacheRow> => []),
    )

/** The account filter's choices, read with the thread titles; none when no accounts plugin answers. */
const accountNames = (client: KernelClient['Service']): Effect.Effect<ReadonlyArray<AccountName>> =>
  client.invokeById('accounts.list', {}).pipe(
    Effect.flatMap(decodeAccounts),
    Effect.map(views => views.map(view => ({ id: view.account.id, name: view.account.displayName }))),
    Effect.orElseSucceed((): ReadonlyArray<AccountName> => []),
  )

/** What a first read adds for the page: thread titles and account names, read once per panel. */
const names = (client: KernelClient['Service'], withTitles: boolean | undefined) =>
  withTitles === false ? Effect.succeed({ titles: {} }) : Effect.all({ titles: titles(client), accounts: accountNames(client) }, { concurrency: 2 })

const failed = (part: 'dashboard' | 'requests' | 'tools' | 'skills' | 'quota' | 'forecast', key: string) => (error: unknown) =>
  Effect.succeed(UsageMessage.FailedLoad({ part, key, message: describeError(error) }))

/** The reader's offset from UTC, so day bars start at their midnight. */
const offsetMinutes = (at: number) => -new Date(at).getTimezoneOffset()

/** `usage.dashboard`'s input for the filters on screen: an empty filter is no field at all. */
const dashboardQuery = (filters: UsageFilters, now: number) => {
  const query: Types.Mutable<typeof usageDashboard.input.Type> = {
    ...windowOf(filters, now),
    grain: grainOf(filters),
    group: filters.group,
    utcOffsetMinutes: offsetMinutes(now),
  }
  if (filters.purpose !== '') query.purpose = filters.purpose
  if (filters.account !== '') query.account = filters.account
  return query
}

/** `usage.requests`' input for one page of the log under the filters on screen. */
const requestsQuery = (options: { readonly filters: UsageFilters; readonly requests: RequestFilters; readonly offset: number; readonly now: number }) => {
  const query: Types.Mutable<typeof usageRequests.input.Type> = { ...windowOf(options.filters, options.now), limit: requestsPage, offset: options.offset }
  if (options.filters.purpose !== '') query.purpose = options.filters.purpose
  if (options.filters.account !== '') query.account = options.filters.account
  if (options.requests.outcome !== '') query.outcome = options.requests.outcome
  const search = options.requests.search.trim()
  if (search !== '') query.search = search
  return query
}

export class LoadRuns extends Command.Service<LoadRuns>()('usage/LoadRuns', {
  args: { key: Schema.String, filters: UsageFilters },
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, filters }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const stats = yield* client
            .invoke(usageRunStats, { limit: 1000, ...windowOf(filters, now), ...(filters.account === '' ? {} : { account: filters.account }) })
            .pipe(Effect.orElseSucceed(() => null))

          return UsageMessage.LoadedRuns({ key, stats })
        })
    }),
  )
}

export class LoadDashboard extends Command.Service<LoadDashboard>()('usage/LoadDashboard', {
  args: { key: Schema.String, filters: UsageFilters, withTitles: Schema.optionalKey(Schema.Boolean) },
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, filters, withTitles }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const window = windowOf(filters, now)
          const [dashboard, read, cache] = yield* Effect.all(
            [
              client.invoke(usageDashboard, dashboardQuery(filters, now)),
              names(client, withTitles),
              Effect.all(
                {
                  model: reportGroup(client, 'model', window, filters.account),
                  account: reportGroup(client, 'account', window, filters.account),
                  harness: reportGroup(client, 'participant', window, filters.account),
                },
                { concurrency: 3 },
              ),
            ],
            { concurrency: 3 },
          )
          const loaded = { key, dashboard, now, cache, ...read }
          if (filters.account === '') return UsageMessage.LoadedDashboard(loaded)
          const history = yield* client.invoke(usageQuotaRises, { account: filters.account, ...window }).pipe(Effect.option)

          return Option.match(history, {
            onNone: () => UsageMessage.LoadedDashboard(loaded),
            onSome: found => UsageMessage.LoadedDashboard({ ...loaded, history: found }),
          })
        }).pipe(Effect.catch(failed('dashboard', key)))
    }),
  )
}

/** One page of the request log. */
const requestsPage = 50

export class LoadRequests extends Command.Service<LoadRequests>()('usage/LoadRequests', {
  args: { key: Schema.String, filters: UsageFilters, requests: RequestFilters, offset: Schema.Number, withTitles: Schema.optionalKey(Schema.Boolean) },
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, filters, requests, offset, withTitles }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const [page, read] = yield* Effect.all([client.invoke(usageRequests, requestsQuery({ filters, requests, offset, now })), names(client, withTitles)], {
            concurrency: 2,
          })

          return UsageMessage.LoadedRequests({ key, ...page, ...read, append: offset > 0, now })
        }).pipe(Effect.catch(failed('requests', key)))
    }),
  )
}

export class LoadTools extends Command.Service<LoadTools>()('usage/LoadTools', {
  args: { key: Schema.String, filters: UsageFilters },
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, filters }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const window = windowOf(filters, now)
          const answer = yield* client.invokeById('analytics.operations', { since: window.from, until: window.to, limit: 100, idle: true })
          const decoded = yield* decodeOperations(answer)

          const idle = decoded.idle.map(row => ({
            operationId: row.operationId,
            plugin: row.plugin,
            calls: 0,
            failures: 0,
            callers: {},
            p50Ms: null,
            p95Ms: null,
          }))
          return UsageMessage.LoadedTools({ key, operations: [...decoded.operations, ...idle] })
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(
              isNotExposed(error) ? UsageMessage.ToolsUnavailable({ key }) : UsageMessage.FailedLoad({ part: 'tools', key, message: describeError(error) }),
            ),
          ),
        )
    }),
  )
}

export class LoadSkills extends Command.Service<LoadSkills>()('usage/LoadSkills', {
  args: { key: Schema.String, filters: UsageFilters },
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, filters }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const window = windowOf(filters, now)
          const answer = yield* client.invokeById('analytics.skills', { since: window.from, until: window.to, limit: 200 })
          const decoded = yield* decodeSkills(answer)
          const installed = yield* client.invokeById('skills.list', {}).pipe(
            Effect.flatMap(decodeInstalled),
            Effect.orElseSucceed((): ReadonlyArray<{ readonly name: string }> => []),
          )
          const loaded = new Set(decoded.skills.map(row => row.skill))
          const unloaded = installed
            .filter(skill => !loaded.has(skill.name))
            .map((skill): SkillRow => ({ skill: skill.name, loads: 0, byAgents: 0, lastLoadedAt: null }))
          const rows = decoded.skills.map((row): SkillRow => ({ skill: row.skill, loads: row.loads, byAgents: row.byAgents, lastLoadedAt: row.lastLoadedAt }))

          return UsageMessage.LoadedSkills({ key, skills: [...rows, ...unloaded], now })
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(
              isNotExposed(error) ? UsageMessage.SkillsUnavailable({ key }) : UsageMessage.FailedLoad({ part: 'skills', key, message: describeError(error) }),
            ),
          ),
        )
    }),
  )
}

/** When each account runs out of quota, for Quota's Forecast view. */
export class LoadForecast extends Command.Service<LoadForecast>()('usage/LoadForecast', {
  args: {},
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(usageQuotaForecast, {}).pipe(
          Effect.map(forecast => UsageMessage.LoadedForecast({ forecast })),
          Effect.catch(failed('forecast', '')),
        )
    }),
  )
}

export class LoadQuota extends Command.Service<LoadQuota>()('usage/LoadQuota', {
  args: {},
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const views = yield* decodeAccounts(yield* client.invokeById('accounts.list', {}))

          return UsageMessage.LoadedQuota({
            accounts: views.map(view => ({
              id: view.account.id,
              kind: view.account.kind,
              name: view.account.displayName,
              provider: view.account.provider,
              enabled: view.account.enabled,
              state: view.quota?.state ?? 'never',
              plan: view.quota?.plan ?? null,
              checkedAt: view.quota?.checkedAt ?? null,
              windows: view.quota?.windows ?? [],
            })),
          })
        }).pipe(Effect.catch(failed('quota', '')))
    }),
  )
}

/** Custom's two days for the window `filters` cover now: the clock is read here, never the last answer's time. */
export const SeedDays = Command.make('usage/SeedDays', { args: { filters: UsageFilters } }, ({ filters }) =>
  Effect.map(Clock.currentTimeMillis, now => {
    const window = windowOf(filters, now)
    return UsageMessage.ChoseDays({ from: dayValue(window.from), to: dayValue(Math.max(window.from, window.to - 1)) })
  }),
)

/** The panel id as a scope: ids stay valid in an element id. */
const scopeOf = (panel: string) => panel.replace(/[^\w-]/gu, '-')

/**
 * The panel this page is drawn in, as an id suffix (`''` outside a panel). The kit's selects and popovers find their
 * trigger by DOM id, so with two Usage panels open a fixed `usage-purpose` opened the first panel's list from the second.
 */
export const ReadInstance = Command.make('usage/ReadInstance', { args: {} }, () =>
  Effect.gen(function* () {
    const found = yield* Effect.serviceOption(IslandInstance)
    const params = yield* Effect.serviceOption(IslandParams)

    const scope = Option.match(found, { onNone: () => '', onSome: instance => scopeOf(instance.id) })
    const account = Option.match(params, { onNone: () => '', onSome: given => given['account'] ?? '' })
    return account === '' ? UsageMessage.Placed({ scope }) : UsageMessage.Placed({ scope, account })
  }),
)

/** A control's id in this panel: the bare id outside a panel, so a link or a test outside the layout keeps it. */
const scopedId = (scope: string, id: string) => (scope === '' ? id : `${id}--${scope}`)

const Outcomes = Schema.Struct({ succeeded: Schema.Number, failed: Schema.Number, aborted: Schema.Number })

/** What one read part holds: its answer (`null` before the first), whether a read is in flight, and its last failure. */
export const UsageShape = Schema.Struct({
  /** The panel this page is drawn in (`ReadInstance`): the suffix of its control ids. */
  scope: Schema.String,
  tab: UsageTab,
  filters: UsageFilters,
  /** Custom's amount as typed until the edit is committed; `null` shows the span's own. */
  spanAmount: Schema.NullOr(Schema.String),
  requestFilters: RequestFilters,
  /** Each table's order, kept per panel like every other choice: the column it sorts on, and the way. */
  requestsSort: TableSort,
  toolsSort: TableSort,
  skillsSort: TableSort,
  quotaSort: TableSort,
  metric: UsageMetric,
  share: UsageShareBy,
  cacheGroup: UsageCacheGroup,
  moreNumbers: Schema.Boolean,
  breakdown: Schema.Boolean,
  runStats: Schema.NullOr(usageRunStats.output),
  runsLoading: Schema.Boolean,
  dashboard: Schema.NullOr(UsageDashboard),
  dashboardKey: Schema.String,
  dashboardLoading: Schema.Boolean,
  dashboardError: Schema.String,
  cache: Schema.NullOr(UsageCache),
  requests: Schema.NullOr(Schema.Array(UsageEntry)),
  requestsTotal: Schema.Number,
  /** The window reaches before this moment, and the calls there are archived: the list starts here. */
  requestsUncountedBefore: Schema.NullOr(Schema.Number),
  outcomes: Outcomes,
  requestsKey: Schema.String,
  requestsLoading: Schema.Boolean,
  requestsError: Schema.String,
  tools: Schema.NullOr(Schema.Array(OperationRow)),
  toolsKey: Schema.String,
  toolsLoading: Schema.Boolean,
  toolsError: Schema.String,
  /** The server answered that it serves no trace analytics: the tab says how to turn it on instead of failing. */
  toolsUnavailable: Schema.Boolean,
  skills: Schema.NullOr(Schema.Array(SkillRow)),
  skillsLoading: Schema.Boolean,
  skillsError: Schema.String,
  skillsUnavailable: Schema.Boolean,
  quota: Schema.NullOr(Schema.Array(QuotaAccount)),
  quotaLoading: Schema.Boolean,
  quotaError: Schema.String,
  forecast: Schema.NullOr(QuotaForecast),
  forecastLoading: Schema.Boolean,
  forecastError: Schema.String,
  /** The chosen account's quota readings and rises; `null` while no account is chosen or before the read. */
  history: Schema.NullOr(QuotaHistory),
  accountNames: Schema.Array(AccountName),
  titles: Schema.Record(Schema.String, Schema.String),
  /** The clock reading of the last read: "5m ago" is drawn from it, never from a `Date.now()` in the view. */
  now: Schema.Number,
})
export type UsageModel = typeof UsageShape.Type

/** The page’s address-bar state, its windows and the identity of each read. */
export class UsageUrl {
  static readonly viewOf = viewOf
  static readonly valuesOf = valuesOf
  static readonly save = save
  static readonly spanOf = spanOf
  static readonly presetSpans = presetSpans
  static readonly windowOf = windowOf
  static readonly grainOf = grainOf
  static readonly dashboardKey = dashboardKey
  static readonly requestsKey = requestsKey
  static readonly toolsKey = toolsKey
  static readonly sortsOf = sortsOf
  static readonly scopedId = scopedId
  static readonly scopeOf = scopeOf
}
