import { Effect } from 'effect'
import type { PromptCache } from './contracts.ts'
import { apiEfforts, type CatalogEntry, defineProvider, dollarsPerMillion } from './provider.ts'

/**
 * OpenAI's request-level cache lifetime: `prompt_cache_retention` takes `24h` (or `in_memory`), and only newer models
 * read it. A request that names no TTL keeps the automatic lifetime, so the field is left out. Adapted from opencode
 * (`packages/ai/src/protocols/utils/cache.ts`, MIT).
 */
const promptCacheRetention = (cache: PromptCache | undefined): { readonly prompt_cache_retention?: '24h' } =>
  cache?.ttl === '1h' ? { prompt_cache_retention: '24h' } : {}

/** Defaults as published at the time of writing; override with `models.prices`. */
const catalog: ReadonlyArray<CatalogEntry> = [
  { name: 'gpt-5.1', price: dollarsPerMillion(1.25, 10, 0.125) },
  { name: 'gpt-5.4-mini', price: dollarsPerMillion(0.75, 4.5, 0.075) },
  { name: 'gpt-5-codex', price: dollarsPerMillion(1.25, 10, 0.125) },
]

/** `openai/<model>` over the Responses API. */
export const openAiProvider = (options: { readonly catalog?: ReadonlyArray<CatalogEntry> } = {}) =>
  defineProvider({
    id: 'openai',
    version: '1.0.0',
    needsAccount: true,
    catalog: options.catalog ?? catalog,
    // GPT-5 models read images and PDFs.
    vision: true,
    efforts: apiEfforts,
    languageModel: call =>
      Effect.gen(function* () {
        // The provider SDK loads on the first call, not at boot (plans/03-harness.md "Performance budgets").
        const { OpenAiClient, OpenAiLanguageModel } = yield* Effect.promise(() => import('@effect/ai-openai'))
        const client = yield* OpenAiClient.make({ apiKey: call.apiKey, apiUrl: call.account?.baseUrl })
        // OpenAI caches stable prefixes on its own; the key routes one conversation's calls to the same cache.
        const cacheKey = call.request.cache?.key
        const make = (config: Parameters<typeof OpenAiLanguageModel.make>[0]['config']) =>
          OpenAiLanguageModel.make({ model: call.model, config }).pipe(Effect.provideService(OpenAiClient.OpenAiClient, client))
        const retention = promptCacheRetention(call.request.cache)
        const settings = {
          max_output_tokens: call.request.maxOutputTokens,
          reasoning: call.effort === undefined ? undefined : { effort: call.effort },
          ...retention,
        }
        if (cacheKey === undefined) return yield* make(settings)
        return yield* make({ ...settings, prompt_cache_key: cacheKey })
      }),
  })
