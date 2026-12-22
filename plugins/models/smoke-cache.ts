/**
 * Opt-in cache smoke against a real provider. Never run by `pnpm test`.
 *
 *   DEEPSEEK_API_KEY=… node plugins/models/smoke-cache.ts
 *   SMOKE_MODEL=anthropic/claude-haiku-4-5 ANTHROPIC_API_KEY=… node plugins/models/smoke-cache.ts
 *
 * Sends one ≥ 2 048-token prefix twice, unchanged, and prints both finishes' usage (`usage call <n>: {…}`). The second
 * call's `cachedTokens` is what `models/deepseek-cache` and `models/anthropic-cache` (plans/17 CX1, CX2) require to be
 * above zero: DeepSeek caches a repeated prefix automatically, Anthropic writes the breakpoints `src/anthropic.ts` marks.
 *
 * The prefix is fixed prose rather than a short sentence because Anthropic silently skips its cache under the minimum
 * cacheable prefix (2 048 tokens on haiku), which would look like a broken cache instead of a too-short prompt.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { makeKernel } from '@notrecode/kernel/kernel'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage/plugin'
import { Config, Console, Effect, Layer, Option, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import {
  anthropicProvider,
  deepseekProvider,
  envSecrets,
  modelsConfig,
  modelsInvoke,
  modelsPlugin,
  openAiProvider,
  openRouterProvider,
  providerOf,
  type TokenUsage,
} from './src/index.ts'

const candidates = [
  { provider: 'anthropic', env: 'ANTHROPIC_API_KEY', model: 'anthropic/claude-haiku-4-5' },
  { provider: 'openai', env: 'OPENAI_API_KEY', model: 'openai/gpt-5.4-mini' },
  { provider: 'deepseek', env: 'DEEPSEEK_API_KEY', model: 'deepseek/deepseek-flash' },
  { provider: 'openrouter', env: 'OPENROUTER_API_KEY', model: 'openrouter/qwen/qwen3-coder' },
] as const

/** One paragraph of the prefix, in ordinary prose: ~430 characters, so ~108 tokens of the 4 chars/token estimate. */
const paragraph =
  'A cache hit is only visible in the provider bill. The harness streams every part of an answer through one operation, so the finish that closes a turn carries the tokens the provider measured: what it read, what it wrote, and what it served from the cache it keeps between calls with the same prefix.'

/** 24 paragraphs: ~10 600 characters, ~2 650 tokens, above every provider's minimum cacheable prefix. */
const prefix = Array.from({ length: 24 }, (_, index) => `Note ${index + 1}. ${paragraph}`).join('\n\n')

const program = Effect.gen(function* () {
  const requested = yield* Config.option(Config.String('SMOKE_MODEL'))
  const available = yield* Effect.filter(candidates, candidate => Effect.map(Config.option(Config.String(candidate.env)), Option.isSome))
  const chosen = Option.match(requested, {
    onNone: () => available[0],
    onSome: model => {
      const account = available.find(candidate => candidate.provider === providerOf(model))
      return account && { ...account, model }
    },
  })
  if (!chosen) {
    yield* Console.log(
      `No provider key set. Export one of ${candidates.map(candidate => candidate.env).join(', ')} (and optionally SMOKE_MODEL=provider/model).`,
    )
    return
  }
  const settings = { accounts: [{ id: 'smoke', provider: chosen.provider, apiKey: `secret:${chosen.env}` }] }
  const kernel = yield* makeKernel([usagePlugin, modelsPlugin(), anthropicProvider(), openAiProvider(), deepseekProvider(), openRouterProvider()]).pipe(
    Effect.provide(Layer.mergeAll(memoryUsageStore, modelsConfig(settings), envSecrets, FetchHttpClient.layer)),
  )
  const request = {
    model: chosen.model,
    system: 'You are terse.',
    maxOutputTokens: 16,
    messages: [{ role: 'user', content: `${prefix}\n\nReply with the single word: cached.` }],
  } as const
  /** The one call: the same request, so the only difference the provider sees is the cache it filled last time. */
  const usageOfCall = Effect.gen(function* () {
    let usage: TokenUsage | undefined
    yield* kernel.stream(modelsInvoke, request).pipe(
      Stream.runForEach(part => {
        if (part._tag === 'Finish') usage = part.usage
        return Effect.void
      }),
    )

    return usage
  })
  yield* Console.log(`→ ${chosen.model} ×2 over ${prefix.length} characters`)
  const first = yield* usageOfCall
  yield* Console.log(`usage call 1: ${JSON.stringify(first)}`)
  const second = yield* usageOfCall
  yield* Console.log(`usage call 2: ${JSON.stringify(second)}`)
}).pipe(Effect.scoped)

NodeRuntime.runMain(program)
