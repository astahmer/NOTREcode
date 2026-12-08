import { assert, describe, it } from '@effect/vitest'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { ConfigProvider, Effect, Layer } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { modelsList } from '../src/contracts.ts'
import { deepseekProvider } from '../src/deepseek.ts'
import { openRouterProvider } from '../src/openrouter.ts'
import { modelsKernel } from './harness.ts'

/**
 * `models.list { read: true }`: an OpenAI-compatible provider asks its server for its own `GET /models` list with the
 * paying account's key, and lists it in place of the catalog kept by hand while it is fresh. A plain listing never
 * reaches the network, and a server that fails or lists nothing leaves the kept catalog answering.
 */

/** A `GET /models` server answering `status` with `body`; it counts the requests and keeps the authorization they carried. */
const modelListServer = (answer: { readonly status: number; readonly body: unknown }) =>
  Effect.gen(function* () {
    const received: Array<{ readonly path: string; readonly authorization: string | undefined }> = []
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const baseUrl = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          received.push({ path: new URL(request.url, 'http://server.invalid').pathname, authorization: request.headers['authorization'] })
          return HttpServerResponse.jsonUnsafe(answer.body, { status: answer.status })
        }),
      )
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))
    return { baseUrl, received }
  })

const gatewayList = {
  object: 'list',
  data: [
    { id: 'deepseek-chat', object: 'model', type: 'chat', modalities: { input: ['text'] } },
    { id: 'deepseek-v5', object: 'model', type: 'chat', modalities: { input: ['text', 'image/png'] } },
    { id: 'text-embedding-3-small', object: 'model', type: 'embedding' },
    // A plain OpenAI answer says neither what a model is for nor what it reads: it is a chat model with no vision claim.
    { id: 'deepseek-reasoner', object: 'model' },
  ],
}

const withKey = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ DEEPSEEK_TEST_KEY: 'sk-deepseek-test' }))))

const idsOf = (models: ReadonlyArray<{ readonly id: string; readonly provider: string }>, provider: string) =>
  models.filter(model => model.provider === provider).map(model => model.id)

describe('a provider’s own model list', () => {
  it.live('read: true lists the chat models the server answers, with the paying key; a plain listing stays off the network', () =>
    withKey(
      Effect.gen(function* () {
        const server = yield* modelListServer({ status: 200, body: gatewayList })
        const kernel = yield* modelsKernel([deepseekProvider()], {
          accounts: [{ id: 'work', provider: 'deepseek', apiKey: 'secret:DEEPSEEK_TEST_KEY', baseUrl: server.baseUrl }],
        })
        const kept = idsOf(yield* kernel.invoke(modelsList, { provider: 'deepseek' }), 'deepseek')
        assert.isAbove(kept.length, 0, 'the kept catalog answers before any read')
        assert.strictEqual(server.received.length, 0, 'a plain listing sends no request')

        const read = yield* kernel.invoke(modelsList, { provider: 'deepseek', read: true })
        assert.deepStrictEqual(idsOf(read, 'deepseek'), ['deepseek/deepseek-chat', 'deepseek/deepseek-v5', 'deepseek/deepseek-reasoner'])
        assert.deepStrictEqual(server.received, [{ path: '/models', authorization: 'Bearer sk-deepseek-test' }])
        const byId = new Map(read.map(model => [model.id, model]))
        assert.isTrue(byId.get('deepseek/deepseek-v5')?.vision, 'an image input modality is vision')
        assert.isTrue(byId.get('deepseek/deepseek-chat')?.available)
        assert.isNotNull(byId.get('deepseek/deepseek-chat')?.price, 'a model the kept catalog prices keeps its price')

        // The read stands for the catalog while it is fresh: the next listings answer it, with no second request.
        assert.deepStrictEqual(idsOf(yield* kernel.invoke(modelsList, {}), 'deepseek'), idsOf(read, 'deepseek'))
        yield* kernel.invoke(modelsList, { read: true })
        assert.strictEqual(server.received.length, 1, 'a fresh read is not repeated')
      }),
    ),
  )

  it.live('a server that refuses or lists nothing leaves the kept catalog, and the key never reaches the answer', () =>
    withKey(
      Effect.gen(function* () {
        const refused = yield* modelListServer({ status: 401, body: { error: { message: 'invalid key sk-deepseek-test' } } })
        const kernel = yield* modelsKernel([deepseekProvider()], {
          accounts: [{ id: 'work', provider: 'deepseek', apiKey: 'secret:DEEPSEEK_TEST_KEY', baseUrl: refused.baseUrl }],
        })
        const kept = idsOf(yield* kernel.invoke(modelsList, { provider: 'deepseek' }), 'deepseek')
        const answer = yield* kernel.invoke(modelsList, { provider: 'deepseek', read: true })
        assert.deepStrictEqual(idsOf(answer, 'deepseek'), kept)
        assert.notInclude(JSON.stringify(answer), 'sk-deepseek-test')

        const empty = yield* modelListServer({ status: 200, body: { object: 'list', data: [] } })
        const emptyKernel = yield* modelsKernel([deepseekProvider()], {
          accounts: [{ id: 'work', provider: 'deepseek', apiKey: 'secret:DEEPSEEK_TEST_KEY', baseUrl: empty.baseUrl }],
        })
        assert.deepStrictEqual(idsOf(yield* emptyKernel.invoke(modelsList, { provider: 'deepseek', read: true }), 'deepseek'), kept)
      }),
    ),
  )

  it.live('a provider with no account, or a router that opts out, sends no request', () =>
    withKey(
      Effect.gen(function* () {
        const server = yield* modelListServer({ status: 200, body: gatewayList })
        const noAccount = yield* modelsKernel([deepseekProvider()])
        yield* noAccount.invoke(modelsList, { read: true })
        const router = yield* modelsKernel([openRouterProvider()], {
          accounts: [{ id: 'router', provider: 'openrouter', apiKey: 'secret:DEEPSEEK_TEST_KEY', baseUrl: server.baseUrl }],
        })
        yield* router.invoke(modelsList, { read: true })
        assert.strictEqual(server.received.length, 0)
      }),
    ),
  )
})
