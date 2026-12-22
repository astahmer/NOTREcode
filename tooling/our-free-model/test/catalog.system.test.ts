import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { ConfigProvider, Effect, Layer, Option, Redacted, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { modelsInvoke, modelsList } from '../../../plugins/models/src/contracts.ts'
import { modelsPlugins } from '../../../plugins/models/src/providers.ts'
import { envSecrets } from '../../../plugins/models/src/secrets.ts'
import { defaultSecretRef, discoverFreeAccount, pinnedModels, providerId, type SetupRefused, upstream } from '../catalog.ts'

/** The key a user provisions for the gateway alone: this fixture's own value, nobody's real key. */
const gatewayKey = 'ofm-fixture-forward-key'
const modelsPath = '/v1/models'
const chatPath = '/v1/chat/completions'

/** One row of a `/v1/models` answer; `channel` only when a gateway names the lane it served the row from. */
interface Row {
  readonly id: string
  readonly object: string
  readonly created: number
  readonly owned_by: string
  readonly channel?: string
}
const row = (id: string, extra: { readonly channel?: string } = {}): Row => ({ id, object: 'model', created: 0, owned_by: 'our-free-model', ...extra })

const json = (status: number, body: { readonly error: { readonly message: string } } | { readonly object: 'list'; readonly data: ReadonlyArray<Row> }) =>
  HttpServerResponse.text(JSON.stringify(body), { status, contentType: 'application/json' })

/** One server delta of a real chat completion, in the shape the gateway streams. */
const chunk = (delta: { readonly role?: 'assistant'; readonly content?: string }, finish?: string) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`

const completion = [chunk({ role: 'assistant', content: 'po' }), chunk({ content: 'ng' }), chunk({}, 'stop'), 'data: [DONE]\n\n'].join('')

/** What one request carried, read the way the helper and the provider should send it. */
interface Received {
  readonly method: string
  readonly path: string
  readonly authorization: string | undefined
  /** The `model` a `POST /v1/chat/completions` body named, decoded with a schema at the boundary. */
  readonly model: string | undefined
}

interface Fixture {
  /** `http://127.0.0.1:<port>`, what the standalone prints. */
  readonly baseUrl: string
  /** Every request the server answered, in order: what the helper and the model call actually sent. */
  readonly received: ReadonlyArray<Received>
}

const TurnBody = Schema.Struct({ model: Schema.String })

/**
 * A real loopback gateway: a plain HTTP server on an ephemeral port, answering with the shapes the standalone's
 * `/v1/models` and `/v1/chat/completions` routes publish. No mock: the helper and the provider under test speak HTTP to
 * it through `HttpClient`, and the assertions read the bytes that arrived.
 */
const gateway = (answer: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse>) =>
  Effect.gen(function* () {
    const received: Array<Received> = []
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const baseUrl = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const sent = request.method === 'POST' ? Option.getOrUndefined(decodeTurn(yield* request.json)) : undefined
          received.push({ method: request.method, path: request.url, authorization: request.headers['authorization'], model: sent?.model })
          return yield* answer(request)
        }),
      )
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))

    const fixture: Fixture = { baseUrl, received }
    return fixture
  })

/**
 * The audited gateway's roster, plus everything the helper must not emit: a paid lookalike of a free id, an alias a
 * client invented, rows only a credentialed channel or the EAC lane serves, and a pinned id whose row declares the wrong
 * lane.
 */
const roster = [
  row('deepseek-v4.1-flash-free'),
  row('mimo-v2.6-flash-free'),
  row('nemotron-3.5-lightning-free'),
  row('kilo-auto/free'),
  row('scaledown/toolcall:free'),
  row('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free'),
  row('deepseek-v4.1-flash'),
  row('mimo-v2.6-flash'),
  row('my-own-alias'),
  row('qoder/qwen3-coder-plus'),
  row('zcode/glm-5'),
  row('eac/claude-opus-4-5'),
  row('baidu/ernie-5.5-flash-preview:free', { channel: 'eac' }),
]

const decodeTurn = Schema.decodeUnknownOption(TurnBody)

const authorized = (request: HttpServerRequest.HttpServerRequest) => request.headers['authorization'] === `Bearer ${gatewayKey}`

const freeRosterGateway = () =>
  gateway(request => {
    if (!authorized(request)) return Effect.succeed(json(401, { error: { message: 'missing or invalid API key' } }))
    if (request.method === 'GET' && request.url === modelsPath) return Effect.succeed(json(200, { object: 'list', data: roster }))
    if (request.method === 'POST' && request.url === chatPath) return Effect.succeed(HttpServerResponse.text(completion, { contentType: 'text/event-stream' }))
    return Effect.succeed(json(404, { error: { message: 'not found' } }))
  })

/** The helper over a real fetch client: the fixture gateway is a real socket, so nothing here is a mock. */
const discover = (input: Parameters<typeof discoverFreeAccount>[0]) => discoverFreeAccount(input).pipe(Effect.provide(FetchHttpClient.layer))

const refusal = (endpoint: string, apiKey: string = gatewayKey) =>
  Effect.map(Effect.flip(discover({ endpoint, apiKey: Redacted.make(apiKey) })), (error: SetupRefused) => error.reason)

describe('the Our Free Model free roster', () => {
  // The stanza is one `models.accounts` row: a custom OpenAI-compatible provider, the loopback `/v1` base the standalone
  // prints, and exactly the pinned free ids this gateway served — never a paid lookalike, an invented alias, a
  // credentialed channel's row or the EAC lane.
  it.live('emits only the confirmed free ids the gateway served, keeping every slash', () =>
    Effect.gen(function* () {
      const fixture = yield* freeRosterGateway()
      const discovery = yield* discover({ endpoint: `${fixture.baseUrl}/v1`, apiKey: Redacted.make(gatewayKey) })
      assert.deepStrictEqual(discovery.account, {
        id: providerId,
        provider: providerId,
        apiKey: defaultSecretRef,
        baseUrl: `${fixture.baseUrl}/v1`,
        models: [
          'deepseek-v4.1-flash-free',
          'mimo-v2.6-flash-free',
          'nemotron-3.5-lightning-free',
          'kilo-auto/free',
          'scaledown/toolcall:free',
          'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
        ],
      })
      // Nothing the helper returns may carry the gateway's key: the stanza names a reference, and the report names ids.
      assert.ok(!JSON.stringify(discovery).includes(gatewayKey))
      assert.deepStrictEqual(discovery.ignored.map(entry => entry.id).sort(), [
        'baidu/ernie-5.5-flash-preview:free',
        'deepseek-v4.1-flash',
        'eac/claude-opus-4-5',
        'mimo-v2.6-flash',
        'my-own-alias',
        'qoder/qwen3-coder-plus',
        'zcode/glm-5',
      ])
      assert.deepStrictEqual(
        discovery.absent.map(model => model.id).filter(id => ['deepseek-v4.1-flash-free', 'kilo-auto/free'].includes(id)),
        [],
      )
      assert.ok(discovery.absent.length > 0, 'the pinned ids this gateway did not serve are reported, never substituted')
      assert.deepStrictEqual(
        fixture.received.map(entry => [entry.method, entry.path]),
        [['GET', modelsPath]],
      )
    }),
  )

  // A gateway the helper cannot trust gets no request at all: the address is checked before any socket, so a LAN address,
  // a wildcard bind, a public host or a base that is not `/v1` fails before the key is used.
  it.live('refuses an endpoint that is not a loopback /v1 without sending a request', () =>
    Effect.gen(function* () {
      const fixture = yield* freeRosterGateway()
      const endpoints = [
        'http://192.0.2.10:18900/v1',
        'http://0.0.0.0:18900/v1',
        'http://[::]:18900/v1',
        'https://gateway.example.test/v1',
        'http://127.0.0.1:18900/v1/chat/completions',
        'http://127.0.0.1:18900',
        'not-a-url',
      ]
      for (const endpoint of endpoints) {
        assert.strictEqual(yield* refusal(endpoint), 'endpoint', endpoint)
      }
      assert.deepStrictEqual(fixture.received, [])
    }),
  )

  // `secret:` is a reference, and a reference is written where the key is not: an empty or pasted key is refused before
  // the fetch, and the hint says which reference to write.
  it.live('refuses a missing gateway key before sending a request', () =>
    Effect.gen(function* () {
      const fixture = yield* freeRosterGateway()
      assert.strictEqual(yield* refusal(`${fixture.baseUrl}/v1`, ''), 'missing-key')
      assert.deepStrictEqual(fixture.received, [])
    }),
  )

  it.live('refuses a redirecting gateway', () =>
    Effect.gen(function* () {
      const elsewhere = yield* gateway(() => Effect.succeed(HttpServerResponse.text('{}', { contentType: 'application/json' })))
      const fixture = yield* gateway(() => Effect.succeed(HttpServerResponse.empty({ status: 302, headers: { location: `${elsewhere.baseUrl}/v1/models` } })))
      assert.strictEqual(yield* refusal(`${fixture.baseUrl}/v1`), 'redirect')
    }),
  )

  it.live('refuses a gateway that rejects the key', () =>
    Effect.gen(function* () {
      const fixture = yield* gateway(() => Effect.succeed(json(401, { error: { message: 'missing or invalid API key' } })))
      assert.strictEqual(yield* refusal(`${fixture.baseUrl}/v1`), 'unauthenticated')
    }),
  )

  it.live('refuses an oversized, a malformed and an unroutable catalog', () =>
    Effect.gen(function* () {
      const oversized = yield* gateway(() =>
        Effect.succeed(json(200, { object: 'list', data: Array.from({ length: 4_000 }, (_, index) => row(`filler-${index}-free`)) })),
      )
      assert.strictEqual(yield* refusal(`${oversized.baseUrl}/v1`), 'oversized')
      const malformed = yield* gateway(() => Effect.succeed(HttpServerResponse.text('{"data":"nope"}', { contentType: 'application/json' })))
      assert.strictEqual(yield* refusal(`${malformed.baseUrl}/v1`), 'malformed')
      const junk = yield* gateway(() => Effect.succeed(HttpServerResponse.text('not json at all', { contentType: 'application/json' })))
      assert.strictEqual(yield* refusal(`${junk.baseUrl}/v1`), 'malformed')
      const paidOnly = yield* gateway(() => Effect.succeed(json(200, { object: 'list', data: [row('deepseek-v4.1-flash'), row('gpt-5.5')] })))
      assert.strictEqual(yield* refusal(`${paidOnly.baseUrl}/v1`), 'empty')
    }),
  )

  // The whole point of the stanza: notrecode boots on it, `models.list` shows the exact route the gateway serves, and a
  // turn leaves the provider prefix behind — the gateway receives the upstream id and the gateway-only key.
  it.live('boots on the emitted stanza: models.list shows the route and a turn sends the exact upstream id', () =>
    Effect.gen(function* () {
      const fixture = yield* freeRosterGateway()
      const discovery = yield* discover({ endpoint: `${fixture.baseUrl}/v1`, apiKey: Redacted.make(gatewayKey) })
      // The gateway key reaches the provider as the environment value its `secret:` reference names; the stanza itself
      // carries the reference alone.
      const kernel = yield* makeKernel([usagePlugin, ...modelsPlugins({ accounts: [discovery.account], retry: { retries: 0 } }, FetchHttpClient.layer)]).pipe(
        Effect.provide(Layer.mergeAll(memoryUsageStore, envSecrets)),
      )
      const listed = yield* kernel.invoke(modelsList, { provider: providerId })
      assert.deepStrictEqual(
        listed.filter(model => model.available).map(model => model.id),
        discovery.account.models.map(id => `${providerId}/${id}`),
      )
      const asked = `${providerId}/deepseek-v4.1-flash-free`
      const parts = yield* Stream.runCollect(kernel.stream(modelsInvoke, { model: asked, messages: [{ role: 'user', content: 'ping' }] })).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ OUR_FREE_MODEL_KEY: gatewayKey }))),
      )
      assert.strictEqual(
        Array.from(parts)
          .flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : []))
          .join(''),
        'pong',
      )
      const chat = fixture.received.filter(entry => entry.path === chatPath)
      assert.strictEqual(chat.length, 1, 'one turn, one chat completion')
      assert.strictEqual(chat[0]?.model, 'deepseek-v4.1-flash-free', 'the gateway receives the upstream id, not the prefixed one')
      assert.strictEqual(chat[0]?.authorization, `Bearer ${gatewayKey}`)
    }),
  )

  it('pins the audited revision and every id to one of its two keyless lanes', () => {
    assert.deepStrictEqual([...new Set(pinnedModels.map(model => model.lane))].sort(), ['anonymous', 'kilo'])
    assert.strictEqual(new Set(pinnedModels.map(model => model.id)).size, pinnedModels.length, 'no id is pinned twice')
    // The allowlist is only as good as the revision it was read from: both are pinned together.
    assert.strictEqual(upstream.repository, 'Ebony-Vinyl/dsh-our-free-model')
    assert.strictEqual(upstream.release, '2.9.2')
    assert.match(upstream.revision, /^[0-9a-f]{40}$/u)
    assert.strictEqual(upstream.listener, 'GET /v1/models')
    assert.ok(pinnedModels.some(model => model.family === 'DeepSeek V4.1 Flash'))
    assert.ok(pinnedModels.some(model => model.family === 'MiMo'))
    assert.ok(pinnedModels.some(model => model.family === 'Nemotron'))
    assert.ok(pinnedModels.some(model => model.id === 'kilo-auto/free'))
  })
})
