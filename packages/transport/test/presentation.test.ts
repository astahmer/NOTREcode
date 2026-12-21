import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { connect } from '../src/client.ts'
import { Authenticate, serve, Unauthenticated } from '../src/index.ts'

const ping = defineOperation({ id: 'test.ping', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ ok: Schema.Boolean }) })

const plugin = definePlugin({
  id: 'presentation-fixtures',
  version: '1.0.0',
  operations: [ping],
  setup: Effect.succeed([contribute(ping).impl({ name: 'impl', run: () => Effect.succeed({ ok: true }) })]),
})

/** A credential bound to one origin, as a browser session is: it holds only where the request says it was presented. */
const boundTo = (host: () => string, seen: Array<string | undefined>) =>
  Layer.succeed(Authenticate, {
    authenticate: (_token, presentation) => {
      seen.push(presentation?.host)
      return presentation?.host === host()
        ? Effect.succeed({ participant: { id: 'phone', kind: 'human' }, scope: {} })
        : Effect.fail(new Unauthenticated({ reason: 'presented on another origin' }))
    },
  })

describe('where a token is presented', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer), { excludeTestServices: true })(it => {
    it.effect('reaches the credential resolver as the request Host, over WebSocket and HTTP', () =>
      Effect.gen(function* () {
        const seen: Array<string | undefined> = []
        let host = ''
        const kernel = yield* makeKernel([plugin])
        const server = yield* serve({ expose: ['test.ping'] }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(boundTo(() => host, seen)))
        host = new URL(server.url).host

        const client = yield* connect(server.wsUrl, { token: 'bound-token' })
        assert.deepStrictEqual(yield* client.invoke(ping, {}), { ok: true })
        assert.deepStrictEqual(yield* client.invoke(ping, {}), { ok: true })

        const http = yield* HttpClient.HttpClient
        const response = yield* http.execute(
          HttpClientRequest.post(`${server.url}/invoke/test.ping`).pipe(
            HttpClientRequest.bodyText('{}', 'application/json'),
            HttpClientRequest.setHeader('authorization', 'Bearer bound-token'),
          ),
        )
        assert.strictEqual(response.status, 200)
        assert.isTrue(seen.length >= 2, 'the Hello and the HTTP call both ask')
        assert.deepStrictEqual(new Set(seen), new Set([host]))
      }),
    )
  })
})
