import { assert, describe, it } from '@effect/vitest'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { ConfigProvider, Effect, Layer, Logger, Ref, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { anthropicProvider } from '../src/anthropic.ts'
import type { ModelMessage } from '../src/contracts.ts'
import { openAiProvider } from '../src/openai.ts'
import { ask, collect, modelsKernel, textOf } from './harness.ts'

const event = (type: string, data: Readonly<Record<string, Schema.Json>>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

/** One streamed Messages API answer that reports 900 of its 1 000 prompt tokens read from the cache. */
const answer = [
  event('message_start', {
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-6',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
    },
  }),
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'cached' } }),
  event('content_block_stop', { index: 0 }),
  event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }),
  event('message_stop', {}),
].join('')

const Block = Schema.Struct({
  cache_control: Schema.optionalKey(Schema.NullOr(Schema.Struct({ type: Schema.String, ttl: Schema.optionalKey(Schema.String) }))),
  text: Schema.optionalKey(Schema.String),
})
const Body = Schema.Struct({
  system: Schema.optionalKey(Schema.Array(Block)),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Array(Block) })),
})
type Body = typeof Body.Type
const decodeBody = Schema.decodeUnknownSync(Body)

/** One answer that wrote 700 of its 1 000 prompt tokens into the cache instead of reading them. */
const writesAnswer = answer
  .replace('"cache_read_input_tokens":900', '"cache_read_input_tokens":200')
  .replace('"cache_creation_input_tokens":0', '"cache_creation_input_tokens":700')

/** One Responses API event stream of a five-token answer, shaped as `@effect/ai-openai` reads it. */
const responsesAnswer = [
  'event: response.created',
  `data: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: 'resp_1', object: 'response', created_at: 0, status: 'in_progress', model: 'gpt-5', output: [] } })}`,
  '',
  'event: response.output_text.delta',
  `data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 1, item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'cached', logprobs: [] })}`,
  '',
  'event: response.completed',
  `data: ${JSON.stringify({
    type: 'response.completed',
    sequence_number: 2,
    response: {
      id: 'resp_1',
      object: 'response',
      created_at: 0,
      status: 'completed',
      model: 'gpt-5',
      output: [
        {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'cached', annotations: [], logprobs: [] }],
        },
      ],
      usage: { input_tokens: 1_000, output_tokens: 5, total_tokens: 1_005, input_tokens_details: { cached_tokens: 0 } },
    },
  })}`,
  '',
].join('\n')

/** A real HTTP server speaking the Messages API stream with that write; this one answers every call the same way. */
const writesServer = Effect.gen(function* () {
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const baseUrl = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(Effect.succeed(HttpServerResponse.text(writesAnswer, { contentType: 'text/event-stream' })))
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { baseUrl }
})

/** A real HTTP server speaking the Responses API stream; it keeps each request body for the assertions. */
const responsesServer = Effect.gen(function* () {
  const received: Array<unknown> = []
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const baseUrl = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        received.push(yield* request.json)

        return HttpServerResponse.text(responsesAnswer, { contentType: 'text/event-stream' })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { baseUrl, received }
})

/** A real HTTP server speaking the Messages API stream; it keeps each request body for the assertions. */
const messagesServer = Effect.gen(function* () {
  const received: Array<unknown> = []
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const baseUrl = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        received.push(yield* request.json)

        return HttpServerResponse.text(answer, { contentType: 'text/event-stream' })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { baseUrl, received }
})

const conversation = {
  ...ask('anthropic/claude-sonnet-5-6', 'first'),
  system: 'frozen prefix',
  messages: [
    { role: 'user' as const, content: 'first' },
    { role: 'assistant' as const, content: [{ _tag: 'Text' as const, text: 'ok' }] },
    { role: 'user' as const, content: 'second' },
  ],
}

/**
 * Three earlier turns, a tool step and the newest user turn: eight messages, so the breakpoint budget has to choose.
 * Indexes: 0 user, 1 assistant (tool call), 2 tool, 3 user, 4 assistant, 5 user, 6 assistant, 7 user.
 */
const longConversation: ReadonlyArray<ModelMessage> = [
  { role: 'user', content: 'first' },
  { role: 'assistant', content: [{ _tag: 'ToolCall', id: 'call-1', name: 'fs_read', params: { path: 'a.txt' } }] },
  { role: 'tool', content: [{ _tag: 'ToolResult', id: 'call-1', name: 'fs_read', result: 'alpha', isError: false }] },
  { role: 'user', content: 'second' },
  { role: 'assistant', content: [{ _tag: 'Text', text: 'ok' }] },
  { role: 'user', content: 'third' },
  { role: 'assistant', content: [{ _tag: 'Text', text: 'ok' }] },
  { role: 'user', content: 'fourth' },
]

const breakpointsOf = ({ system, messages }: Body) => ({
  system: (system ?? []).map(block => block.cache_control ?? null),
  messages: messages.map(message => message.content.map(block => block.cache_control ?? null)),
})

/** How many of the four allowed breakpoints a body carries, across the system and every message. */
const spentOf = (body: Body) => {
  const marked = breakpointsOf(body)
  const inMessages = marked.messages.reduce((total, blocks) => total + blocks.filter(block => block !== null).length, 0)
  return marked.system.filter(block => block !== null).length + inMessages
}

/** The indexes of the messages carrying a breakpoint, on their first block (a turn starts on its user message). */
const markedIndexes = (body: Body) => breakpointsOf(body).messages.flatMap((blocks, index) => (blocks.some(block => block !== null) ? [index] : []))

describe('Anthropic prompt caching over HTTP', () => {
  it.live('marks the system prompt and the last message with cache_control and reports cache reads as cachedTokens', () =>
    Effect.gen(function* () {
      const server = yield* messagesServer
      const kernel = yield* modelsKernel([anthropicProvider()], {
        accounts: [{ id: 'work', provider: 'anthropic', apiKey: 'secret:ANTHROPIC_TEST_KEY', baseUrl: server.baseUrl }],
      })
      const parts = yield* collect(kernel, { ...conversation, cache: { ttl: '1h', key: 'thread-1' } })
      assert.strictEqual(textOf(parts), 'cached')
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.strictEqual(finish.usage.inputTokens, 1_000)
      assert.strictEqual(finish.usage.cachedTokens, 900)
      // 100 × $2 + 900 × $0.10 + 5 × $10 per million tokens
      assert.strictEqual(finish.costMicros, 200 + 90 + 50)

      const marked = breakpointsOf(decodeBody(server.received[0]))
      assert.deepStrictEqual(marked.system, [{ type: 'ephemeral', ttl: '1h' }])
      // The message before the newest user turn (the assistant's own last answer) is what the previous turn cached; the
      // newest user turn here is also the last message, so it takes the third breakpoint.
      assert.deepStrictEqual(marked.messages, [[null], [{ type: 'ephemeral', ttl: '1h' }], [{ type: 'ephemeral', ttl: '1h' }]])
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ANTHROPIC_TEST_KEY: 'sk-ant-test' })))),
  )

  it.live('spends at most four breakpoints and keeps one on the message before the newest user turn, so turns cache incrementally', () =>
    Effect.gen(function* () {
      const logs = yield* Ref.make<ReadonlyArray<string>>([])
      // Counting logger: the test proves nothing was dropped, so the warning must not fire either.
      const logger = Logger.withConsoleLog(Logger.make(options => Ref.update(logs, lines => [...lines, String(options.message)])))
      const server = yield* messagesServer
      const kernel = yield* modelsKernel([anthropicProvider()], {
        accounts: [{ id: 'work', provider: 'anthropic', apiKey: 'secret:ANTHROPIC_TEST_KEY', baseUrl: server.baseUrl }],
      }).pipe(Effect.provide(Logger.layer([logger])))
      yield* collect(kernel, {
        ...ask('anthropic/claude-sonnet-5-6', 'second'),
        system: 'frozen prefix',
        messages: conversation.messages,
        cache: { key: 'thread-1' },
      })
      yield* collect(kernel, { model: 'anthropic/claude-sonnet-5-6', system: 'frozen prefix', messages: longConversation, cache: { key: 'thread-1' } })

      // Turn one, three messages: the system end, the message before the newest user turn, and that user turn (the last
      // message), which takes the last-message breakpoint without being paid twice.
      assert.deepStrictEqual(breakpointsOf(decodeBody(server.received[0])).system, [{ type: 'ephemeral' }])
      assert.deepStrictEqual(markedIndexes(decodeBody(server.received[0])), [1, 2])
      assert.strictEqual(spentOf(decodeBody(server.received[0])), 3)
      assert.deepStrictEqual(yield* Ref.get(logs), [])

      // Turn two, eight messages: spent in tools → system → messages order, never past four. The three messages the
      // budget pays for are the system end, the tool result that follows the assistant's call (index 2, the last one
      // before the newest user turn chain), and the newest user turn (index 7, the last message). A breakpoint on an
      // earlier user turn buys nothing: the later one already covers that prefix.
      const spent = spentOf(decodeBody(server.received[1]))
      assert.isAtMost(spent, 4)
      assert.strictEqual(spent, 3)
      const long = breakpointsOf(decodeBody(server.received[1]))
      assert.deepStrictEqual(long.system, [{ type: 'ephemeral' }])
      assert.deepStrictEqual(markedIndexes(decodeBody(server.received[1])), [5, 6])
      assert.strictEqual(longConversation[5]?.role, 'user', 'the consecutive-turn breakpoint sits on the message before the newest user turn')
      assert.strictEqual(longConversation[6]?.role, 'assistant')
      assert.strictEqual(longConversation[7]?.role, 'user', 'the newest user turn is the last message, so it takes the tail breakpoint')
      assert.deepStrictEqual(yield* Ref.get(logs), [])

      // One turn later: the consecutive-turn breakpoint moves to what the previous request's tail was (index 7), so the
      // next request reads that much from cache instead of writing the whole conversation again.
      const extra = [
        ...longConversation,
        { role: 'assistant' as const, content: [{ _tag: 'Text' as const, text: 'ok' }] },
        { role: 'user' as const, content: 'fifth' },
      ]
      yield* collect(kernel, { model: 'anthropic/claude-sonnet-5-6', system: 'frozen prefix', messages: extra, cache: { key: 'thread-1' } })
      assert.strictEqual(spentOf(decodeBody(server.received[2])), 3)
      assert.deepStrictEqual(markedIndexes(decodeBody(server.received[2])), [7, 8])
      yield* collect(kernel, { model: 'anthropic/claude-sonnet-5-6', system: 'frozen prefix', messages: extra, cache: { key: 'thread-1' } })
      assert.deepStrictEqual(yield* Ref.get(logs), [])
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ANTHROPIC_TEST_KEY: 'sk-ant-test' })))),
  )

  it.live('sends no breakpoint when the request does not ask for caching', () =>
    Effect.gen(function* () {
      const server = yield* messagesServer
      const kernel = yield* modelsKernel([anthropicProvider()], {
        accounts: [{ id: 'work', provider: 'anthropic', apiKey: 'secret:ANTHROPIC_TEST_KEY', baseUrl: server.baseUrl }],
      })
      yield* collect(kernel, conversation)
      const marked = breakpointsOf(decodeBody(server.received[0]))
      assert.deepStrictEqual(marked.system, [null])
      assert.deepStrictEqual(marked.messages, [[null], [null], [null]])
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ANTHROPIC_TEST_KEY: 'sk-ant-test' })))),
  )

  it.live('reports cache writes as cacheWriteTokens, counted in inputTokens and priced at the cache-write rate', () =>
    Effect.gen(function* () {
      const server = yield* writesServer
      const kernel = yield* modelsKernel([anthropicProvider()], {
        accounts: [{ id: 'work', provider: 'anthropic', apiKey: 'secret:ANTHROPIC_TEST_KEY', baseUrl: server.baseUrl }],
      })
      const parts = yield* collect(kernel, { ...conversation, cache: { key: 'thread-1' } })
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.strictEqual(finish.usage.cacheWriteTokens, 700)
      assert.strictEqual(finish.usage.cachedTokens, 200)
      // Every prompt token, written ones included.
      assert.strictEqual(finish.usage.inputTokens, 1_000)
      // 100 uncached × $2 + 200 read × $0.10 + 700 written × $2.50 + 5 out × $10 per million tokens
      assert.strictEqual(finish.costMicros, 200 + 20 + 1_750 + 50)
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ANTHROPIC_TEST_KEY: 'sk-ant-test' })))),
  )
})

describe('OpenAI prompt caching over HTTP', () => {
  it.live('maps the cache TTL to prompt_cache_retention, and leaves it out when the request names none', () =>
    Effect.gen(function* () {
      const server = yield* responsesServer
      const kernel = yield* modelsKernel([openAiProvider()], {
        accounts: [{ id: 'work', provider: 'openai', apiKey: 'secret:OPENAI_TEST_KEY', baseUrl: server.baseUrl }],
      })
      yield* collect(kernel, { model: 'openai/gpt-5.5', system: 'frozen prefix', messages: conversation.messages, cache: { ttl: '1h', key: 'thread-1' } })
      yield* collect(kernel, { model: 'openai/gpt-5.5', system: 'frozen prefix', messages: conversation.messages, cache: { key: 'thread-1' } })
      assert.deepInclude(server.received[0], { prompt_cache_key: 'thread-1', prompt_cache_retention: '24h' })
      assert.deepInclude(server.received[1], { prompt_cache_key: 'thread-1' })
      assert.notProperty(server.received[1] ?? {}, 'prompt_cache_retention', 'a request with no TTL keeps the automatic lifetime')
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ OPENAI_TEST_KEY: 'sk-test' })))),
  )
})
