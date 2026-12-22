import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerSession } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { connect } from '../src/client.ts'
import { type Authenticated, layerStaticTokens, serve } from '../src/index.ts'

/**
 * A session's `source` names the authenticated transport it came through: WebMCP's page channel refuses a caller whose
 * source is not its paired tab's (`plugins/webmcp/src/pages.ts`). A tab pairs over the page's WebSocket while a CLI or
 * agent drives it over `POST /invoke`, so both must report the one server's source, and another server must not.
 */
const sourceOf = defineOperation({ id: 'test.session.source', kind: 'query', input: Schema.Struct({}), output: Schema.Number })

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' }, owner: true, granted: new Set([sourceOf.id]) }

const makeServer = Effect.fn('test server')(function* (sources: Array<object>) {
  const plugin = definePlugin({
    id: 'session-source-fixtures',
    version: '1.0.0',
    operations: [sourceOf],
    setup: Effect.succeed([
      contribute(sourceOf).impl({
        name: 'impl',
        run: () =>
          Effect.gen(function* () {
            const session = yield* CallerSession
            if (session === undefined) return -1
            const known = sources.indexOf(session.source)
            if (known >= 0) return known
            sources.push(session.source)

            return sources.length - 1
          }),
      }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  return yield* serve({ expose: [sourceOf.id] }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([['alice-token', alice]]))),
  )
})

const overHttp = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(
      HttpClientRequest.post(`${url}/invoke/${sourceOf.id}`).pipe(
        HttpClientRequest.bodyText('{}', 'application/json'),
        HttpClientRequest.setHeader('authorization', 'Bearer alice-token'),
      ),
    )
    return yield* Schema.decodeUnknownEffect(Schema.Number)(yield* response.json)
  })

describe('a session names the transport it came through', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer), { excludeTestServices: true })(it => {
    it.effect('a WebSocket call and an HTTP call on one server share its source; another server has its own', () =>
      Effect.gen(function* () {
        const sources: Array<object> = []
        const server = yield* makeServer(sources)
        const socket = yield* connect(server.wsUrl, { token: 'alice-token' })

        const viaSocket = yield* socket.invoke(sourceOf, {})
        const viaSecondSocket = yield* (yield* connect(server.wsUrl, { token: 'alice-token' })).invoke(sourceOf, {})
        const viaHttp = yield* overHttp(server.url)
        assert.strictEqual(viaSocket, 0, 'the WebSocket call reaches its operation with a session')
        assert.strictEqual(viaSecondSocket, viaSocket, 'two connections to one server share its source')
        assert.strictEqual(viaHttp, viaSocket, 'an HTTP call on the same server shares the WebSocket’s source')

        const other = yield* makeServer(sources)
        assert.notStrictEqual(yield* overHttp(other.url), viaSocket, 'another server is another transport')
      }),
    )
  })
})
