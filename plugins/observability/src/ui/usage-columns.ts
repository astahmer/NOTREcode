import type { UsageEntry } from '@notrecode/runtime-contracts/usage'
import type { UsageDashboard } from '../usage-contracts.ts'
import type { OperationRow, QuotaAccount, SkillRow } from './usage-model.ts'
import type { SortColumn } from './usage-sort.ts'

/**
 * The Usage panel's tables, declared as data: each column's key (what a header's `data-sort` and the address bar
 * carry), the words it shows, the way a first click on it reads, and the value the rows order by. The view draws the
 * headers from these, and the model turns a click into an order with the same list, so a column exists once.
 */

/** The request log's columns, in the order the table draws them. */
export const requestsColumns: ReadonlyArray<SortColumn<UsageEntry>> = [
  { key: 'model', label: 'Model', first: 'asc', value: entry => entry.model },
  { key: 'when', label: 'When', first: 'desc', value: entry => entry.at },
  { key: 'thread', label: 'Thread', first: 'asc', value: entry => entry.thread ?? null },
  { key: 'input', label: 'Input', first: 'desc', value: entry => Math.max(0, entry.inputTokens - entry.cachedTokens) },
  { key: 'cache-read', label: 'Cache read', first: 'desc', value: entry => entry.cachedTokens },
  { key: 'output', label: 'Output', first: 'desc', value: entry => entry.outputTokens },
  { key: 'cost', label: 'Cost', first: 'desc', value: entry => entry.costMicros },
  { key: 'duration', label: 'Duration', first: 'desc', value: entry => entry.durationMs },
  { key: 'ttft', label: 'TTFT', first: 'desc', value: entry => entry.ttftMs },
  { key: 'status', label: 'Status', first: 'asc', value: entry => entry.outcome },
]

/** The operations the tracing plugin recorded: its calls, failures, latency and answer size percentiles. */
export const toolsColumns: ReadonlyArray<SortColumn<OperationRow>> = [
  { key: 'operation', label: 'Operation', first: 'asc', value: row => row.operationId },
  { key: 'plugin', label: 'Plugin', first: 'asc', value: row => row.plugin },
  { key: 'calls', label: 'Calls', first: 'desc', value: row => row.calls },
  { key: 'failures', label: 'Failures', first: 'desc', value: row => row.failures },
  { key: 'fail-rate', label: 'Fail rate', first: 'desc', value: row => (row.calls === 0 ? null : row.failures / row.calls) },
  { key: 'p50', label: 'p50', first: 'desc', value: row => row.p50Ms },
  { key: 'p95', label: 'p95', first: 'desc', value: row => row.p95Ms },
  { key: 'bytes', label: 'Bytes out', first: 'desc', value: row => row.bytesOut ?? null },
  { key: 'bytes-p50', label: 'Out p50', first: 'desc', value: row => row.p50Bytes ?? null },
  { key: 'bytes-p95', label: 'Out p95', first: 'desc', value: row => row.p95Bytes ?? null },
]

/** The skills loaded in the window, and the installed ones nobody loaded at zero. */
export const skillsColumns: ReadonlyArray<SortColumn<SkillRow>> = [
  { key: 'skill', label: 'Skill', first: 'asc', value: row => row.skill },
  { key: 'loads', label: 'Loads', first: 'desc', value: row => row.loads },
  { key: 'agents', label: 'By agents', first: 'desc', value: row => row.byAgents },
  { key: 'people', label: 'By people', first: 'desc', value: row => row.loads - row.byAgents },
  { key: 'last', label: 'Last load', first: 'desc', value: row => row.lastLoadedAt },
]

/** A quota card as the list orders it: its account, how full its fullest window is, and what it spent in the window. */
export interface QuotaRow {
  readonly account: QuotaAccount
  readonly usedPercent: number | null
  readonly costMicros: number | null
}

/** The Quota tab's cards, each with the two figures the dashboard answers for it: a window nobody reported is `null`. */
export const quotaRows = (accounts: ReadonlyArray<QuotaAccount>, dashboard: UsageDashboard | null): ReadonlyArray<QuotaRow> =>
  accounts.map(account => ({
    account,
    usedPercent: account.windows.length === 0 ? null : Math.max(...account.windows.map(window => window.usedPercent)),
    costMicros: dashboard?.shares.account.find(share => share.key === account.id)?.costMicros ?? null,
  }))

/** The Quota list's columns. The cards are not a table, so the tab shows these as its order control. */
export const quotaColumns: ReadonlyArray<SortColumn<QuotaRow>> = [
  { key: 'name', label: 'Account', first: 'asc', value: row => row.account.name },
  { key: 'plan', label: 'Plan', first: 'asc', value: row => row.account.plan },
  { key: 'used', label: 'Used', first: 'desc', value: row => row.usedPercent },
  { key: 'spent', label: 'Spent', first: 'desc', value: row => row.costMicros },
]
