import { provideSetup } from '@notrecode/kernel/plugin'
import { FetchHttpClient } from 'effect/http'
import { aiAccountsModelsPlugin } from './models-routing.ts'
import type { AiAccountsOptions } from './options.ts'
import { aiAccountsPlugin } from './plugin.ts'

/** The `ai-accounts` entry's plugins: the accounts, with the fetch client their API checks use, and their model routing. */
export const aiAccountsEntryPlugins = (config: AiAccountsOptions) => [
  provideSetup(aiAccountsPlugin(config), FetchHttpClient.layer),
  aiAccountsModelsPlugin(config.agents),
]
