import { assert, describe, it } from '@effect/vitest'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { ConfigProvider, Effect, Layer, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { ModelRequest } from '../src/contracts.ts'
import { openAiProvider } from '../src/openai.ts'
import { collect, modelsKernel, textOf } from './harness.ts'

/** A 1×1 PNG, base64: small enough to read in a failing assertion, a real image to the decoder. */
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const event = (type: string, data: Readonly<Record<string, Schema.Json>>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

/** One Responses API stream of a three-word answer, as `@effect/ai-openai` reads it. */
const answer = [
  event('response.created', {
    sequence_number: 0,
    response: { id: 'resp_1', object: 'response', created_at: 0, status: 'in_progress', model: 'gpt-5.4-mini', output: [] },
  }),
  event('response.output_text.delta', { sequence_number: 1, item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'a dot', logprobs: [] }),
  event('response.completed', {
    sequence_number: 2,
    response: {
      id: 'resp_1',
      object: 'response',
      created_at: 0,
      status: 'completed',
      model: 'gpt-5.4-mini',
      output: [
        {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'a dot', annotations: [], logprobs: [] }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 } },
    },
  }),
].join('')

const ContentPart = Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(Schema.String),
  image_url: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
})
const ResponsesBody = Schema.Struct({
  input: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Array(ContentPart) })),
})

/** The Responses request body of the one answer. */
const decodeResponsesBody = Schema.decodeUnknownSync(ResponsesBody)

/** The user turn of one decoded request body, and the parts it carries. */
const userTurn = (body: typeof ResponsesBody.Type) => body.input.find(item => item.role === 'user')?.content

/** A real HTTP server speaking the Responses API; it keeps each request body for the assertion. */
const responsesServer = Effect.gen(function* () {
  const received: Array<{ readonly body: unknown }> = []
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const baseUrl = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        received.push({ body: yield* request.json })

        return HttpServerResponse.text(answer, { contentType: 'text/event-stream' })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { baseUrl, received }
})

const turnWithImage: ModelRequest = {
  model: 'openai/gpt-5.4-mini',
  messages: [{ role: 'user', content: 'look', attachments: [{ _tag: 'File', mediaType: 'image/png', data: pngBase64, name: 'screen.png' }] }],
}

const decodeReasoning = Schema.decodeUnknownSync(Schema.Struct({ reasoning: Schema.optionalKey(Schema.Struct({ effort: Schema.String })) }))

describe('OpenAI Responses provider: the reasoning effort', () => {
  it.live('posts the highest level the provider offers when a thread asks for one above it', () =>
    Effect.gen(function* () {
      const server = yield* responsesServer
      const kernel = yield* modelsKernel([openAiProvider()], {
        accounts: [{ id: 'work', provider: 'openai', apiKey: 'secret:OPENAI_TEST_KEY', baseUrl: server.baseUrl }],
      })
      yield* collect(kernel, { model: 'openai/gpt-5.4-mini', messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'max' })
      assert.strictEqual(decodeReasoning(server.received[0]?.body).reasoning?.effort, 'high')
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ OPENAI_TEST_KEY: 'sk-openai-test' })))),
  )
})

describe('OpenAI Responses provider: an attached image', () => {
  it.live('posts the image as an input_image data URL, not as text', () =>
    Effect.gen(function* () {
      const server = yield* responsesServer
      const kernel = yield* modelsKernel([openAiProvider()], {
        accounts: [{ id: 'work', provider: 'openai', apiKey: 'secret:OPENAI_TEST_KEY', baseUrl: server.baseUrl }],
      })
      const parts = yield* collect(kernel, turnWithImage)
      assert.strictEqual(textOf(parts), 'a dot')

      const content = userTurn(decodeResponsesBody(server.received[0]?.body))
      assert.deepStrictEqual(content?.[0], { type: 'input_text', text: 'look' })
      assert.deepInclude(content?.[1] ?? {}, { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` })
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ OPENAI_TEST_KEY: 'sk-openai-test' })))),
  )
})
