import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Schema } from 'effect'
import type { UsageDashboardRows } from './usage-dashboard.ts'
import type { SubscriptionPrice } from './settings.ts'
import type { SubscriptionEstimates } from './usage-contracts.ts'

// ai-accounts and models depend on this plugin, so their operations are called by id and only what is used is decoded.
const Accounts = Schema.Array(Schema.Struct({ account: Schema.Struct({ id: Schema.String, kind: Schema.String }) }))
const Costs = Schema.Struct({ costs: Schema.Array(Schema.NullOr(Schema.Int)), pricedAt: Schema.NullOr(Schema.Int) })

/** An average month, so a year of windows adds up to twelve prices. */
const monthMs = (365 / 12) * 86_400_000

interface Call {
  readonly account: string
  readonly provider: string
  readonly model: string
  inputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  outputTokens: number
}

/** The window's tokens per account, provider and model. A call that used none costs nothing, whatever its model. */
const callsOf = (mixes: UsageDashboardRows['mixes'], accounts: ReadonlySet<string>): ReadonlyArray<Call> => {
  const calls = new Map<string, Call>()
  for (const mix of mixes) {
    const { account, provider, model } = mix.keys
    if (account === null || !accounts.has(account) || mix.inputTokens + mix.outputTokens === 0) continue
    const names = { account, provider: provider ?? '?', model: model ?? '?' }
    const key = JSON.stringify(names)
    const call = calls.get(key) ?? { ...names, inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
    call.inputTokens += mix.inputTokens
    call.cachedTokens += mix.cachedTokens
    call.cacheWriteTokens += mix.cacheWriteTokens
    call.outputTokens += mix.outputTokens
    calls.set(key, call)
  }
  return [...calls.values()]
}

/**
 * What each subscription's use in the window would have cost at public API prices, next to its entered price. Undefined
 * without a subscription. Without the accounts or models plugin the accounts, or the costs, are simply not known.
 */
export const subscriptionEstimates = Effect.fn('usage subscription estimates')(function* (options: {
  readonly kernel: KernelShape
  readonly mixes: UsageDashboardRows['mixes']
  readonly from: number
  readonly to: number
  readonly account: string | undefined
  readonly prices: Readonly<Record<string, SubscriptionPrice>>
}) {
  const { kernel, prices } = options
  const listed = yield* kernel.invokeEncoded('accounts.list', {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Accounts)),
    Effect.orElseSucceed(() => []),
  )
  const subscribed = listed.flatMap(({ account }) => (account.kind === 'api' ? [] : [account.id]))
  const accounts = new Set([...subscribed, ...Object.keys(prices)].filter(id => options.account === undefined || options.account === id))
  if (accounts.size === 0) return undefined

  const calls = callsOf(options.mixes, accounts)
  const { costs, pricedAt } =
    calls.length === 0
      ? { costs: [], pricedAt: null }
      : yield* kernel.invokeEncoded('models.catalog.cost', { calls: calls.map(({ account: _, ...call }) => call) }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Costs)),
          Effect.orElseSucceed(() => ({ costs: [], pricedAt: null })),
        )
  const priced = calls.map((call, index) => ({ call, cost: costs[index] ?? null }))

  const rows = [...accounts].map(account => {
    const own = priced.filter(({ call }) => call.account === account)
    const unpricedModels = [...new Set(own.flatMap(({ call, cost }) => (cost === null ? [call.model] : [])))]
    const known = own.filter(({ cost }) => cost !== null)
    // What is known counts and the models without a price are named beside it, never taken as 0. All of them unknown: no number.
    const apiMicros = known.length === 0 && own.length > 0 ? null : known.reduce((sum, { cost }) => sum + (cost ?? 0), 0)
    const plan = (Object.hasOwn(prices, account) ? prices[account] : undefined) ?? null
    const planMicros = plan === null ? null : Math.round((plan.amount * 1_000_000 * (options.to - options.from)) / monthMs)
    // The API prices are dollars: another currency uses the rate the person entered, and without one its worth stays unknown.
    const rate = plan === null ? null : plan.currency === 'USD' ? 1 : (plan.usdPerUnit ?? null)
    const planUsdMicros = planMicros === null || rate === null ? null : Math.round(planMicros * rate)
    const timesPlan = apiMicros === null || planUsdMicros === null || planUsdMicros === 0 ? null : apiMicros / planUsdMicros
    return { account, apiMicros, unpricedModels, plan, planMicros, timesPlan }
  })
  return { pricedAt, rows } satisfies SubscriptionEstimates
})
