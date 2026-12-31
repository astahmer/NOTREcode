import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { anthropicProvider, type ModelRequest, modelsInvoke, modelsList, openAiCompatibleProvider, openAiProvider, scriptedModels } from '@notrecode/models'
import { ConfigProvider, Effect, Schema, Stream } from 'effect'
import type { Prompt } from 'effect/ai'
import { HttpServerResponse } from 'effect/http'
import { artifactsPut } from '../src/contracts.ts'
import { alice, artifactsKernel, httpStub, pngBase64, scratch } from './harness.ts'

const run = (kernel: KernelShape, request: ModelRequest) => Stream.runCollect(kernel.stream(modelsInvoke, request))

/** Every user part the provider was given, flattened: `text:<…>` or `file:<mediaType>:<data length>`. */
const userParts = (prompt: Prompt.Prompt) =>
  prompt.content.flatMap(message =>
    message.role === 'user'
      ? message.content.map(part =>
          part.type === 'text' ? `text:${part.text}` : `file:${part.mediaType}:${typeof part.data === 'string' ? part.data : 'bytes'}`,
        )
      : [],
  )

const scripted = (options: { readonly vision: boolean; readonly prompts: Array<Prompt.Prompt> }) =>
  scriptedModels({ turns: [{ text: ['seen'] }], repeat: true, vision: options.vision, onPrompt: prompt => options.prompts.push(prompt) })

const withRef = (uri: string, mediaType: string, name: string): ModelRequest => ({
  model: 'scripted/default',
  messages: [{ role: 'user', content: 'look', attachments: [{ _tag: 'Ref', uri, mediaType, name }] }],
})

describe('attachments reach the model', () => {
  it.live('an artifact image reaches a vision model as a file part; models.list marks vision', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [scripted({ vision: true, prompts })] })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      yield* run(kernel, {
        model: 'scripted/default',
        messages: [
          {
            role: 'user',
            content: 'Look at @Image3',
            attachments: [{ _tag: 'Ref', uri: image.uri, mediaType: 'image/png', name: 'screen.png', imageRef: '@Image3' }],
          },
        ],
      })
      assert.deepStrictEqual(userParts(prompts[0]!), ['text:Look at @Image3', 'text:@Image3: the following image', `file:image/png:${pngBase64}`])
      const listed = yield* kernel.invoke(modelsList, { provider: 'scripted' })
      assert.deepInclude(listed[0], { id: 'scripted/default', vision: true })
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a model without vision gets a description with what to do instead of the image', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [scripted({ vision: false, prompts })] })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      yield* run(kernel, withRef(image.uri, 'image/png', 'screen.png'))
      const parts = userParts(prompts[0]!)
      assert.lengthOf(parts, 2)
      assert.match(parts[1] ?? '', /^text:\[attachment screen\.png \(image\/png\) not shown: scripted\/default cannot read images.*vision/)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('text files are inlined up to the bound; other types and missing artifacts are described', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxInlineTextChars: 100 }, providers: [scripted({ vision: true, prompts })] })
      const log = yield* kernel.invoke(artifactsPut, { text: `${'a'.repeat(100)}TAIL`, name: 'build.log' })
      const binary = yield* kernel.invoke(artifactsPut, { base64: 'AAECAwQF', name: 'blob.bin' })
      yield* run(kernel, {
        model: 'scripted/default',
        messages: [
          {
            role: 'user',
            content: 'why?',
            attachments: [
              { _tag: 'Ref', uri: log.uri, mediaType: log.mediaType, name: 'build.log' },
              { _tag: 'Ref', uri: binary.uri, mediaType: binary.mediaType, name: 'blob.bin' },
              { _tag: 'Ref', uri: `artifact:sha256:${'0'.repeat(64)}`, mediaType: 'image/png', name: 'gone.png' },
            ],
          },
        ],
      })
      const [text] = userParts(prompts[0]!)
      assert.include(text, '<file name="build.log" type="text/plain">')
      assert.include(text, '[4 more characters not inlined: read them with artifacts.get')
      assert.notInclude(text, 'TAIL')
      assert.include(text, 'blob.bin (application/octet-stream, 6 B) cannot be sent to a model')
      assert.include(text, 'gone.png (image/png) unavailable: it was removed or pruned; ask the person to attach it again')
      assert.lengthOf(userParts(prompts[0]!), 1, 'nothing but text reached the model')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a file too large for any model is named with how to read it, not inlined', () =>
    Effect.gen(function* () {
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: yield* scratch, providers: [scripted({ vision: true, prompts })] })
      const log = yield* kernel.invoke(artifactsPut, { text: 'a'.repeat(46 * 1024 * 1024), name: 'year.log' })
      yield* run(kernel, {
        model: 'scripted/default',
        messages: [{ role: 'user', content: 'why?', attachments: [{ _tag: 'Ref', uri: log.uri, mediaType: log.mediaType, name: 'year.log' }] }],
      })
      const [text] = userParts(prompts[0]!)
      assert.include(text, 'year.log (text/plain, 46.0 MB) is too large to send to a model')
      assert.include(text, `artifacts.get ${log.id}`)
      assert.notInclude(text, 'aaaa')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an image a tool stored is shown to the model right after that tool result', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [scripted({ vision: true, prompts })] })
      const shot = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'page.png' })
      yield* run(kernel, {
        model: 'scripted/default',
        messages: [
          { role: 'user', content: 'store a screenshot' },
          { role: 'assistant', content: [{ _tag: 'ToolCall', id: 'c1', name: 'artifacts_put', params: {} }] },
          { role: 'tool', content: [{ _tag: 'ToolResult', id: 'c1', name: 'artifacts_put', result: { artifact: { ...shot } }, isError: false }] },
        ],
      })
      const roles = prompts[0]!.content.map(message => message.role)
      assert.deepStrictEqual(roles, ['user', 'assistant', 'tool', 'user'])
      assert.deepStrictEqual(userParts(prompts[0]!).slice(1), ['text:Files produced by artifacts_put:', `file:image/png:${pngBase64}`])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an artifact-like object in a tool result outside the allowlist is not attached', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [scripted({ vision: true, prompts })] })
      const shot = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'page.png' })
      yield* run(kernel, {
        model: 'scripted/default',
        messages: [
          { role: 'user', content: 'read a file' },
          { role: 'assistant', content: [{ _tag: 'ToolCall', id: 'c1', name: 'fs_read', params: {} }] },
          { role: 'tool', content: [{ _tag: 'ToolResult', id: 'c1', name: 'fs_read', result: { artifact: { ...shot } }, isError: false }] },
        ],
      })
      const roles = prompts[0]!.content.map(message => message.role)
      assert.deepStrictEqual(roles, ['user', 'assistant', 'tool'], 'an arbitrary tool result never adds an attachment turn')
      assert.isFalse(userParts(prompts[0]!).some(part => part.startsWith('file:')))
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a configured allowlist lets another tool name attach the artifacts it carries', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { toolAttachments: ['fs.read'] }, providers: [scripted({ vision: true, prompts })] })
      const shot = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'page.png' })
      yield* run(kernel, {
        model: 'scripted/default',
        messages: [
          { role: 'user', content: 'read a file' },
          { role: 'assistant', content: [{ _tag: 'ToolCall', id: 'c1', name: 'fs_read', params: {} }] },
          { role: 'tool', content: [{ _tag: 'ToolResult', id: 'c1', name: 'fs_read', result: { artifact: { ...shot } }, isError: false }] },
        ],
      })
      const roles = prompts[0]!.content.map(message => message.role)
      assert.deepStrictEqual(roles, ['user', 'assistant', 'tool', 'user'])
      assert.deepStrictEqual(userParts(prompts[0]!).slice(1), ['text:Files produced by fs_read:', `file:image/png:${pngBase64}`])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('only the most recent images are sent; older ones are described', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxImagesPerRequest: 1 }, providers: [scripted({ vision: true, prompts })] })
      const old = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'old.png' })
      const gif = yield* kernel.invoke(artifactsPut, { base64: 'R0lGODlhAQABAAAAACw=', name: 'new.gif' })
      yield* run(kernel, {
        model: 'scripted/default',
        messages: [
          { role: 'user', content: 'first', attachments: [{ _tag: 'Ref', uri: old.uri, mediaType: 'image/png', name: 'old.png' }] },
          { role: 'assistant', content: [{ _tag: 'Text', text: 'ok' }] },
          { role: 'user', content: 'second', attachments: [{ _tag: 'Ref', uri: gif.uri, mediaType: 'image/gif', name: 'new.gif' }] },
        ],
      })
      const parts = userParts(prompts[0]!)
      assert.match(parts[0] ?? '', /earlier image old\.png .* omitted to bound the prompt/)
      assert.deepStrictEqual(parts.slice(1), ['text:second', 'file:image/gif:R0lGODlhAQABAAAAACw='])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an image whose reference advertises a generic type is sent as the stored image', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxImagesPerRequest: 1 }, providers: [scripted({ vision: true, prompts })] })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      yield* run(kernel, withRef(image.uri, 'application/octet-stream', 'screen.png'))
      assert.deepStrictEqual(userParts(prompts[0]!), ['text:look', `file:image/png:${pngBase64}`])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a stored file whose reference claims an image is described and takes no image slot', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxImagesPerRequest: 1 }, providers: [scripted({ vision: true, prompts })] })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      const blob = yield* kernel.invoke(artifactsPut, { base64: 'AAECAwQF', name: 'blob.bin' })
      yield* run(kernel, {
        model: 'scripted/default',
        messages: [
          {
            role: 'user',
            content: 'look',
            attachments: [
              { _tag: 'Ref', uri: image.uri, mediaType: 'image/png', name: 'screen.png' },
              { _tag: 'Ref', uri: blob.uri, mediaType: 'image/png', name: 'blob.bin' },
            ],
          },
        ],
      })
      const parts = userParts(prompts[0]!)
      assert.deepStrictEqual(parts.slice(1), [`file:image/png:${pngBase64}`], 'the real image keeps the only slot')
      assert.match(parts[0] ?? '', /blob\.bin \(application\/octet-stream, 6 B\) cannot be sent to a model/)
      assert.notInclude(parts[0] ?? '', 'omitted to bound the prompt')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a zero image budget sends no file part and describes each image', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxImagesPerRequest: 0 }, providers: [scripted({ vision: true, prompts })] })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      yield* run(kernel, withRef(image.uri, 'image/png', 'screen.png'))
      const parts = userParts(prompts[0]!)
      assert.lengthOf(parts, 1)
      assert.match(parts[0] ?? '', /earlier image screen\.png \(70 B, 1×1 px\) omitted to bound the prompt/)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a repeated reference counts as two occurrences, so only the newest carries the bytes', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const prompts: Array<Prompt.Prompt> = []
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxImagesPerRequest: 1 }, providers: [scripted({ vision: true, prompts })] })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      const ref = { _tag: 'Ref' as const, uri: image.uri, mediaType: 'image/png', name: 'screen.png' }
      yield* run(kernel, { model: 'scripted/default', messages: [{ role: 'user', content: 'look', attachments: [ref, ref] }] })
      const parts = userParts(prompts[0]!)
      assert.deepStrictEqual(parts.slice(1), [`file:image/png:${pngBase64}`])
      assert.equal(parts[0]?.match(/omitted to bound the prompt/g)?.length, 1, 'the earlier occurrence is described once')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const event = (type: string, data: Readonly<Record<string, Schema.Json>>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const answer = [
  event('message_start', {
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  }),
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'a dot' } }),
  event('content_block_stop', { index: 0 }),
  event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }),
  event('message_stop', {}),
].join('')

const MessagesBody = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      content: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          text: Schema.optionalKey(Schema.String),
          source: Schema.optionalKey(Schema.Struct({ type: Schema.String, media_type: Schema.String, data: Schema.String })),
        }),
      ),
    }),
  ),
})

describe('Anthropic vision over HTTP', () => {
  it.live('an attached artifact image is sent as a base64 image block in the Messages API request', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const server = yield* httpStub(() => Effect.succeed(HttpServerResponse.text(answer, { contentType: 'text/event-stream' })))
      const kernel = yield* artifactsKernel({
        scratch: dir,
        providers: [anthropicProvider()],
        models: { accounts: [{ id: 'work', provider: 'anthropic', apiKey: 'secret:ANTHROPIC_TEST_KEY', baseUrl: server.baseUrl }] },
      })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      const parts = yield* run(kernel, { ...withRef(image.uri, 'image/png', 'screen.png'), model: 'anthropic/claude-sonnet-4-5' })
      assert.include(
        Array.from(parts)
          .flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : []))
          .join(''),
        'a dot',
      )
      const body = Schema.decodeUnknownSync(Schema.fromJsonString(MessagesBody))(server.received[0]?.body)
      assert.deepStrictEqual(body.messages[0]?.content, [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBase64 } },
      ])
    }).pipe(
      withInvocation(alice),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ANTHROPIC_TEST_KEY: 'sk-ant-test' }))),
    ),
  )
})

const chunk = (delta: Readonly<Record<string, Schema.Json>>, finish: string | null, usage?: Readonly<Record<string, number>>) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'vision', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage === undefined ? {} : { usage }) })}\n\n`
const completion = [
  chunk({ role: 'assistant', content: 'a dot' }, null),
  chunk({}, 'stop', { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }),
  'data: [DONE]\n\n',
].join('')

const ChatBody = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      content: Schema.Union([
        Schema.String,
        Schema.Array(
          Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String), image_url: Schema.optionalKey(Schema.Struct({ url: Schema.String })) }),
        ),
      ]),
    }),
  ),
})

describe('OpenAI-compatible vision over HTTP', () => {
  it.live('an attached artifact image is sent as an image_url data URL in the chat completions request', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const server = yield* httpStub(() => Effect.succeed(HttpServerResponse.text(completion, { contentType: 'text/event-stream' })))
      const kernel = yield* artifactsKernel({
        scratch: dir,
        providers: [openAiCompatibleProvider({ id: 'local', baseUrl: server.baseUrl, catalog: [{ name: 'vision', vision: true }] })],
        models: { accounts: [{ id: 'lan', provider: 'local', apiKey: 'secret:LOCAL_TEST_KEY' }] },
      })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      yield* run(kernel, { ...withRef(image.uri, 'image/png', 'screen.png'), model: 'local/vision' })
      const body = Schema.decodeUnknownSync(Schema.fromJsonString(ChatBody))(server.received[0]?.body)
      const user = body.messages.find(message => message.role === 'user')
      assert.deepStrictEqual(user?.content, [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
      ])
    }).pipe(
      withInvocation(alice),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ LOCAL_TEST_KEY: 'sk-local' }))),
    ),
  )
})

/** One Responses API event stream of a three-word answer, shaped as `@effect/ai-openai` reads it. */
const responsesAnswer = [
  event('response.created', {
    sequence_number: 0,
    response: { id: 'resp_1', object: 'response', created_at: 0, status: 'in_progress', model: 'gpt-5-mini', output: [] },
  }),
  event('response.output_text.delta', { sequence_number: 1, item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'a dot', logprobs: [] }),
  event('response.completed', {
    sequence_number: 2,
    response: {
      id: 'resp_1',
      object: 'response',
      created_at: 0,
      status: 'completed',
      model: 'gpt-5-mini',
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

const ResponsesBody = Schema.Struct({
  input: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      content: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          text: Schema.optionalKey(Schema.String),
          image_url: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
})

describe('OpenAI Responses vision over HTTP', () => {
  it.live('an attached artifact image is sent as an input_image data URL in the Responses request', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const server = yield* httpStub(() => Effect.succeed(HttpServerResponse.text(responsesAnswer, { contentType: 'text/event-stream' })))
      const kernel = yield* artifactsKernel({
        scratch: dir,
        providers: [openAiProvider()],
        models: { accounts: [{ id: 'work', provider: 'openai', apiKey: 'secret:OPENAI_TEST_KEY', baseUrl: server.baseUrl }] },
      })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' })
      const parts = yield* run(kernel, { ...withRef(image.uri, 'image/png', 'screen.png'), model: 'openai/gpt-5-mini' })
      assert.include(
        Array.from(parts)
          .flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : []))
          .join(''),
        'a dot',
      )
      const body = Schema.decodeUnknownSync(Schema.fromJsonString(ResponsesBody))(server.received[0]?.body)
      const user = body.input.find(item => item.role === 'user')
      assert.deepStrictEqual(user?.content[0], { type: 'input_text', text: 'look' })
      assert.deepInclude(user?.content[1], { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` })
    }).pipe(
      withInvocation(alice),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ OPENAI_TEST_KEY: 'sk-openai-test' }))),
    ),
  )
})
