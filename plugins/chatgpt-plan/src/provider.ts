import { ModelError } from '@notrecode/models/contracts'
import { type CatalogEntry, defineProvider, type ProviderCall, type ProviderSpec } from '@notrecode/models/provider'
import { notrecodeVersion } from '@notrecode/runtime-contracts/build-stamp'
import { Duration, Effect, Hash, Option, Redacted, Schedule, Stream } from 'effect'
import { type AiError, LanguageModel, type Prompt, type Response } from 'effect/ai'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { FailureBook, PlanFailure, type TurnFailure } from './errors.ts'
import { PlanError, type PlanEndpoints } from './shared.ts'
import { decodeModelList, jsonOf, PlanWire } from './wire.ts'

/**
 * The ChatGPT plan route: `POST /v1/responses` for a turn (streamed) and `GET /v1/models` for the list the plan can call.
 * This is our own small request, not an SDK: the route refuses several request fields and needs its own tool namespace
 * and cache key, which an SDK body cannot be shaped to send.
 */

type PlanCredential = NonNullable<ProviderSpec<HttpClient.HttpClient>['credential']>

export interface PlanProviderOptions {
  readonly endpoints: PlanEndpoints
  readonly credential: PlanCredential
  /** Delay between the three tries of a 503; tests set it to 1. */
  readonly retryDelayMillis?: number
}

/**
 * Request fields the plan route refuses. None is sent. A test in `test/provider.test.ts` lists them again on purpose, so a
 * change here shows up there.
 */
export const refusedFields = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'previous_response_id',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
] as const

/** The tool namespace the function tools of a turn sit in; a call the model makes names it again when its result is sent back. */
const toolNamespace = 'notrecode'

const userAgent = `notrecode/${notrecodeVersion}`

/** The text part of a turn; the route stores nothing (`store: false`), so the input carries the whole conversation. */
type InputItem =
  | { readonly role: 'user'; readonly content: ReadonlyArray<{ readonly type: 'input_text'; readonly text: string }> }
  | { readonly role: 'assistant'; readonly content: ReadonlyArray<{ readonly type: 'output_text'; readonly text: string }> }
  | { readonly type: 'function_call'; readonly call_id: string; readonly name: string; readonly namespace: string; readonly arguments: string }
  | { readonly type: 'function_call_output'; readonly call_id: string; readonly output: string }

/** The text that stands in for an attachment the route does not get: its media type and file name, never its data. */
const attachmentNotice = (part: { readonly mediaType: string; readonly fileName?: string | undefined }): string =>
  `An attachment was left out of this turn: ${part.mediaType}${part.fileName === undefined ? '' : `, file name ${part.fileName}`}. Its content is not sent.`

/** A tool result as the route takes it: text as it is, anything else as JSON. */
const formatToolResult = (result: unknown): string => (typeof result === 'string' ? result : JSON.stringify(result))

/**
 * The conversation as the route reads it. System text goes to `instructions`, never into `input`. Reasoning parts are not
 * sent back (the route stores nothing to refer to), and a file part is not sent (the plan provider lists no vision model).
 */
const inputOf = (prompt: Prompt.Prompt): ReadonlyArray<InputItem> =>
  prompt.content.flatMap((message): ReadonlyArray<InputItem> => {
    switch (message.role) {
      case 'system':
        return []
      case 'user': {
        // The route gets no file data here: the model is told an attachment was left out, so it does not answer as if none was sent.
        const content = message.content.flatMap((part): ReadonlyArray<{ readonly type: 'input_text'; readonly text: string }> => {
          if (part.type === 'text') return [{ type: 'input_text', text: part.text }]
          if (part.type === 'file') return [{ type: 'input_text', text: attachmentNotice(part) }]
          return []
        })
        return content.length === 0 ? [] : [{ role: 'user', content }]
      }
      case 'assistant':
        return message.content.flatMap((part): ReadonlyArray<InputItem> => {
          switch (part.type) {
            case 'text':
              return [{ role: 'assistant', content: [{ type: 'output_text', text: part.text }] }]
            case 'tool-call':
              return [{ type: 'function_call', call_id: part.id, name: part.name, namespace: toolNamespace, arguments: JSON.stringify(part.params) }]
            default:
              return []
          }
        })
      case 'tool':
        return message.content.flatMap(part =>
          part.type === 'tool-result' ? [{ type: 'function_call_output' as const, call_id: part.id, output: formatToolResult(part.result) }] : [],
        )
    }
  })

/** The function tools of a turn, in their namespace, not strict (the specs leave optional keys out of `required`). */
const toolsOf = (request: ProviderCall['request']) => {
  const tools = request.tools ?? []
  if (tools.length === 0) return undefined
  return [
    {
      type: 'namespace' as const,
      name: toolNamespace,
      tools: tools.map(tool => ({
        type: 'function' as const,
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: false,
      })),
    },
  ]
}

/** The request body of one turn. `model` is the id without the provider prefix; `prompt_cache_key` is a hash, never the raw key. */
export const responsesBody = (call: ProviderCall, prompt: Prompt.Prompt) => {
  const tools = toolsOf(call.request)
  const cacheKey = call.request.cache?.key
  return {
    model: call.model,
    ...(call.request.system === undefined ? {} : { instructions: call.request.system }),
    input: inputOf(prompt),
    ...(tools === undefined ? {} : { tools }),
    store: false,
    stream: true,
    ...(cacheKey === undefined ? {} : { prompt_cache_key: String(Hash.string(cacheKey)) }),
    ...(call.effort === undefined ? {} : { reasoning: { effort: call.effort } }),
  }
}

const retryTimes = 2
const defaultRetryDelayMillis = 1000

/** The streaming state of one answer: which blocks are open, and whether it completed. Created per request. */
interface Answer {
  text: boolean
  reasoning: boolean
  tools: number
  completed: boolean
}

const open = (answer: Answer, block: 'text' | 'reasoning'): ReadonlyArray<Response.StreamPartEncoded> => {
  if (block === 'text' ? answer.text : answer.reasoning) return []
  if (block === 'text') answer.text = true
  else answer.reasoning = true
  return [{ type: `${block}-start`, id: block }]
}

const close = (answer: Answer): ReadonlyArray<Response.StreamPartEncoded> => {
  const ends: Array<Response.StreamPartEncoded> = []
  if (answer.text) ends.push({ type: 'text-end', id: 'text' })
  if (answer.reasoning) ends.push({ type: 'reasoning-end', id: 'reasoning' })
  answer.text = false
  answer.reasoning = false
  return ends
}

/**
 * One server-sent event as Effect AI stream parts. Only `response.completed` is a success; a `response.failed` or `error`
 * event ends the turn with the same mapping as a failed response (a plan limit can arrive this way too). The text is one
 * event already known to be JSON.
 */
const eventParts = (text: string, answer: Answer, failures: FailureBook): Stream.Stream<Response.StreamPartEncoded, AiError.AiError> => {
  const parts = (items: ReadonlyArray<Response.StreamPartEncoded>) => Stream.fromIterable(items)
  const failed = (failure: TurnFailure): Stream.Stream<Response.StreamPartEncoded, AiError.AiError> => Stream.fail(failures.wrap(failure))
  switch (PlanWire.eventTypeOf(text)) {
    // A refusal by the model is its answer: the person reads it where the answer would be.
    case 'response.output_text.delta':
    case 'response.refusal.delta': {
      const delta = PlanWire.deltaOf(text)
      if (delta === undefined) return parts([])
      return parts([...open(answer, 'text'), { type: 'text-delta', id: 'text', delta }])
    }
    case 'response.reasoning_summary_text.delta': {
      const delta = PlanWire.deltaOf(text)
      if (delta === undefined) return parts([])
      return parts([...open(answer, 'reasoning'), { type: 'reasoning-delta', id: 'reasoning', delta }])
    }
    case 'response.output_item.done': {
      if (PlanWire.outputItemTypeOf(text) !== 'function_call') return parts([])
      const call = PlanWire.functionCallOf(text)
      if (Option.isNone(call)) return failed(PlanFailure.invalidEvent())
      // The stream part carries the arguments decoded: the models plugin reads a string here as a JSON value, not as the args.
      const params = jsonOf(call.value.arguments)
      if (Option.isNone(params)) return failed(PlanFailure.invalidEvent())
      answer.tools += 1
      return parts([{ type: 'tool-call', id: call.value.call_id, name: call.value.name, params: params.value, providerExecuted: false }])
    }
    case 'response.completed': {
      const usage = PlanWire.usageOf(text)
      answer.completed = true
      return parts([
        ...close(answer),
        {
          type: 'finish',
          reason: answer.tools > 0 ? 'tool-calls' : 'stop',
          usage: {
            // A usage without its details (a route that sends none) counts zero cached and reasoning tokens, not a failure.
            inputTokens: { total: usage.inputTotal, cacheRead: usage.inputCached },
            outputTokens: { total: usage.outputTotal, reasoning: usage.outputReasoning },
          },
        },
      ])
    }
    case 'response.incomplete':
      return failed(PlanFailure.incomplete(PlanWire.incompleteReasonOf(text)))
    case 'response.failed':
    case 'error':
      return failed(PlanFailure.turn(0, PlanWire.failedEventBodyOf(text)))
    default:
      return parts([])
  }
}

export const makePlanProvider = (options: PlanProviderOptions) => {
  const api = options.endpoints.api
  const retryDelay = Duration.millis(options.retryDelayMillis ?? defaultRetryDelayMillis)
  /** The failures of this provider's turns; a fresh book per provider instance, so no module keeps state. */
  const failures = new FailureBook()

  /**
   * One request through the caller's `HttpClient` service, never followed: a 3xx is our error, and no second address gets a
   * request. The fetch runner reads `RequestInit` from the fiber that runs the request, as `src/tokens.ts` does; no trace
   * header goes to the plan route.
   */
  const send = (client: HttpClient.HttpClient, request: HttpClientRequest.HttpClientRequest) =>
    HttpClient.followRedirects(client, 0)
      .execute(request)
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }), Effect.provideService(HttpClient.TracerPropagationEnabled, false))

  return defineProvider<HttpClient.HttpClient>({
    id: 'chatgpt-plan',
    version: '0.1.0',
    catalog: [],
    needsAccount: true,
    onlyByChoice: true,
    credential: options.credential,
    languageModel: call =>
      Effect.flatMap(HttpClient.HttpClient, client => {
        /** One turn: `POST /v1/responses`, retried three times in all on a 503 that asks for it, then the failure. */
        const turn = (bearer: string, body: ReturnType<typeof responsesBody>) =>
          Effect.gen(function* () {
            const request = HttpClientRequest.post(`${api}/v1/responses`, {
              headers: { authorization: `Bearer ${bearer}`, 'user-agent': userAgent, accept: 'text/event-stream' },
            }).pipe(HttpClientRequest.bodyText(JSON.stringify(body), 'application/json'))
            const response = yield* send(client, request).pipe(
              Effect.mapError(() => failures.wrap(PlanFailure.network('the request did not reach the plan route'))),
            )
            if (response.status >= 200 && response.status < 300) return response
            const text = yield* response.text.pipe(Effect.orElseSucceed(() => ''))
            return yield* Effect.fail(failures.wrap(PlanFailure.turn(response.status, PlanWire.failureBodyOf(text))))
          }).pipe(
            Effect.retry({
              times: retryTimes,
              while: error => failures.read(error)?.retry === true,
              schedule: Schedule.spaced(retryDelay),
            }),
          )

        return LanguageModel.make({
          generateText: () => Effect.die('the plan route streams only'),
          streamText: input => {
            if (call.apiKey === undefined) return Stream.fail(failures.wrap(PlanFailure.missingSession()))
            const bearer = Redacted.value(call.apiKey)
            const body = responsesBody(call, input.prompt)
            return Stream.unwrap(
              turn(bearer, body).pipe(
                Effect.map(response => {
                  const answer: Answer = { text: false, reasoning: false, tools: 0, completed: false }
                  return response.stream.pipe(
                    Stream.mapError(() => failures.wrap(PlanFailure.network('the answer stopped while it was read'))),
                    Stream.decodeText,
                    Stream.splitLines,
                    Stream.filter(line => line.startsWith('data:')),
                    Stream.map(line => line.slice('data:'.length).trim()),
                    Stream.filter(data => data !== '' && data !== '[DONE]'),
                    Stream.flatMap(data =>
                      Option.isSome(jsonOf(data)) ? eventParts(data, answer, failures) : Stream.fail(failures.wrap(PlanFailure.invalidEvent())),
                    ),
                    Stream.concat(
                      Stream.suspend(() =>
                        answer.completed ? Stream.empty : Stream.fail(failures.wrap(PlanFailure.network('the answer ended before it completed'))),
                      ),
                    ),
                  )
                }),
              ),
            )
          },
        })
      }),
    listModels: call =>
      Effect.gen(function* () {
        if (call.apiKey === undefined)
          return yield* Effect.fail(
            new PlanError({
              reason: 'signed-out',
              message: 'No ChatGPT plan session is signed in for this account.',
              hint: 'Sign in to the ChatGPT plan, then list again.',
            }),
          )
        const client = yield* HttpClient.HttpClient
        const request = HttpClientRequest.get(`${api}/v1/models`, {
          headers: { authorization: `Bearer ${Redacted.value(call.apiKey)}`, 'user-agent': userAgent, accept: 'application/json' },
        })
        const response = yield* send(client, request).pipe(
          Effect.mapError(
            () =>
              new PlanError({
                reason: 'unavailable',
                message: 'The ChatGPT plan could not be reached for its models.',
                hint: 'Check the connection; the kept list is shown.',
              }),
          ),
        )
        if (response.status < 200 || response.status >= 300)
          return yield* Effect.fail(
            new PlanError({
              reason: 'unavailable',
              message: `The ChatGPT plan did not list its models (${response.status}).`,
              hint: 'The kept list is shown; try again later.',
            }),
          )
        const text = yield* response.text.pipe(Effect.orElseSucceed(() => ''))
        const list = yield* decodeModelList(text).pipe(
          Effect.mapError(
            () =>
              new PlanError({
                reason: 'unavailable',
                message: 'The ChatGPT plan listed models this app cannot read.',
                hint: 'The kept list is shown; try again later.',
              }),
          ),
        )
        // `visibility` is `list` for the models the plan offers in its picker; the others are not for this app to show.
        const entries: Array<CatalogEntry> = list.models
          .filter(model => model.visibility === 'list')
          .map(model => ({ name: model.slug, description: model.display_name }))

        return entries
      }),
    failure: (error, target) => {
      const known = failures.read(error)
      return known === undefined
        ? undefined
        : new ModelError({ model: target.model, provider: 'chatgpt-plan', reason: known.modelReason, message: known.message, hint: known.hint })
    },
  })
}
