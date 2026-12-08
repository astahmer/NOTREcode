import { openAiCompatibleProvider } from './openai-compatible.ts'
import { type CatalogEntry, dollarsPerMillion } from './provider.ts'

/**
 * The routing header OpenCode Go requires on every request: without it the gateway answers `MissingSessionID`.
 * One per process is enough; the gateway only uses it to route one conversation's requests together.
 */
const sessionId = crypto.randomUUID()

/**
 * `opencode-go/<model>` through the subscription's OpenAI-compatible gateway. Needs an API-key account, never a CLI token.
 * Its key buys a plan: the models plugin lists every model the plan serves from the model catalog (`plan: 'catalog'`)
 * after this hand row (`plan: 'curated'`), so the gateway's own `GET /models` list is not read.
 */
export const opencodeGoProvider = (options: { readonly catalog?: ReadonlyArray<CatalogEntry> } = {}) =>
  openAiCompatibleProvider({
    id: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    headers: { 'x-opencode-session': sessionId },
    reasoning: 'reasoning_effort',
    listModels: false,
    catalog: options.catalog ?? [{ name: 'deepseek-v4.1-flash', price: dollarsPerMillion(0.15, 0.6, 0.003), vision: true }],
  })
