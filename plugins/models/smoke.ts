/**
 * Opt-in smoke test against a real provider. Never run by `pnpm test`.
 *
 *   ANTHROPIC_API_KEY=… node plugins/models/smoke.ts
 *   SMOKE_MODEL=deepseek/deepseek-chat DEEPSEEK_API_KEY=… node plugins/models/smoke.ts
 *
 * Streams one answer that should call the offered tool, prints every part, the recorded usage, and then the token
 * estimate `src/provider.ts` bills with next to the input tokens the provider measured (plans/17 X5).
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { makeKernel } from '@notrecode/kernel/kernel'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage/plugin'
import { usageReport } from '@notrecode/runtime-contracts/usage'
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
  ModelRequest,
} from './src/index.ts'

const candidates = [
  { provider: 'anthropic', env: 'ANTHROPIC_API_KEY', model: 'anthropic/claude-haiku-4-5' },
  { provider: 'openai', env: 'OPENAI_API_KEY', model: 'openai/gpt-5.4-mini' },
  { provider: 'deepseek', env: 'DEEPSEEK_API_KEY', model: 'deepseek/deepseek-chat' },
  { provider: 'openrouter', env: 'OPENROUTER_API_KEY', model: 'openrouter/qwen/qwen3-coder' },
] as const

/**
 * `promptCharacters` in `src/provider.ts`, the input of its 4 chars/token estimate: kept in step by hand because the
 * estimate is what X5 compares with the provider's own count, and the two must be the same number.
 */
const promptCharacters = (request: ModelRequest) =>
  (request.system?.length ?? 0) + request.messages.reduce((total, message) => total + JSON.stringify(message.content).length, 0)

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
  const request: ModelRequest = {
    model: chosen.model,
    system: 'You are terse.',
    maxOutputTokens: 512,
    messages: [{ role: 'user', content: 'Say hello in five words, then call get_time with timezone "Europe/Paris".' }],
    tools: [
      {
        name: 'get_time',
        description: 'Current time in a timezone',
        parameters: { type: 'object', properties: { timezone: { type: 'string' } }, required: ['timezone'] },
      },
    ],
  }
  yield* Console.log(`→ ${chosen.model}`)
  // The input tokens the provider measured, read off its Finish part: 0 when it reported none.
  let measured = 0
  yield* kernel.stream(modelsInvoke, request).pipe(
    Stream.runForEach(part => {
      if (part._tag === 'Finish') measured = part.usage.inputTokens
      return Console.log(JSON.stringify(part))
    }),
  )
  const report = yield* kernel.invoke(usageReport, { groupBy: 'model' })
  yield* Console.log(`usage: ${JSON.stringify(report.groups)}`)
  yield* Console.log(`estimate: ${Math.ceil(promptCharacters(request) / 4)} measured: ${measured}`)
}).pipe(Effect.scoped)

NodeRuntime.runMain(program)
