import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { BudgetEntry, BudgetStatus } from '../src/contracts.ts'

/**
 * The Budgets island's scenes (`plugins/budgets/src/ui/budgets.ts`, plans/sandbox.md chunk A): nothing defined
 * yet, the read still in flight, a read that failed (the island says why, under the form), and three
 * budgets in the three states a person meets — plenty left, near the limit, and exhausted with the run it held. A scene
 * answers an operation with the outputs `budgets.list` and `budgets.status` send, so the `.effect` test, the browser
 * showcase and the screenshot runner all render the same values through the real component.
 *
 * A moment in a capture never moves: the fixtures were written against one fixed clock. `budgets-loading` declares no
 * fixture on purpose — its read never settles, which is what the loading scene shows. `budgets-phone` draws the populated
 * scene at 390 px.
 */

const now = 1_766_000_000_000
const dayMillis = 86_400_000

const entry = (budget: BudgetEntry['budget'], source: BudgetEntry['source']): BudgetEntry => ({ budget, source })

/** A status: what one budget spends, in the window that ends the day after `now`. */
const status = (input: {
  readonly id: string
  readonly metric: BudgetStatus['metric']
  readonly window: BudgetStatus['window']
  readonly spent: number
  readonly limit: number
  readonly state: BudgetStatus['state']
  readonly held?: BudgetStatus['held']
  readonly forecast?: number | null
}): BudgetStatus => ({
  id: input.id,
  scope: 'installation',
  subject: null,
  metric: input.metric,
  window: input.window,
  spent: input.spent,
  limit: input.limit,
  remaining: Math.max(0, input.limit - input.spent),
  percent: Math.min(999, Math.floor((input.spent / input.limit) * 100)),
  state: input.state,
  windowStart: now - dayMillis,
  windowEnd: input.window === 'total' ? null : now + dayMillis,
  forecast: input.forecast ?? null,
  until: null,
  windows: null,
  overrides: 0,
  held: input.held ?? [],
})

const tokens = entry({ id: 'daily-tokens', scope: 'installation', metric: 'tokens', window: 'day', limit: 200_000 }, 'config')
const calls = entry({ id: 'agent-calls', scope: 'agent', subject: 'explorer', metric: 'calls', window: 'total', limit: 40 }, 'stored')
const spend = entry({ id: 'monthly-spend', scope: 'installation', metric: 'costMicros', window: 'month', limit: 5_000_000 }, 'config')

const tokensStatus = status({ id: 'daily-tokens', metric: 'tokens', window: 'day', spent: 42_000, limit: 200_000, state: 'ok', forecast: 51_000 })
const callsStatus = status({ id: 'agent-calls', metric: 'calls', window: 'total', spent: 34, limit: 40, state: 'alert' })
const spendStatus = status({
  id: 'monthly-spend',
  metric: 'costMicros',
  window: 'month',
  spent: 5_200_000,
  limit: 5_000_000,
  state: 'exhausted',
  held: [{ runId: 'run-exhausted', mode: 'paused', reason: 'the budget is exhausted', at: now - 120_000 }],
})

const list = (entries: ReadonlyArray<BudgetEntry>) => ({ ok: true as const, output: entries })
const statuses = (each: ReadonlyArray<BudgetStatus>) => ({ ok: true as const, output: each })

export default defineScenes({
  plugin: 'budgets',
  scenes: [
    {
      id: 'budgets-empty',
      label: 'No budget defined yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'budgets.list', reply: list([]) },
        { operation: 'budgets.status', reply: statuses([]) },
      ],
    },
    { id: 'budgets-loading', label: 'Reading the budgets', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'budgets-error',
      label: 'The read failed, and the panel says why',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'budgets.list', reply: { ok: false, error: 'BudgetsStoreError: database is locked — check the SQLite file' } }],
    },
    {
      id: 'budgets-populated',
      label: 'Three budgets: plenty left, near the limit, and exhausted with a held run',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'budgets.list', reply: list([tokens, calls, spend]) },
        { operation: 'budgets.status', reply: statuses([tokensStatus, callsStatus, spendStatus]) },
      ],
    },
    {
      id: 'budgets-phone',
      label: 'Three budgets on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'budgets.list', reply: list([tokens, calls, spend]) },
        { operation: 'budgets.status', reply: statuses([tokensStatus, callsStatus, spendStatus]) },
      ],
    },
    {
      id: 'budgets-phone-new',
      label: 'The New budget form on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'budgets.list', reply: list([tokens, calls, spend]) },
        { operation: 'budgets.status', reply: statuses([tokensStatus, callsStatus, spendStatus]) },
      ],
    },
  ],
})
