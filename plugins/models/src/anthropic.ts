import { Effect } from 'effect'
import type { Prompt } from 'effect/ai'
import type { ModelRequest } from './contracts.ts'
import { apiEfforts, type CatalogEntry, defineProvider, dollarsPerMillion, type ProviderCall } from './provider.ts'

/** Thinking budget per effort; Anthropic needs `max_tokens` above the budget. */
const thinkingBudget = { low: 2_048, medium: 8_192, high: 24_576 } satisfies Record<NonNullable<ProviderCall['effort']>, number>
const defaultMaxTokens = 8_192

const requestConfig = (call: ProviderCall) => {
  const effort = call.effort
  if (effort === undefined) return { max_tokens: call.request.maxOutputTokens ?? defaultMaxTokens }
  const budget = thinkingBudget[effort]
  return { max_tokens: Math.max(call.request.maxOutputTokens ?? 0, budget + defaultMaxTokens), thinking: { type: 'enabled' as const, budget_tokens: budget } }
}

/**
 * Anthropic accepts at most four `cache_control` breakpoints per request; a fifth is an API error, not a drop.
 * Adapted from opencode (`packages/ai/src/protocols/utils/cache.ts`, MIT): one shared budget per request, spent in bound
 * order so a long conversation never overspends it.
 */
const breakpointBudget = 4

/**
 * The breakpoints the budget pays for, best first: the end of the system prompt (Anthropic caches tools, then system, so
 * it covers the frozen prefix), the message before the newest user turn (what the previous turn already cached, so turns
 * cache incrementally instead of rewriting the whole tail), then the last message (this turn's own tail). A message that
 * already has a breakpoint is not paid twice.
 */
const breakpointOrder = (prompt: ReadonlyArray<Prompt.MessageEncoded>): ReadonlyArray<number> => {
  const system = prompt.flatMap((message, index) => (message.role === 'system' ? [index] : []))
  const newestUser = prompt.findLastIndex(message => message.role === 'user')
  const consecutiveTurn = newestUser > 0 ? newestUser - 1 : -1
  const last = prompt.length - 1
  return [...system, ...(consecutiveTurn >= 0 ? [consecutiveTurn] : []), last]
}

/**
 * Marks the breakpoints a cached request gets, within the four Anthropic allows: the budget is spent in
 * tools → system → messages order, and one TTL covers every breakpoint so the longer-before-shorter rule always holds.
 */
const markCacheBreakpoints = (prompt: Array<Prompt.MessageEncoded>, request: ModelRequest): Array<Prompt.MessageEncoded> => {
  if (request.cache === undefined) return prompt
  const cacheControl = request.cache.ttl === undefined ? { type: 'ephemeral' as const } : { type: 'ephemeral' as const, ttl: request.cache.ttl }
  const options = { anthropic: { cacheControl } }
  const spent = new Set<number>()
  for (const index of breakpointOrder(prompt)) {
    if (spent.size >= breakpointBudget) break
    spent.add(index)
  }
  return prompt.map((message, index) => (spent.has(index) ? { ...message, options } : message))
}

/** Defaults as published at the time of writing; override with `models.prices`. */
const catalog: ReadonlyArray<CatalogEntry> = [
  { name: 'claude-opus-4-5', price: dollarsPerMillion(5, 25, 0.5) },
  { name: 'claude-opus-4-1', price: dollarsPerMillion(15, 75, 1.5) },
  { name: 'claude-sonnet-5-6', price: dollarsPerMillion(2, 10, 0.1) },
  { name: 'claude-haiku-4-5', price: dollarsPerMillion(1, 5, 0.1) },
]

/** `anthropic/<model>` over the Messages API. */
export const anthropicProvider = (options: { readonly catalog?: ReadonlyArray<CatalogEntry> } = {}) =>
  defineProvider({
    id: 'anthropic',
    version: '1.0.0',
    needsAccount: true,
    catalog: options.catalog ?? catalog,
    // Every Claude model reads images and PDFs.
    vision: true,
    efforts: apiEfforts,
    preparePrompt: markCacheBreakpoints,
    languageModel: call =>
      Effect.gen(function* () {
        // The provider SDK loads on the first call, not at boot (plans/03-harness.md "Performance budgets").
        const { AnthropicClient, AnthropicLanguageModel } = yield* Effect.promise(() => import('@effect/ai-anthropic'))
        const client = yield* AnthropicClient.make({ apiKey: call.apiKey, apiUrl: call.account?.baseUrl })
        return yield* AnthropicLanguageModel.make({ model: call.model, config: requestConfig(call) }).pipe(
          Effect.provideService(AnthropicClient.AnthropicClient, client),
        )
      }),
  })
