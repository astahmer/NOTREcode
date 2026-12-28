import { Efforts, type ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { contribute } from '@notrecode/kernel/contribution'
import { invoke, type Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Cause, Clock, Effect, Exit, Match, Option, Redacted, Ref, Result, Schema, Stream } from 'effect'
import { type AiError, LanguageModel, type Prompt, type Response, Tool, type Toolkit } from 'effect/ai'
import { type Account } from './contracts.ts'
import { currentSettings } from './config.ts'
import {
  type Finish,
  type FinishReason,
  type ModelMessage,
  ModelError,
  type ModelErrorReason,
  modelNameOf,
  modelsAccount,
  type ModelPart,
  type ModelRequest,
  modelsInvoke,
  modelsList,
  type Price,
  type TokenUsage,
  type ToolSpec,
  type UserAttachment,
} from './contracts.ts'
import { Base64 } from 'effect/encoding'
import { fromAiError, scrub } from './errors.ts'
import { boundStalls, streamTimeoutDefaults } from './stream-stall.ts'
import { Secrets } from './secrets.ts'

/** The error payload a provider puts in a 200 stream's error part: OpenAI Response error events, Anthropic error events or a bare message. */
const StreamCode = Schema.Union([Schema.String, Schema.Number])
const StreamErrorPayload = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(StreamCode),
  type: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
  statusCode: Schema.optionalKey(Schema.Number),
  raw_status_code: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  error: Schema.optionalKey(
    Schema.Union([
      Schema.String,
      Schema.Struct({ message: Schema.optionalKey(Schema.String), type: Schema.optionalKey(Schema.String), code: Schema.optionalKey(StreamCode) }),
    ]),
  ),
})
const decodeStreamError = Schema.decodeUnknownOption(StreamErrorPayload)

/** The first rule that matches an error part's status and words names its reason; none matching reads `unknown`. */
const streamErrorRules: ReadonlyArray<{ readonly reason: ModelErrorReason; readonly matches: (status: number | undefined, words: string) => boolean }> = [
  { reason: 'rate-limited', matches: (status, words) => status === 429 || /rate.?limit|too many requests|\b429\b/iu.test(words) },
  {
    reason: 'overloaded',
    matches: (status, words) => status === 503 || status === 529 || /overload|server_is_overloaded|\b503\b|\b529\b/iu.test(words),
  },
  { reason: 'server', matches: status => status !== undefined && status >= 500 && status <= 599 },
  { reason: 'quota', matches: (_status, words) => /quota|insufficient_quota|usage limit/iu.test(words) },
  { reason: 'context-length', matches: (_status, words) => /context[ _-]?length|too long/iu.test(words) },
]

/**
 * Classifies an error part inside a 200 stream by its type, code and status, so an overloaded or rate-limited stream is
 * the same retryable failure as an HTTP 529 or 429 instead of an unknown error the loop never retries.
 */
const streamError = (input: {
  readonly payload: unknown
  readonly model: string
  readonly provider: string
  readonly secrets: ReadonlyArray<Redacted.Redacted<string>>
}): ModelError => {
  const decoded = decodeStreamError(input.payload)
  const value = decoded._tag === 'Some' ? decoded.value : undefined
  const nested = typeof value?.error === 'object' && value.error !== null && !Array.isArray(value.error) ? value.error : undefined
  const code = value?.code ?? nested?.code
  const rawStatus = value?.status ?? value?.statusCode ?? value?.raw_status_code ?? undefined
  const status = rawStatus !== undefined && Number.isInteger(rawStatus) ? rawStatus : undefined
  const detail = value?.message ?? nested?.message ?? (typeof value?.error === 'string' ? value.error : undefined)
  const words = [String(code ?? ''), value?.type, nested?.type, nested?.code === undefined ? undefined : String(nested.code), detail, status ?? '']
    .filter(part => part !== undefined)
    .join(' ')
  const reason = streamErrorRules.find(rule => rule.matches(status, words))?.reason ?? 'unknown'
  const label = code === undefined ? '' : ` (${String(code)})`
  const clipped = detail === undefined ? '' : `: ${detail.length > 240 ? `${detail.slice(0, 237)}…` : detail}`
  const message = scrub(`${input.provider} reported an error mid-stream${label}${clipped}`, input.secrets)
  const fields = {
    model: input.model,
    provider: input.provider,
    reason,
    message,
    hint: reason === 'unknown' ? 'Retry the turn; if it keeps failing, switch models.' : 'Retry the turn.',
  }
  return new ModelError(status === undefined ? fields : { ...fields, status })
}

/**
 * The efforts a provider plugin sends over an API. A provider's newer levels (`xhigh`, `max`) are not listed: which
 * models take them is not in the model catalog yet, and a request naming one a model refuses fails.
 */
export const apiEfforts = ['low', 'medium', 'high'] as const satisfies ReadonlyArray<ReasoningEffort>
type ApiEffort = (typeof apiEfforts)[number]

export interface CatalogEntry {
  /** A short description published by the provider for this exact id. */
  readonly description?: string | undefined
  /** The provider's own model name, without the provider prefix. */
  readonly name: string
  /** Default price; `models.prices` in the settings overrides it. */
  readonly price?: Price | undefined
  /** The model reads images and PDFs. Default false: attachments of those types reach it as a text description. */
  readonly vision?: boolean | undefined
}

/** What a provider gets to build the language model for one call. */
export interface ProviderCall {
  /** The provider's own model name (`claude-opus-4`), not the prefixed id. */
  readonly model: string
  readonly request: ModelRequest
  /** The request's reasoning effort within the provider's `efforts`; undefined sends none. */
  readonly effort: ApiEffort | undefined
  readonly account: Account | undefined
  readonly apiKey: Redacted.Redacted<string> | undefined
}

export interface ProviderSpec<R> {
  /** The model id prefix this provider serves, also its `matchKey`. */
  readonly id: string
  readonly version: string
  readonly catalog: ReadonlyArray<CatalogEntry>
  /** False for providers that need no credentials (scripted, local servers). */
  readonly needsAccount: boolean
  /** The variable its key is conventionally read from; `<ID>_API_KEY` when left out. */
  readonly keyVariable?: string
  /**
   * Its own list as read (`listModels`) names every model it serves, so a model missing from it is gone. Only the read
   * rows say so: the kept `catalog`, which answers before a read, without an account and whenever a read fails, is curated.
   * Default false: an aggregator, a local or OpenAI-compatible server, or a kept catalog may leave models out.
   */
  readonly completeList?: boolean
  /** Its models run only where a person chose them, so none is recommended or offered as a start (`ModelInfo.onlyByChoice`). Default false. */
  readonly onlyByChoice?: boolean
  /** Vision for models the catalog does not list (every Claude model reads images). Default false. */
  readonly vision?: boolean
  /** The reasoning efforts it sends for its models; a request naming another runs at the nearest. Default: none is sent. */
  readonly efforts?: ReadonlyArray<ApiEffort> | undefined
  readonly languageModel: (call: ProviderCall) => Effect.Effect<LanguageModel.LanguageModel, never, R>
  /**
   * The provider's own list of the models the paying account can call (`GET /models`), read for `models.list { read:
   * true }`. It replaces `catalog` in the listing while it is fresh; `catalog` stays the list kept by hand, which answers
   * before any read, without an account, and whenever a read fails. Absent: `catalog` is the only list.
   */
  readonly listModels?: ((call: Omit<ProviderCall, 'model' | 'request' | 'effort'>) => Effect.Effect<ReadonlyArray<CatalogEntry>, unknown, R>) | undefined
  /** Rewrites the converted prompt before the call: provider options such as cache breakpoints. Default: unchanged. */
  readonly preparePrompt?: (prompt: Array<Prompt.MessageEncoded>, request: ModelRequest) => Array<Prompt.MessageEncoded>
  /**
   * Supplies the bearer for one turn or one list read, instead of resolving the account's `apiKey` reference. It runs
   * after the account is chosen and before anything is sent, so a provider can refuse a call (or renew a short-lived
   * token) there. The result still goes through the same error scrubbing as a resolved key. Absent: `apiKey` is resolved.
   */
  readonly credential?: (call: {
    readonly model: string
    readonly purpose: 'turn' | 'list'
    readonly account: Account
  }) => Effect.Effect<Redacted.Redacted<string>, ModelError, R>
  /**
   * The provider's own words for a failure of its stream, asked before the shared mapping; `undefined` keeps that mapping.
   * Its message and hint are scrubbed of the call's credential like any other.
   */
  readonly failure?: (error: AiError.AiError, call: { readonly model: string }) => ModelError | undefined
}

/** Types every vision provider here (Anthropic, OpenAI, chat completions) accepts as a file part. */
const viewableTypes: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'])
const maxInlineTextChars = 50_000

const describe = (attachment: UserAttachment, why: string) =>
  `[attachment ${attachment.imageRef === undefined ? '' : `${attachment.imageRef}: `}${attachment.name ?? (attachment._tag === 'Ref' ? attachment.uri : 'file')} (${attachment.mediaType}) not shown: ${why}]`

const inlineText = (attachment: Extract<UserAttachment, { _tag: 'File' }>): string | undefined => {
  const decoded = Base64.decode(attachment.data)
  if (Result.isFailure(decoded)) return undefined
  const text = new TextDecoder().decode(decoded.success)
  const clipped = text.length > maxInlineTextChars ? `${text.slice(0, maxInlineTextChars)}\n[…${text.length - maxInlineTextChars} characters omitted]` : text
  return `<file name="${attachment.name ?? 'attachment'}" type="${attachment.mediaType}">\n${clipped}\n</file>`
}

/** One user attachment as prompt parts: a file part a vision model can read, inlined text, or a description with a hint. */
const attachmentPart = (attachment: UserAttachment, options: { readonly vision: boolean; readonly model: string }): Prompt.UserMessagePartEncoded => {
  if (attachment._tag === 'Ref')
    return { type: 'text', text: describe(attachment, `${attachment.uri} was not resolved; enable the plugin that stores it (artifacts)`) }
  if (viewableTypes.has(attachment.mediaType)) {
    if (options.vision) return { type: 'file', mediaType: attachment.mediaType, data: attachment.data, fileName: attachment.name }
    return { type: 'text', text: describe(attachment, `${options.model} cannot read images or PDFs; switch to a model with vision (models.list marks them)`) }
  }
  const text = attachment.mediaType.startsWith('text/') || attachment.mediaType === 'application/json' ? inlineText(attachment) : undefined
  return { type: 'text', text: text ?? describe(attachment, 'this file type cannot be sent to a model; attach it as text, an image or a PDF') }
}

const toPrompt = (
  system: string | undefined,
  messages: ReadonlyArray<ModelMessage>,
  target: { readonly vision: boolean; readonly model: string },
): Array<Prompt.MessageEncoded> => {
  const converted = messages.map((message): Prompt.MessageEncoded => {
    switch (message.role) {
      case 'user':
        return {
          role: 'user',
          content: [
            { type: 'text', text: message.content },
            ...(message.attachments ?? []).flatMap((attachment): ReadonlyArray<Prompt.UserMessagePartEncoded> => {
              const part = attachmentPart(attachment, target)
              return part.type === 'file' && attachment.imageRef !== undefined
                ? [{ type: 'text', text: `${attachment.imageRef}: the following image` }, part]
                : [part]
            }),
          ],
        }
      case 'assistant':
        return {
          role: 'assistant',
          content: message.content.map(part =>
            Match.valueTags(part, {
              Text: (text): Prompt.AssistantMessagePartEncoded => ({ type: 'text', text: text.text }),
              Reasoning: (reasoning): Prompt.AssistantMessagePartEncoded => ({ type: 'reasoning', text: reasoning.text }),
              ToolCall: (call): Prompt.AssistantMessagePartEncoded => ({
                type: 'tool-call',
                id: call.id,
                name: call.name,
                params: call.params,
                providerExecuted: false,
              }),
            }),
          ),
        }
      case 'tool':
        return {
          role: 'tool',
          content: message.content.map(part => ({ type: 'tool-result', id: part.id, name: part.name, result: part.result, isFailure: part.isError })),
        }
    }
  })
  return system === undefined ? converted : [{ role: 'system', content: system }, ...converted]
}

/** Tool calls are returned to the caller (the agent loop runs them as operations), never executed here. */
// Specs come from `Schema.toJsonSchemaDocument`, which leaves optional keys out of `required`, so strict mode would refuse them.
const jsonTool = (spec: ToolSpec) => Tool.dynamic(spec.name, { description: spec.description, parameters: spec.parameters }).annotate(Tool.Strict, false)
type JsonTool = ReturnType<typeof jsonTool>

const toToolkit = (request: ModelRequest): Toolkit.WithHandler<Record<string, JsonTool>> | undefined => {
  const specs = request.tools ?? []
  if (specs.length === 0) return undefined
  const tools: Record<string, JsonTool> = {}
  for (const spec of specs) tools[spec.name] = jsonTool(spec)
  return { tools, handle: name => Effect.die(`tool ${String(name)} is resolved by the caller, not by models.invoke`) }
}

const finishReason = (reason: Response.FinishReason): FinishReason => {
  switch (reason) {
    case 'stop':
    case 'length':
    case 'tool-calls':
    case 'content-filter':
    case 'error':
      return reason
    default:
      return 'other'
  }
}

/** Rough token estimate (4 characters per token) for providers that report no usage; marked `measured: false`. */
const estimateTokens = (characters: number) => Math.ceil(characters / 4)

/**
 * The output kinds a waiting user can read. A finish, an empty delta or a tool-call fragment is not one: the first
 * nonempty text or reasoning delta, or a decoded tool call the caller will run, ends the wait.
 */
type FirstEventKind = 'text' | 'reasoning' | 'tool'

const firstEventKind = (part: ModelPart): FirstEventKind | undefined =>
  Match.valueTags(part, {
    TextDelta: (text): FirstEventKind | undefined => (text.delta.length > 0 ? 'text' : undefined),
    ReasoningDelta: (reasoning): FirstEventKind | undefined => (reasoning.delta.length > 0 ? 'reasoning' : undefined),
    ToolCall: (): FirstEventKind | undefined => 'tool',
    Finish: () => undefined,
  })

/** Elapsed whole milliseconds on the monotonic clock: the only arithmetic `models.firstUsefulEventTiming` reports. */
const elapsedMillis = (startedAt: bigint, now: bigint) => Math.round(Number(now - startedAt) / 1_000_000)

const promptCharacters = (request: ModelRequest) =>
  (request.system?.length ?? 0) + request.messages.reduce((total, message) => total + JSON.stringify(message.content).length, 0)

interface Counted {
  readonly usage: TokenUsage
  readonly measured: boolean
}

const usageOf = (usage: Response.Usage, estimate: { readonly input: number; readonly output: number }): Counted => {
  const input = usage.inputTokens
  const output = usage.outputTokens
  const measured = input.total !== undefined || output.total !== undefined
  const cachedTokens = input.cacheRead ?? 0
  const cacheWriteTokens = input.cacheWrite ?? 0
  const inputTokens = input.total ?? (input.uncached === undefined ? undefined : input.uncached + cachedTokens + cacheWriteTokens)
  return {
    measured,
    usage: {
      inputTokens: inputTokens ?? estimate.input,
      cachedTokens,
      cacheWriteTokens,
      outputTokens: output.total ?? estimate.output,
      reasoningTokens: output.reasoning ?? 0,
    },
  }
}

/** Anthropic prices a 5-minute cache write at 1.25× base input; a provider that prices it differently sets the field. */
const cacheWritePrice = (price: Price) => price.cacheWritePerMillion ?? Math.round(price.inputPerMillion * 1.25)

/** A cache read costs the cached price; a cache write costs its own, above the uncached price. */
const costMicros = (usage: TokenUsage, price: Price | undefined): number => {
  if (price === undefined) return 0
  const uncached = Math.max(0, usage.inputTokens - usage.cachedTokens - usage.cacheWriteTokens)
  const cachedPrice = price.cachedInputPerMillion ?? price.inputPerMillion
  return Math.round(
    (uncached * price.inputPerMillion +
      usage.cachedTokens * cachedPrice +
      usage.cacheWriteTokens * cacheWritePrice(price) +
      usage.outputTokens * price.outputPerMillion) /
      1_000_000,
  )
}

const decodeJson = Schema.decodeUnknownEffect(Schema.Json)

/** Prices are published in dollars per million tokens; usage counts micro-dollars. */
export const dollarsPerMillion = (input: number, output: number, cachedInput: number): Price => ({
  inputPerMillion: Math.round(input * 1_000_000),
  outputPerMillion: Math.round(output * 1_000_000),
  cachedInputPerMillion: Math.round(cachedInput * 1_000_000),
})

/** How long a provider's own model list stands for its catalog before the next `read: true` asks again. */
const modelListTtlMs = 10 * 60_000

/** Bound on one model list read: a provider that does not answer keeps its kept catalog, never a hung listing. */
const modelListTimeout = '5 seconds'

/** The environment alias a provider's account key reads by default: `opencode-go` → `secret:OPENCODE_GO_API_KEY` (a Schema-valid reference). */
const keyVariableOf = <R>(spec: ProviderSpec<R>): string | null =>
  spec.needsAccount ? (spec.keyVariable ?? `${spec.id.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_API_KEY`) : null

/**
 * A provider is a plugin contributing the `models.invoke` impl for its prefix (`match.keys`) and its catalog to
 * `models.list`. It only builds an Effect AI `LanguageModel`; prompt conversion, tool specs, part mapping, error
 * classification, cost and the `model call` span are shared here.
 */
export const defineProvider = <R = never>(spec: ProviderSpec<R>) =>
  definePlugin({
    id: `models-${spec.id}`,
    version: spec.version,
    setup: Effect.gen(function* () {
      const settings = yield* currentSettings
      const secrets = yield* Effect.serviceOption(Secrets)
      const services = yield* Effect.context<R>()
      const prices = new Map<string, Price>(spec.catalog.flatMap(entry => (entry.price ? [[`${spec.id}/${entry.name}`, entry.price] as const] : [])))
      const priceOf = (model: string) => settings.prices?.[model] ?? prices.get(model)
      const configured = settings.accounts?.some(candidate => candidate.provider === spec.id) === true
      const visionOf = new Map(
        spec.catalog.map(entry => [`${spec.id}/${entry.name}`, settings.vision?.[`${spec.id}/${entry.name}`] ?? entry.vision ?? spec.vision === true]),
      )
      const spanAttributes = (request: ModelRequest) => ({ 'model.id': request.model, 'model.provider': spec.id })
      /** Opt-in (`models.firstUsefulEventTiming`): one first-event timestamp per provider attempt. */
      const timingFirstEvent = settings.firstUsefulEventTiming === true

      /** `models.account` decides who pays: the settings by default, an account plugin when one is loaded. */
      const accountFor = (request: Pick<ModelRequest, 'model' | 'account'>) =>
        spec.needsAccount
          ? invoke(
              modelsAccount,
              request.account === undefined
                ? { provider: spec.id, model: request.model }
                : { provider: spec.id, model: request.model, account: request.account },
            ).pipe(
              Effect.map(found => found ?? undefined),
              Effect.mapError(error =>
                error._tag === 'ModelError'
                  ? error
                  : new ModelError({
                      model: request.model,
                      provider: spec.id,
                      reason: 'missing-account',
                      message: `could not choose a ${spec.id} account (${error._tag}); check the account plugin, or configure models.accounts`,
                      hint: error.hint ?? 'Check the account plugin, or configure models.accounts.',
                    }),
              ),
            )
          : Effect.succeed(undefined)

      const resolveKey = (target: { readonly model: string }, account: Account | undefined, purpose: 'turn' | 'list') =>
        Effect.gen(function* () {
          if (!account) {
            if (!spec.needsAccount) return undefined
            return yield* new ModelError({
              model: target.model,
              provider: spec.id,
              reason: 'missing-account',
              message: `no ${spec.id} account is configured; add { id, provider: '${spec.id}', apiKey: 'secret:${keyVariableOf(spec)}' } to models.accounts, or add an API-key account with accounts.add (ai-accounts)`,
              hint: `Add a ${spec.id} account to models.accounts (notre onboarding walks through it), or accounts.add an API-key account.`,
            })
          }
          if (spec.credential !== undefined) return yield* spec.credential({ model: target.model, purpose, account }).pipe(Effect.provideContext(services))
          if (Option.isNone(secrets))
            return yield* new ModelError({
              model: target.model,
              provider: spec.id,
              reason: 'missing-account',
              message: `account ${account.id} needs a Secrets service; provide envSecrets (or another Secrets layer) at the entry point`,
              hint: 'Provide envSecrets (or another Secrets layer) at the entry point.',
            })
          return yield* secrets.value.resolve(account.apiKey).pipe(
            Effect.mapError(
              missing =>
                new ModelError({
                  model: target.model,
                  provider: spec.id,
                  reason: 'missing-account',
                  message: `account ${account.id}: ${missing.message}`,
                  hint: missing.message,
                }),
            ),
          )
        })

      const ownFailure = (error: AiError.AiError, target: { readonly model: string; readonly secrets: ReadonlyArray<Redacted.Redacted<string>> }) => {
        const own = spec.failure?.(error, { model: target.model })
        return own === undefined ? undefined : new ModelError({ ...own, message: scrub(own.message, target.secrets), hint: scrub(own.hint, target.secrets) })
      }

      const call = (request: ModelRequest): Stream.Stream<ModelPart, ModelError, Kernel> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const account = yield* accountFor(request)
            if (account) yield* Effect.annotateCurrentSpan({ 'model.account': account.id })
            const apiKey = yield* resolveKey(request, account, 'turn')
            const where = { model: request.model, provider: spec.id }
            // Read once per call, before the request: `fromAiError` turns an absolute `retry-after` date into a delay
            // against the failure instant, and the call start keeps that delay a little longer, never shorter. It cannot
            // be read at failure time inside the stream: catching there would carry the provider's raw error (and any
            // key it echoed) into the span cause.
            const now = yield* Clock.currentTimeMillis
            const target = { ...where, secrets: apiKey ? [apiKey] : [], now }
            const effort = request.reasoningEffort === undefined ? undefined : Efforts.within(request.reasoningEffort, spec.efforts ?? [])
            const model = yield* spec
              .languageModel({ model: modelNameOf(request.model), request, effort, account, apiKey })
              .pipe(Effect.provideContext(services))
            const estimate = { input: estimateTokens(promptCharacters(request)), outputCharacters: 0 }
            const toolkit = toToolkit(request)
            const converted = toPrompt(request.system, request.messages, {
              vision: visionOf.get(request.model) ?? settings.vision?.[request.model] ?? spec.vision === true,
              model: request.model,
            })
            const prompt = spec.preparePrompt === undefined ? converted : spec.preparePrompt(converted, request)
            // `models.firstUsefulEventTiming` reads a monotonic start next to the request, so the number it reports is the
            // provider's latency and not prompt conversion. `now` above stays the wall clock a retry-after is measured
            // against; this is the only other clock read, and only when the setting is on.
            const startedAt = timingFirstEvent ? yield* Clock.monotonicTimeNanos : undefined
            const toolCallValidation = request.acceptUnofferedToolCalls === true ? 'deferred' : 'strict'
            const parts = toolkit
              ? model.streamText({ prompt, toolkit, disableToolCallResolution: true, toolCallValidation })
              : model.streamText({ prompt, disableToolCallResolution: true, toolCallValidation })

            const convert = (part: Response.StreamPart<Record<string, JsonTool>, 'deferred'>): Effect.Effect<ReadonlyArray<ModelPart>, ModelError> => {
              switch (part.type) {
                case 'text-delta':
                  estimate.outputCharacters += part.delta.length
                  return Effect.succeed([{ _tag: 'TextDelta', delta: part.delta }])
                case 'reasoning-delta':
                  estimate.outputCharacters += part.delta.length
                  return Effect.succeed([{ _tag: 'ReasoningDelta', delta: part.delta }])
                case 'tool-call':
                  if (part.providerExecuted) return Effect.succeed([])
                  return decodeJson(part.params).pipe(
                    Effect.map((params): ReadonlyArray<ModelPart> => [{ _tag: 'ToolCall', id: part.id, name: part.name, params }]),
                    Effect.mapError(
                      () =>
                        new ModelError({
                          ...where,
                          reason: 'invalid-output',
                          message: `${request.model} sent tool ${part.name} arguments that are not JSON`,
                          hint: 'Retry the turn.',
                        }),
                    ),
                  )
                case 'finish': {
                  const counted = usageOf(part.usage, { input: estimate.input, output: estimateTokens(estimate.outputCharacters) })
                  const measuredFinish: Finish = {
                    _tag: 'Finish',
                    reason: finishReason(part.reason),
                    model: request.model,
                    provider: spec.id,
                    account: account?.id ?? null,
                    usage: counted.usage,
                    costMicros: costMicros(counted.usage, priceOf(request.model)),
                    measured: counted.measured,
                  }
                  const finish: Finish = effort === undefined ? measuredFinish : { ...measuredFinish, reasoningEffort: effort }
                  return Effect.as(
                    Effect.annotateCurrentSpan({
                      'usage.input_tokens': counted.usage.inputTokens,
                      'usage.cached_tokens': counted.usage.cachedTokens,
                      'usage.cache_write_tokens': counted.usage.cacheWriteTokens,
                      'usage.output_tokens': counted.usage.outputTokens,
                      'usage.cost_micros': finish.costMicros,
                      'finish.reason': finish.reason,
                    }),
                    [finish],
                  )
                }
                case 'error':
                  return Effect.fail(streamError({ payload: part.error, model: request.model, provider: spec.id, secrets: target.secrets }))
                default:
                  return Effect.succeed([])
              }
            }

            const firstByteMillis = settings.streamTimeouts?.firstByteMillis ?? streamTimeoutDefaults.firstByteMillis
            const idleMillis = settings.streamTimeouts?.idleMillis ?? streamTimeoutDefaults.idleMillis
            const emitted = parts.pipe(
              Stream.mapError((error: AiError.AiError) => ownFailure(error, target) ?? fromAiError(error, target)),
              boundStalls({
                firstByteMillis,
                idleMillis,
                onStall: phase => {
                  const millis = phase === 'first-byte' ? firstByteMillis : idleMillis
                  return Effect.fail(
                    new ModelError({
                      ...where,
                      reason: 'stalled',
                      message: `${request.model} sent nothing for ${millis / 1000}s (${phase === 'first-byte' ? 'before its first part' : 'idle between parts'})`,
                      hint: 'The step is retried; raise models.streamTimeouts if this model thinks silently for longer.',
                    }),
                  )
                },
              }),
              Stream.mapEffect(convert),
              Stream.flattenIterable,
            )
            // Off is the default, so an unset setting adds no tap, no finalizer and no clock read at all.
            if (startedAt === undefined) return emitted
            /** Marks the first useful event once per attempt; every later part, and the finish, adds nothing. */
            let firstKind: FirstEventKind | undefined
            const markFirstUseful = (part: ModelPart): Effect.Effect<void> =>
              Effect.suspend(() => {
                if (firstKind !== undefined) return Effect.void
                const kind = firstEventKind(part)
                if (kind === undefined) return Effect.void
                firstKind = kind
                return Clock.monotonicTimeNanos.pipe(
                  // The kind and the time only: model output, arguments and error text stay out of the span.
                  Effect.flatMap(now =>
                    Effect.annotateCurrentSpan({
                      'model.first_event.kind': kind,
                      'model.first_event.elapsed_ms': elapsedMillis(startedAt, now),
                    }),
                  ),
                )
              })
            /** An answer with no readable part is `empty`; a typed failure before one is `error`, never 0 ms. */
            const noteNoEvent = (exit: Exit.Exit<unknown, ModelError>): Effect.Effect<void> => {
              if (firstKind !== undefined) return Effect.void
              if (Exit.isSuccess(exit)) return Effect.annotateCurrentSpan({ 'model.first_event.outcome': 'empty' })
              // A caller that walked away cut the stream: it saw no answer, but nothing failed.
              return Cause.hasInterruptsOnly(exit.cause) ? Effect.void : Effect.annotateCurrentSpan({ 'model.first_event.outcome': 'error' })
            }
            return emitted.pipe(Stream.tap(markFirstUseful), Stream.onExit(noteNoEvent))
          }),
        ).pipe(Stream.withSpan('model call', { attributes: spanAttributes(request) }))

      const keyVariable = keyVariableOf(spec)
      const kept = new Map(spec.catalog.map(entry => [entry.name, entry]))
      const rowOf = (entry: CatalogEntry, read: boolean) => {
        const id = `${spec.id}/${entry.name}`
        const model = {
          id,
          provider: spec.id,
          ...(entry.description ? { description: entry.description } : {}),
          ...(spec.efforts === undefined ? {} : { efforts: spec.efforts }),
          available: !spec.needsAccount || configured,
          price: priceOf(id) ?? null,
          vision: settings.vision?.[id] ?? entry.vision ?? spec.vision === true,
          ...(spec.onlyByChoice === true ? { onlyByChoice: true } : {}),
        }
        const listed = read && spec.completeList === true ? { ...model, completeList: true } : model
        return keyVariable === null ? listed : { ...listed, keyVariable }
      }

      /** The provider's own list as last read, with the time; empty until a read answers with at least one model. */
      const read = yield* Ref.make<{ readonly entries: ReadonlyArray<CatalogEntry>; readonly at: number } | undefined>(undefined)
      /**
       * One read of the provider's own list with the account that would pay, skipped while the last one is fresh. Nothing
       * it fails with is logged but its kind: an HTTP error carries the request, and the request carries the key.
       */
      const readList = (listModels: NonNullable<ProviderSpec<R>['listModels']>) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const last = yield* Ref.get(read)
          if (last !== undefined && now - last.at < modelListTtlMs) return
          const target = { model: `${spec.id}/${spec.catalog[0]?.name ?? ''}` }
          const account = yield* accountFor(target)
          if (spec.needsAccount && account === undefined) return
          const apiKey = yield* resolveKey(target, account, 'list')
          const entries = yield* listModels({ account, apiKey }).pipe(Effect.provideContext(services), Effect.timeout(modelListTimeout))
          // A list with no model says nothing about what the account can call: the kept catalog keeps answering.
          if (entries.length > 0) yield* Ref.set(read, { entries, at: now })
        }).pipe(
          Effect.catch(error =>
            Effect.logWarning(`could not read the ${spec.id} model list; listing its kept catalog`, {
              error: typeof error === 'object' && error !== null && '_tag' in error ? String(error._tag) : 'unknown',
            }),
          ),
          Effect.withSpan('model list read', { attributes: { 'model.provider': spec.id } }),
        )
      /** The rows `models.list` answers: the provider's own list while it is fresh, else the kept catalog. */
      const listed = Effect.map(Ref.get(read), last =>
        last === undefined
          ? spec.catalog.map(entry => rowOf(entry, false))
          : last.entries.map(entry => {
              const keptEntry = kept.get(entry.name)
              return rowOf(
                {
                  name: entry.name,
                  description: entry.description ?? keptEntry?.description,
                  price: keptEntry?.price ?? entry.price,
                  vision: entry.vision ?? keptEntry?.vision,
                },
                true,
              )
            }),
      )

      return [
        contribute(modelsInvoke).impl({ name: 'call', match: { keys: [spec.id] }, run: request => call(request) }),
        contribute(modelsList).finalize({
          name: 'catalog',
          map: (models, input) =>
            input.provider !== undefined && input.provider !== spec.id
              ? Effect.succeed(models)
              : Effect.gen(function* () {
                  if (input.read === true && spec.listModels !== undefined) yield* readList(spec.listModels)

                  return [...models, ...(yield* listed)]
                }),
        }),
      ]
    }),
  })
