import { assert, describe, it } from '@effect/vitest'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { ConfigProvider, Effect, Layer } from 'effect'
import { HttpServer, HttpServerResponse } from 'effect/http'
import { mistralProvider } from '../src/mistral.ts'
import { collect, modelsKernel } from './harness.ts'

/** The delta fields this answer streams. */
interface StreamedDelta {
  readonly content: string
  readonly tool_calls?: ReadonlyArray<{
    readonly id?: string
    readonly type?: 'function'
    readonly function: { readonly name: string; readonly arguments: string }
    readonly index: number
  }>
}

/** A shell call as Mistral streamed it on 2026-12-17: the name in the first delta, `"name": ""` in every later one. */
const chunk = (delta: StreamedDelta, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'deepseek-v4-1-flash-1017', choices: [{ index: 0, delta, finish_reason: finish }] })}`

const answer = [
  chunk({ tool_calls: [{ id: 'chatcmpl-tool-1', type: 'function', function: { name: 'shell', arguments: '' }, index: 0 }], content: '' }),
  chunk({ tool_calls: [{ function: { name: '', arguments: '{"command": "ls /' }, index: 0 }], content: '' }),
  chunk({ tool_calls: [{ function: { name: '', arguments: 'tmp"}' }, index: 0 }], content: '' }),
  chunk({ content: '' }, 'tool_calls'),
  'data: [DONE]',
  '',
  '',
].join('\n\n')

const server = Effect.gen(function* () {
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  return yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(Effect.succeed(HttpServerResponse.text(answer, { contentType: 'text/event-stream' })))
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))
})

describe('Mistral streamed tool calls', () => {
  it.live('keep the name of the first delta when later deltas send an empty one', () =>
    Effect.gen(function* () {
      const baseUrl = yield* server
      const kernel = yield* modelsKernel([mistralProvider()], {
        accounts: [{ id: 'mistral-1', provider: 'mistral', apiKey: 'secret:MISTRAL_TEST_KEY', baseUrl }],
      })
      const parts = yield* collect(kernel, {
        model: 'mistral/deepseek-v4-1-flash-1017',
        messages: [{ role: 'user', content: 'list /tmp' }],
        tools: [
          { name: 'shell', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
        ],
      })
      assert.deepStrictEqual(
        parts.filter(part => part._tag === 'ToolCall'),
        [{ _tag: 'ToolCall', id: 'chatcmpl-tool-1', name: 'shell', params: { command: 'ls /tmp' } }],
      )
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MISTRAL_TEST_KEY: 'sk-mistral-test' })))),
  )
})
