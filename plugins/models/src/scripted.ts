import { Duration, Effect, Stream } from 'effect'
import { AiError, LanguageModel, type Prompt, type Response } from 'effect/ai'
import type { ModelRequest, Price } from './contracts.ts'
import type { ScriptedFailure, ScriptedStep, ScriptedTurn } from './settings.ts'
import { apiEfforts, defineProvider } from './provider.ts'

export interface ScriptedOptions {
  /** Provider prefix; models are `<provider>/<name>`. Defaults to `scripted`. */
  readonly provider?: string
  /** Model names to list. Any name under the prefix is served. Defaults to `['default']`. */
  readonly models?: ReadonlyArray<string>
  readonly price?: Price
  readonly turns: ReadonlyArray<ScriptedStep>
  /** Start the script over once every turn was played, instead of failing the next call. Default false. */
  readonly repeat?: boolean
  /** Models under the prefix read images (`models.list` marks them), so image attachments reach the prompt as file parts. Default false. */
  readonly vision?: boolean
  /** Sees the Effect AI prompt each call sends, after attachments were converted: what a real provider would encode. */
  readonly onPrompt?: (prompt: Prompt.Prompt) => void
}

const retryAfterHeader = (seconds: number | undefined) => (seconds === undefined ? {} : { 'retry-after': String(seconds) })

const reasonFor = (turn: ScriptedTurn, failure: ScriptedFailure): AiError.AiErrorReason => {
  switch (failure) {
    case 'rate-limited':
      return new AiError.RateLimitError(turn.retryAfterSeconds === undefined ? {} : { retryAfter: Duration.seconds(turn.retryAfterSeconds) })
    case 'overloaded':
      return new AiError.InternalProviderError({
        description: 'Overloaded',
        http: { response: { status: 529, headers: retryAfterHeader(turn.retryAfterSeconds) } },
      })
    case 'server':
      return new AiError.InternalProviderError({ description: 'Internal server error', http: { response: { status: 500, headers: {} } } })
    case 'auth':
      return new AiError.AuthenticationError({ kind: 'InvalidKey' })
    case 'quota':
      return new AiError.QuotaExhaustedError({})
    case 'invalid-request':
      return new AiError.InvalidRequestError({ description: 'scripted invalid request' })
    case 'context-length':
      return new AiError.InvalidRequestError({ description: "This model's maximum context length is 128000 tokens; the prompt is too long" })
  }
}

const providerError = (turn: ScriptedTurn, failure: ScriptedFailure) =>
  AiError.make({ module: 'ScriptedModels', method: 'streamText', reason: reasonFor(turn, failure) })

const partsOf = (turn: ScriptedTurn, index: number): Array<Response.StreamPartEncoded> => {
  const parts: Array<Response.StreamPartEncoded> = []
  if (turn.reasoning && turn.reasoning.length > 0) {
    parts.push({ type: 'reasoning-start', id: `r${index}` })
    for (const delta of turn.reasoning) parts.push({ type: 'reasoning-delta', id: `r${index}`, delta })
    parts.push({ type: 'reasoning-end', id: `r${index}` })
  }
  if (turn.text && turn.text.length > 0) {
    parts.push({ type: 'text-start', id: `t${index}` })
    for (const delta of turn.text) parts.push({ type: 'text-delta', id: `t${index}`, delta })
    parts.push({ type: 'text-end', id: `t${index}` })
  }
  for (const [position, call] of (turn.toolCalls ?? []).entries())
    parts.push({ type: 'tool-call', id: call.id ?? `call-${index}-${position}`, name: call.name, params: call.params, providerExecuted: false })
  return parts
}

const finishOf = (turn: ScriptedTurn): Response.StreamPartEncoded => ({
  type: 'finish',
  reason: (turn.toolCalls?.length ?? 0) > 0 ? 'tool-calls' : 'stop',
  usage: turn.usage
    ? {
        inputTokens: { total: turn.usage.inputTokens, cacheRead: turn.usage.cachedTokens ?? 0 },
        outputTokens: { total: turn.usage.outputTokens, reasoning: turn.usage.reasoningTokens ?? 0 },
      }
    : { inputTokens: {}, outputTokens: {} },
})

/**
 * A deterministic provider: each call replays the next turn, through the same Effect AI `LanguageModel` path real
 * providers use (encoded stream parts, decoding against the request's tools, usage, error classification). Used by
 * tests and by agent-loop tests; turns are shared by every model under the prefix, in call order.
 */
export const scriptedModels = (options: ScriptedOptions) => {
  const provider = options.provider ?? 'scripted'
  let next = 0
  const take = (request: ModelRequest) =>
    Effect.sync(() => {
      const index = next++
      const step = options.turns[options.repeat === true && options.turns.length > 0 ? index % options.turns.length : index]
      if (step === undefined) return { index, turn: undefined }
      return { index, turn: typeof step === 'function' ? step(request) : step }
    })

  return defineProvider({
    id: provider,
    version: '1.0.0',
    needsAccount: false,
    // Unset and `false` mean the same thing here (`provider.ts` reads `spec.vision === true`), so the spec is always explicit.
    vision: options.vision === true,
    efforts: apiEfforts,
    catalog: (options.models ?? ['default']).map(name => ({ name, price: options.price })),
    languageModel: call =>
      LanguageModel.make({
        generateText: () =>
          Effect.fail(
            AiError.make({
              module: 'ScriptedModels',
              method: 'generateText',
              reason: new AiError.InvalidUserInputError({ description: 'models.invoke streams; generateText is not scripted' }),
            }),
          ),
        streamText: providerOptions =>
          Stream.unwrap(
            Effect.map(take(call.request), ({ index, turn }) => {
              options.onPrompt?.(providerOptions.prompt)
              if (turn === undefined)
                return Stream.fail(
                  AiError.make({
                    module: 'ScriptedModels',
                    method: 'streamText',
                    reason: new AiError.InvalidUserInputError({ description: `script exhausted after ${index} turns; add a turn for this call` }),
                  }),
                )
              if (turn.fail) return Stream.fail(providerError(turn, turn.fail))
              const parts = Stream.fromIterable(partsOf(turn, index))
              if (turn.failAfterParts) return Stream.concat(parts, Stream.fail(providerError(turn, turn.failAfterParts)))
              return Stream.concat(parts, Stream.make(finishOf(turn)))
            }),
          ),
      }),
  })
}

/**
 * What the offline fallback answers: no model can be reached, so it names the two commands that recover, in the user's
 * own words. It used to enumerate the provider logins it believed in (Claude Code, Codex, OpenCode, Copilot), which was
 * wrong on a machine whose only login is Mistral Vibe and a dead end either way; `notre models recommend` reads what is
 * actually there instead.
 */
const offlineReply =
  'No model account is set up yet, so this is the offline fallback answering. Run `notre setup` to adopt a sign-in or add an API key, then `notre models recommend` to see what can answer, and ask again.'

/**
 * `offline/default`: the model a fresh installation falls back to when no provider is reachable. Every call answers
 * `offlineReply`, free and without a network, so a first thread works and tells the user how to add a real model.
 */
export const offlineModels = () => scriptedModels({ provider: 'offline', turns: [{ text: [offlineReply] }], repeat: true })
