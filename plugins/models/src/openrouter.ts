import { openAiCompatibleProvider } from './openai-compatible.ts'
import type { CatalogEntry } from './provider.ts'

/** `openrouter/<vendor>/<model>`. Prices vary per route, so set them in `models.prices`. */
export const openRouterProvider = (options: { readonly catalog?: ReadonlyArray<CatalogEntry> } = {}) =>
  openAiCompatibleProvider({
    id: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    reasoning: 'reasoning-object',
    // OpenRouter lists every model it routes to (hundreds): a picker would drown in it, so its catalog stays the list.
    listModels: false,
    catalog: options.catalog ?? [{ name: 'anthropic/claude-sonnet-4.5', vision: true }, { name: 'qwen/qwen3-coder' }, { name: 'z-ai/glm-4.6' }],
  })
