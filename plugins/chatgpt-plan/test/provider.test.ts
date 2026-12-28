import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { defineProvider, envSecrets, modelsConfig, modelsInvoke, modelsList, modelsPlugin, type ModelsSettings } from '@notrecode/models'
import { notrecodeVersion } from '@notrecode/runtime-contracts/build-stamp'
import { Effect, Layer, Redacted, Result, Schema, Stream } from 'effect'
import { LanguageModel } from 'effect/ai'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { PlanFailure } from '../src/errors.ts'
import { makePlanProvider, refusedFields, responsesBody } from '../src/provider.ts'
import { PlanWire } from '../src/wire.ts'
import { type FakeReply, type FakeResponses, type FakeTurn, sseOf, startFakeResponses } from './fixtures/fake-responses.ts'

/**
 * The turn and the model list of `chatgpt-plan`, against a fake on 127.0.0.1. Every turn goes through `models.invoke`
 * with a fixed credential; the assertions read what the fake received, not what the provider meant to send.
 */

const bearer = 'bearer-7f3a-plan-token'
const credential = () => Effect.succeed(Redacted.make(bearer))
const planAccount = { id: 'plan', provider: 'chatgpt-plan', apiKey: 'secret:CHATGPT_PLAN_SESSION' }
const model = 'chatgpt-plan/gpt-6.1-sol'
const usage = { input_tokens: 3, output_tokens: 1 }
const answer = (text: string) =>
  sseOf([
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.completed', response: { usage } },
  ])

/** The refused fields of the plan route, written out here on purpose: a change to `refusedFields` must show in this test. */
const refusedOnWire = [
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
]

const backupCalls: Array<string> = []
/** A second provider the fallback chain may reach: it answers, and counts every call it gets. */
const backup = defineProvider({
  id: 'backup',
  version: '1.0.0',
  catalog: [{ name: 'model-b' }],
  needsAccount: false,
  languageModel: call =>
    Effect.suspend(() => {
      backupCalls.push(call.model)
      return LanguageModel.make({
        generateText: () => Effect.die('backup streams only'),
        streamText: () =>
          Stream.make(
            { type: 'text-start', id: 'b' },
            { type: 'text-delta', id: 'b', delta: 'backup answer' },
            { type: 'text-end', id: 'b' },
            { type: 'finish', reason: 'stop', usage: { inputTokens: {}, outputTokens: {} } },
          ) as never,
      })
    }),
})

const withFake = <A>(
  reply: (turn: FakeTurn) => FakeReply,
  use: (fake: FakeResponses, kernel: KernelShape) => Effect.Effect<A, unknown, never>,
  options: { readonly extra?: ReadonlyArray<Plugin<HttpClient.HttpClient>> } = {},
) =>
  Effect.gen(function* () {
    const fake = yield* startFakeResponses(reply)
    const provider = makePlanProvider({ endpoints: { auth: fake.base, api: fake.base }, credential, retryDelayMillis: 1 })
    const kernel = yield* kernelWith([provider, ...(options.extra ?? [])], { accounts: [planAccount] })
    return yield* use(fake, kernel)
  }).pipe(Effect.scoped)

const turnsOf = (fake: FakeResponses) => fake.recorded.filter(turn => turn.path === '/v1/responses')

/** No trace header leaves for the plan route, whatever tracer the caller runs with. */
const assertNoTrace = (request: FakeTurn | undefined) => {
  for (const name of ['traceparent', 'b3', 'tracestate']) assert.isUndefined(request?.headers[name], `${name} is not sent to the plan route`)
}

/** The body the fake received, decoded from its JSON text; a test reads only the fields it asserts on. */
const bodyOf = (text: string | undefined) => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(text ?? 'null')

/** The `input` of the body the fake received. */
const inputOfTurn = (text: string | undefined) => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ input: Schema.Json })))(text ?? '{}').input

/** The shared kernel of the models plugin, with retries off and the given providers; the same one `modelsKernel` builds in the models tests. */
const kernelWith = (providers: ReadonlyArray<Plugin<HttpClient.HttpClient>>, settings: ModelsSettings) =>
  makeKernel([modelsPlugin(), ...providers]).pipe(
    Effect.provide(Layer.mergeAll(modelsConfig({ retry: { retries: 0 }, ...settings }), envSecrets, FetchHttpClient.layer)),
  )

/** A request to the models invoke as these tests write it; the plugin reads it through its own schema. */
interface InvokeRequest {
  readonly model?: string
  readonly system?: string
  readonly messages?: ReadonlyArray<object>
  readonly tools?: ReadonlyArray<object>
  readonly routes?: ReadonlyArray<object>
  readonly cache?: { readonly key: string }
}

const collectParts = (kernel: KernelShape, request: InvokeRequest) =>
  // SAFETY: the model stream the plugin runs yields the Part shape this file reads; the test asserts on those fields.
  Effect.map(Stream.runCollect(kernel.stream(modelsInvoke, request as never)), chunk => Array.from(chunk) as Array<Part>)

interface Part {
  readonly _tag: string
  readonly delta?: string
  readonly id?: string
  readonly name?: string
  readonly params?: unknown
  readonly usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly cachedTokens?: number
    readonly reasoningTokens?: number
  }
}

/** Why a call was refused: a model error's own reason, else the kind of the kernel error. */
const reasonOf = (error: { readonly _tag: string }) => ('reason' in error ? error.reason : error._tag)

const textOf = (result: ReadonlyArray<Part>) => result.flatMap(part => (part._tag === 'TextDelta' ? [part.delta ?? ''] : [])).join('')

const tool = {
  name: 'read_note',
  description: 'Read one note',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}

describe('the Responses turn', () => {
  it.live('a turn with one tool sends the exact body, our client name, and the bearer the credential gave', () =>
    withFake(
      () => ({ body: answer('hi') }),
      (fake, kernel) =>
        Effect.gen(function* () {
          const result = yield* collectParts(kernel, {
            model,
            system: 'You are the built-in agent.',
            messages: [{ role: 'user', content: 'hello' }],
            tools: [tool],
          })
          assert.strictEqual(textOf(result), 'hi')
          const turns = turnsOf(fake)
          assert.lengthOf(turns, 1)
          const [turn] = turns
          assert.strictEqual(turn?.headers.authorization, `Bearer ${bearer}`)
          assert.strictEqual(turn?.headers['user-agent'], `notrecode/${notrecodeVersion}`)
          assertNoTrace(turn)
          const body = bodyOf(turn?.bodyText)
          assert.deepStrictEqual(body, {
            model: 'gpt-6.1-sol',
            instructions: 'You are the built-in agent.',
            input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
            tools: [
              {
                type: 'namespace',
                name: 'notrecode',
                tools: [{ type: 'function', name: 'read_note', description: 'Read one note', parameters: tool.parameters, strict: false }],
              },
            ],
            store: false,
            stream: true,
          })
          for (const field of refusedOnWire) assert.notProperty(body, field, `${field} is refused by the plan route`)
        }),
    ),
  )

  it('the refused fields of the provider are the ones this test lists', () => {
    assert.deepStrictEqual([...refusedFields].sort(), [...refusedOnWire].sort())
  })

  it.live('a cache key reaches the wire as a hash, never as the thread id', () =>
    withFake(
      () => ({ body: answer('ok') }),
      (fake, kernel) =>
        Effect.gen(function* () {
          yield* collectParts(kernel, { messages: [{ role: 'user', content: 'hello' }], model, cache: { key: 'thread-secret-key-42' } })
          const [turn] = turnsOf(fake)
          assert.match(turn?.bodyText ?? '', /"prompt_cache_key":"[^"]+"/)
          assert.notInclude(turn?.bodyText ?? '', 'thread-secret-key-42')
        }),
    ),
  )

  it.live('a tool call and its result travel over two turns in one test', () =>
    withFake(
      turn =>
        turn.bodyText.includes('function_call_output')
          ? { body: answer('the note says hi') }
          : {
              body: sseOf([
                {
                  type: 'response.output_item.done',
                  item: { type: 'function_call', call_id: 'call_1', name: 'read_note', namespace: 'notrecode', arguments: '{"path":"a.md"}' },
                },
                { type: 'response.completed', response: { usage } },
              ]),
            },
      (fake, kernel) =>
        Effect.gen(function* () {
          const first = yield* collectParts(kernel, { model, messages: [{ role: 'user', content: 'read a.md' }], tools: [tool] })
          const call = first.find(part => part._tag === 'ToolCall')
          assert.deepStrictEqual(call, { _tag: 'ToolCall', id: 'call_1', name: 'read_note', params: { path: 'a.md' } })

          const second = yield* collectParts(kernel, {
            model,
            messages: [
              { role: 'user', content: 'read a.md' },
              { role: 'assistant', content: [{ _tag: 'ToolCall', id: 'call_1', name: 'read_note', params: { path: 'a.md' } }] },
              { role: 'tool', content: [{ _tag: 'ToolResult', id: 'call_1', name: 'read_note', result: 'hi', isError: false }] },
            ],
            tools: [tool],
          })
          assert.strictEqual(textOf(second), 'the note says hi')

          const turns = turnsOf(fake)
          assert.lengthOf(turns, 2)
          assert.deepStrictEqual(inputOfTurn(turns[1]?.bodyText), [
            { role: 'user', content: [{ type: 'input_text', text: 'read a.md' }] },
            { type: 'function_call', call_id: 'call_1', name: 'read_note', namespace: 'notrecode', arguments: '{"path":"a.md"}' },
            { type: 'function_call_output', call_id: 'call_1', output: 'hi' },
          ])
        }),
    ),
  )
})

describe('the plan limit and the other refusals', () => {
  it.live('a 429 usage limit ends the turn with a reason fallback never moves on from', () =>
    withFake(
      () => ({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }) }),
      (fake, kernel) =>
        Effect.gen(function* () {
          backupCalls.length = 0
          const error = yield* Effect.flip(
            collectParts(kernel, {
              model,
              routes: [{ model }, { model: 'backup/model-b' }],
              messages: [{ role: 'user', content: 'hello' }],
            }),
          )
          assert.strictEqual(error._tag, 'ModelError')
          assert.strictEqual(reasonOf(error), 'invalid-request')
          assert.include(error.message, "Your ChatGPT plan's limit for this app is reached")
          assert.include(error.message, 'https://chatgpt.com/settings/usage')
          assert.lengthOf(turnsOf(fake), 1, 'the limit is not retried')
          assert.deepStrictEqual(backupCalls, [], 'no second provider is called')
        }),
      { extra: [backup] },
    ),
  )

  const limits: ReadonlyArray<readonly [string, FakeReply]> = [
    ['a 429 with another code', { status: 429, contentType: 'application/json', body: JSON.stringify({ error: { code: 'rate_limit_exceeded' } }) }],
    ['a 429 without a body', { status: 429, body: '' }],
    [
      'a limit that comes with another status',
      { status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'subscription_sharing_rate_limit_exceeded' } }) },
    ],
    ['a limit an error event names itself', { body: sseOf([{ type: 'error', code: 'rate_limit_exceeded', message: 'SECRET-LIMIT-TEXT' }]) }],
    [
      'a limit that ends an answer already begun',
      { body: sseOf([{ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'SECRET-LIMIT-TEXT' } } }]) },
    ],
  ]
  const chain = { model, routes: [{ model }, { model: 'backup/model-b' }], messages: [{ role: 'user' as const, content: 'hello' }] }
  for (const [name, reply] of limits) {
    it.live(`${name} is final as well: sent once, and no other provider is asked`, () =>
      withFake(
        () => reply,
        (fake, kernel) =>
          Effect.gen(function* () {
            backupCalls.length = 0
            const error = yield* Effect.flip(collectParts(kernel, chain))
            assert.strictEqual(reasonOf(error), 'invalid-request')
            assert.include(error.message, 'takes no more requests right now')
            assert.notInclude(error.message, 'SECRET-LIMIT-TEXT')
            assert.lengthOf(turnsOf(fake), 1)
            assert.deepStrictEqual(backupCalls, [])
          }),
        { extra: [backup] },
      ),
    )
  }

  it.live('positive control: a 500 moves the same chain on to the second provider', () =>
    withFake(
      () => ({ status: 500, contentType: 'application/json', body: '{}' }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          backupCalls.length = 0
          assert.strictEqual(textOf(yield* collectParts(kernel, chain)), 'backup answer')
          assert.deepStrictEqual(backupCalls, ['model-b'])
        }),
      { extra: [backup] },
    ),
  )

  const refusals: ReadonlyArray<readonly [string, number, object, string]> = [
    ['403 user_not_eligible', 403, { error: { code: 'subscription_sharing_user_not_eligible' } }, 'auth'],
    ['401 invalid_user', 401, { error: { code: 'subscription_sharing_invalid_user' } }, 'auth'],
    ['403 chatpass scope', 403, { error: { code: 'chatpass_v2_scope_not_authorized' } }, 'auth'],
    ['400 unsupported_capability', 400, { error: { code: 'subscription_sharing_unsupported_capability', param: 'tools[0]' } }, 'invalid-request'],
  ]
  for (const [name, status, body, reason] of refusals) {
    it.live(`${name} is a ${reason} refusal, sent once`, () =>
      withFake(
        () => ({ status, contentType: 'application/json', body: JSON.stringify(body) }),
        (fake, kernel) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }], tools: [tool] }))
            assert.strictEqual(reasonOf(error), reason)
            assert.lengthOf(turnsOf(fake), 1)
          }),
      ),
    )
  }

  it.live('a 503 usage unavailable is tried three times and then stops', () =>
    withFake(
      () => ({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'subscription_sharing_usage_unavailable' } }) }),
      (fake, kernel) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] }))
          assert.strictEqual(reasonOf(error), 'unknown', 'not overloaded: models would retry it six more times')
          assert.lengthOf(turnsOf(fake), 3)
        }),
    ),
  )

  it.live('a 500 body never reaches the message or the bearer', () =>
    withFake(
      turn =>
        turn.path === '/v1/responses'
          ? { status: 500, contentType: 'application/json', body: JSON.stringify({ detail: `SECRET-BODY-MARKER ${bearer}` }) }
          : { body: '' },
      (_fake, kernel) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] }))
          assert.notInclude(error.message, 'SECRET-BODY-MARKER')
          assert.notInclude(error.message, bearer)
        }),
    ),
  )

  it.live('an error body that is not JSON reads as no body: the status alone decides the message', () =>
    withFake(
      () => ({ status: 500, contentType: 'text/plain', body: 'SECRET-PLAIN-TEXT not json' }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] }))
          assert.include(error.message, 'failed with status 500')
          assert.notInclude(error.message, 'SECRET-PLAIN-TEXT')
        }),
    ),
  )

  it.live('a refusal shows its status and its code, and no text the route wrote', () =>
    withFake(
      () => ({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: `SECRET-DETAIL ${bearer}`, error: { code: 'region_blocked', message: `SECRET-MESSAGE ${bearer}` } }),
      }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] }))
          assert.include(error.message, '(403, region_blocked)')
          for (const text of ['SECRET', bearer]) assert.notInclude(JSON.stringify(error) + error.message, text)
        }),
    ),
  )

  it('a code that is no code is not shown', () => {
    assert.include(mappedFailure(403, { error: { code: `Your token ${bearer}` } }).message, '(403)')
  })
})

/** The failure a failed response with this body gets, read the way the provider reads the body. */
const mappedFailure = (status: number, body: { readonly error?: { readonly code?: string; readonly param?: string } }) =>
  PlanFailure.turn(status, PlanWire.failureBodyOf(JSON.stringify(body)))

describe('the failure mapping', () => {
  it('a plan limit has its own message, a link, no reset time and no retry', () => {
    const failure = mappedFailure(429, { error: { code: 'subscription_sharing_usage_limit_exceeded' } })
    assert.strictEqual(failure.reason._tag, 'InvalidRequestError')
    assert.include(failure.message, "Your ChatGPT plan's limit for this app is reached")
    assert.include(failure.message + failure.hint, 'https://chatgpt.com/settings/usage')
    assert.notInclude(failure.message + failure.hint, 'reset')
    assert.isFalse(failure.retry)
    assert.strictEqual(failure.maxTries, 1)
  })

  it('the limit hint names only our own steps: usage, or a model from another provider', () => {
    const failure = mappedFailure(429, { error: { code: 'subscription_sharing_usage_limit_exceeded' } })
    assert.include(failure.hint, 'choose a model from another provider to keep working')
    assert.notInclude(failure.hint, 'another account')
    assert.notInclude(failure.hint, 'switch to another model')
  })

  it('503 usage unavailable retries at most three times', () => {
    const failure = mappedFailure(503, { error: { code: 'subscription_sharing_usage_unavailable' } })
    assert.isTrue(failure.retry)
    assert.strictEqual(failure.maxTries, 3)
  })
})

describe('redirects', () => {
  it.live('a 307 is our error, and the address it names gets no request', () =>
    Effect.gen(function* () {
      // A second loopback server on its own port: if the provider followed the 307, this one would record a request.
      const moved = yield* startFakeResponses(() => ({ body: answer('moved') }))
      return yield* withFake(
        () => ({ status: 307, headers: { location: `${moved.base}/v1/responses` }, body: '' }),
        (fake, kernel) =>
          Effect.gen(function* () {
            assert.notStrictEqual(moved.base, fake.base, 'the second address is a server of its own')
            const outcome = yield* Effect.result(collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] }))
            assert.lengthOf(moved.recorded, 0, 'the redirect is not followed')
            assert.lengthOf(turnsOf(fake), 1, 'the first address answered once')
            if (Result.isSuccess(outcome)) return assert.fail(`the redirect was followed; the turn answered: ${textOf(outcome.success)}`)
            assert.strictEqual(reasonOf(outcome.failure), 'unknown')
            assert.include(outcome.failure.message, 'redirect (307)')
            assert.include(outcome.failure.hint, 'nothing was sent to the new address')
            assert.notInclude(outcome.failure.hint, 'endpoint setting')
          }),
      )
    }).pipe(Effect.scoped),
  )

  it.live('a 307 on the model list is not followed either', () =>
    Effect.gen(function* () {
      const moved = yield* startFakeResponses(() => ({ contentType: 'application/json', body: JSON.stringify({ models: [] }) }))
      return yield* withFake(
        turn => (turn.path === '/v1/models' ? { status: 307, headers: { location: `${moved.base}/v1/models` }, body: '' } : { body: '' }),
        (fake, kernel) =>
          Effect.gen(function* () {
            assert.notStrictEqual(moved.base, fake.base, 'the second address is a server of its own')
            yield* Effect.result(kernel.invoke(modelsList, { provider: 'chatgpt-plan', read: true }))
            assert.lengthOf(moved.recorded, 0, 'the redirect is not followed')
            assert.lengthOf(
              fake.recorded.filter(turn => turn.path === '/v1/models'),
              1,
              'the first address answered once',
            )
          }),
      )
    }).pipe(Effect.scoped),
  )
})

describe('the answer parts', () => {
  it.live('a refusal by the model is shown as the answer text', () =>
    withFake(
      () => ({
        body: sseOf([
          { type: 'response.refusal.delta', delta: 'I cannot help with that.' },
          { type: 'response.completed', response: { usage } },
        ]),
      }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          const result = yield* collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] })
          assert.strictEqual(textOf(result), 'I cannot help with that.')
        }),
    ),
  )

  it.live('the cached and reasoning tokens the route reports reach the finish part', () =>
    withFake(
      () => ({
        body: sseOf([
          { type: 'response.output_text.delta', delta: 'hi' },
          {
            type: 'response.completed',
            response: {
              usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 6, output_tokens_details: { reasoning_tokens: 2 } },
            },
          },
        ]),
      }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          const result = yield* collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] })
          const finish = result.find(part => part._tag === 'Finish')
          assert.strictEqual(finish?.usage?.inputTokens, 10)
          assert.strictEqual(finish?.usage?.cachedTokens, 4)
          assert.strictEqual(finish?.usage?.outputTokens, 6)
          assert.strictEqual(finish?.usage?.reasoningTokens, 2)
        }),
    ),
  )

  it.live('a turn whose usage has no details still finishes, with zero cached and reasoning tokens', () =>
    withFake(
      () => ({ body: answer('hi') }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          const result = yield* collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] })
          assert.strictEqual(textOf(result), 'hi')
          const finish = result.find(part => part._tag === 'Finish')
          assert.strictEqual(finish?.usage?.cachedTokens, 0)
          assert.strictEqual(finish?.usage?.reasoningTokens, 0)
        }),
    ),
  )

  const incomplete = (reason: string) =>
    sseOf([
      { type: 'response.output_text.delta', delta: 'partial' },
      { type: 'response.incomplete', response: { incomplete_details: { reason }, usage } },
    ])

  it.live('an answer cut short is its own failure: not retried, and no other provider is called', () =>
    withFake(
      () => ({ body: incomplete('max_output_tokens') }),
      (fake, kernel) =>
        Effect.gen(function* () {
          backupCalls.length = 0
          const error = yield* Effect.flip(
            collectParts(kernel, { model, routes: [{ model }, { model: 'backup/model-b' }], messages: [{ role: 'user', content: 'hello' }] }),
          )
          assert.strictEqual(reasonOf(error), 'invalid-output')
          assert.include(error.message, 'cut short')
          assert.include(error.message, '(max_output_tokens)')
          assert.lengthOf(turnsOf(fake), 1, 'the cut answer is not sent again')
          assert.deepStrictEqual(backupCalls, [], 'no second provider is called')
        }),
      { extra: [backup] },
    ),
  )

  it.live('an incomplete reason that is not a known word is never named', () =>
    withFake(
      () => ({ body: incomplete('SECRET-REASON-TEXT') }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] }))
          assert.include(error.message, 'cut short')
          assert.notInclude(error.message, 'SECRET-REASON-TEXT')
        }),
    ),
  )
})

describe('a known event with a wrong shape', () => {
  it.live('a text delta that is not text is skipped, and the answer still completes', () =>
    withFake(
      () => ({
        body: sseOf([
          { type: 'response.output_text.delta', delta: 7 },
          { type: 'response.output_text.delta', delta: 'after' },
          { type: 'response.completed', response: { usage } },
        ]),
      }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          const result = yield* collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }] })
          assert.strictEqual(textOf(result), 'after')
        }),
    ),
  )

  it.live('a function call whose arguments are not JSON is an unreadable answer, not a call', () =>
    withFake(
      () => ({
        body: sseOf([
          {
            type: 'response.output_item.done',
            item: { type: 'function_call', call_id: 'call_1', name: 'read_note', namespace: 'notrecode', arguments: '{not json' },
          },
          { type: 'response.completed', response: { usage } },
        ]),
      }),
      (_fake, kernel) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(collectParts(kernel, { model, messages: [{ role: 'user', content: 'hello' }], tools: [tool] }))
          assert.strictEqual(reasonOf(error), 'invalid-output')
        }),
    ),
  )
})

/** A decoded prompt of one user message with the given parts; the provider reads only the parts it names. */
const userPrompt = (content: ReadonlyArray<object>) => ({ content: [{ role: 'user', content }] }) as never

const callOf = { model: 'gpt-6.1-sol', request: { messages: [] } } as never

describe('attachments', () => {
  const secretBytes = new TextEncoder().encode('SECRET-FILE-BYTES')

  it('an attachment left out says so in the user message, with its media type and file name, never its data', () => {
    const body = responsesBody(
      callOf,
      userPrompt([
        { type: 'text', text: 'what is in this?' },
        { type: 'file', mediaType: 'image/png', fileName: 'diagram.png', data: secretBytes },
      ]),
    )
    const text = JSON.stringify(body)
    assert.deepStrictEqual(body.input, [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'what is in this?' },
          { type: 'input_text', text: 'An attachment was left out of this turn: image/png, file name diagram.png. Its content is not sent.' },
        ],
      },
    ])
    assert.notInclude(text, 'SECRET-FILE-BYTES')
  })

  it('a message holding only an attachment is still sent, with the notice in it', () => {
    const body = responsesBody(callOf, userPrompt([{ type: 'file', mediaType: 'application/pdf', data: secretBytes }]))
    assert.deepStrictEqual(body.input, [
      { role: 'user', content: [{ type: 'input_text', text: 'An attachment was left out of this turn: application/pdf. Its content is not sent.' }] },
    ])
    assert.notInclude(JSON.stringify(body), 'SECRET-FILE-BYTES')
  })
})

describe('the model list', () => {
  it.live('lists the models the plan route marks visible, with our client name and the bearer', () =>
    withFake(
      turn =>
        turn.path === '/v1/models'
          ? {
              contentType: 'application/json',
              body: JSON.stringify({
                models: [
                  { slug: 'gpt-6.1-sol', display_name: 'GPT 6.1 Sol', visibility: 'list' },
                  { slug: 'hidden-one', display_name: 'Hidden', visibility: 'hide' },
                ],
              }),
            }
          : { body: '' },
      (fake, kernel) =>
        Effect.gen(function* () {
          const read = yield* kernel.invoke(modelsList, { provider: 'chatgpt-plan', read: true })
          const ids = read.map((entry: { readonly id: string }) => entry.id)
          assert.include(ids, model)
          assert.notInclude(ids, 'chatgpt-plan/hidden-one')
          const [list] = fake.recorded.filter(turn => turn.path === '/v1/models')
          assert.strictEqual(list?.method, 'GET')
          assert.strictEqual(list?.headers.authorization, `Bearer ${bearer}`)
          assert.strictEqual(list?.headers['user-agent'], `notrecode/${notrecodeVersion}`)
          assertNoTrace(list)
        }),
    ),
  )
})
