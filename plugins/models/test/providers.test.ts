import { describe, expect, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { Effect } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { modelsList, modelsRecommend } from '../src/contracts.ts'
import { modelsProviders } from '../src/providers-contracts.ts'
import { knownProviderIds, modelProviderPlugins, modelsPlugins } from '../src/providers.ts'

const account = (provider: string, id: string) => ({ id, provider, apiKey: 'secret:TEST_KEY' })

describe('model providers from settings', () => {
  it('knows the first-party providers, opencode-go included', () => {
    expect([...knownProviderIds].sort()).toEqual(['anthropic', 'deepseek', 'mistral', 'openai', 'opencode-go', 'openrouter'])
  })

  it('serves a custom provider once even when several accounts name it', () => {
    const ids = modelProviderPlugins(
      { accounts: [account('opencode-go', 'mine'), account('anthropic', 'work'), account('acme', 'one'), account('acme', 'two')] },
      FetchHttpClient.layer,
    ).map(plugin => plugin.id)
    expect(ids.filter(id => id === 'models-acme')).toHaveLength(1)
    expect(ids).toContain('models-opencode-go')
    expect(new Set(ids).size, 'no provider is registered twice').toBe(ids.length)
  })

  it('bundles the models plugin with its providers', () => {
    const ids = modelsPlugins({ accounts: [account('opencode-go', 'mine')] }, FetchHttpClient.layer).map(plugin => plugin.id)
    expect(ids[0]).toBe('models')
    expect(ids).toContain('models-opencode-go')
  })

  // A custom OpenAI-compatible server (Ollama, vLLM) has no catalog to read: the account names the models it serves, and
  // every account naming that provider contributes to the same list, in first-seen order.
  it.effect('lists the models a custom OpenAI-compatible account names', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        usagePlugin,
        ...modelsPlugins(
          {
            accounts: [
              { id: 'local', provider: 'ollama', apiKey: 'secret:TEST_KEY', models: ['llama3.1:8b'] },
              { id: 'box', provider: 'ollama', apiKey: 'secret:TEST_KEY', models: ['qwen3:4b', 'llama3.1:8b'] },
            ],
          },
          FetchHttpClient.layer,
        ),
      ]).pipe(Effect.provide(memoryUsageStore))
      const listed = yield* kernel.invoke(modelsList, { provider: 'ollama' })
      expect(listed.map(model => [model.id, model.available])).toEqual([
        ['ollama/llama3.1:8b', true],
        ['ollama/qwen3:4b', true],
      ])
    }),
  )

  // The providers read `currentSettings` in their own setup: without ModelsConfig there, every model is unavailable and
  // `notre models list` answers "no account" for an account that a turn then uses (the CLI wires providers through here).
  it.effect('a configured account marks its models available through the plugins this function wires', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        usagePlugin,
        ...modelsPlugins(
          {
            accounts: [account('opencode-go', 'mine'), account('anthropic', 'work')],
          },
          FetchHttpClient.layer,
        ),
      ]).pipe(Effect.provide(memoryUsageStore))
      const listed = yield* kernel.invoke(modelsList, {})
      const available = new Map(listed.map(model => [model.id, model.available]))
      expect(available.get('opencode-go/deepseek-v4.1-flash')).toBe(true)
      expect(available.get('anthropic/claude-haiku-4-5')).toBe(true)
      expect(available.get('deepseek/deepseek-chat')).toBe(false)
    }),
  )

  // Owner round 51: an agent's fallback menu offered Mistral's six models and one OpenCode Go model, because the
  // OpenCode Go provider listed its single hand row. A plan key reaches every model the plan serves.
  it.effect('an OpenCode Go key lists every model of the plan, from the bundled catalog', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin, ...modelsPlugins({ accounts: [account('opencode-go', 'mine')] }, FetchHttpClient.layer)]).pipe(
        Effect.provide(memoryUsageStore),
      )
      const plan = (yield* kernel.invoke(modelsList, {})).filter(model => model.provider === 'opencode-go')
      expect(plan.length).toBeGreaterThan(10)
      expect(plan.every(model => model.available)).toBe(true)
      expect(plan.map(model => model.id)).toContain('opencode-go/kimi-k3')
      expect(new Set(plan.map(model => model.id)).size).toBe(plan.length)
      const scoped = yield* kernel.invoke(modelsList, { provider: 'mistral' })
      expect(scoped.some(model => model.provider === 'opencode-go')).toBe(false)
    }),
  )

  // Round 51 follow-up: the plan's catalog rows carry pay-as-you-go list prices, and the cheapest of them (a contributor
  // preview) became the recommendation. Inside a flat plan every row costs the same: the curated row leads.
  it.effect('a flat plan recommends its curated model, never its cheapest catalog row', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin, ...modelsPlugins({ accounts: [account('opencode-go', 'mine')] }, FetchHttpClient.layer)]).pipe(
        Effect.provide(memoryUsageStore),
      )
      const plan = (yield* kernel.invoke(modelsList, {})).filter(model => model.provider === 'opencode-go')
      expect(plan.filter(model => model.plan === 'curated').map(model => model.id)).toEqual(['opencode-go/deepseek-v4.1-flash'])
      expect(plan.every(model => model.plan !== undefined)).toBe(true)
      const recommendation = yield* kernel.invoke(modelsRecommend, {})
      expect(recommendation.recommended).toBe('opencode-go/deepseek-v4.1-flash')
      // The catalog rows follow by capability tier: the dearer list price first.
      const catalog = recommendation.choices.filter(id => plan.some(model => model.id === id && model.plan === 'catalog'))
      const listPrice = (id: string) => {
        const price = plan.find(model => model.id === id)?.price
        return price === null || price === undefined ? 0 : price.inputPerMillion + price.outputPerMillion
      }
      expect(catalog.map(listPrice)).toEqual(catalog.map(listPrice).toSorted((left, right) => right - left))
    }),
  )

  // Settings › Secrets › Add for a provider… pre-fills the variable a provider's key is read from.
  it.effect('models.providers names the variable each provider reads its key from', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin, ...modelsPlugins({ accounts: [account('anthropic', 'work')] }, FetchHttpClient.layer)]).pipe(
        Effect.provide(memoryUsageStore),
      )
      const providers = new Map((yield* kernel.invoke(modelsProviders, {})).map(provider => [provider.id, provider.keyVariable]))
      expect(providers.get('anthropic')).toBe('ANTHROPIC_API_KEY')
      expect(providers.get('openrouter')).toBe('OPENROUTER_API_KEY')
      expect(providers.get('opencode-go')).toBe('OPENCODE_GO_API_KEY')
    }),
  )
})
