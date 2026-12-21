import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { layerStaticTokens } from '@notrecode/transport'
import type { HttpMountEntry, MountedRoute } from '@notrecode/transport/http-mount'
import { Effect } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { chatBridgeRelay } from '../src/contracts.ts'
import { httpMount } from '../src/relay-mount.ts'

/**
 * Multiplayer M60 (D146 PROPOSED): a server holding the bot's Gateway for several servers serves the relay protocol the
 * Cloudflare Worker speaks at `/chat-bridge/relay`, so the other servers pull from it unchanged. The route exists only on
 * a Discord bridge set to `transport: gateway` and `routing: routed`; it hands each request, with its bearer token, to
 * `chatBridge.relay`, where the adapter checks the token.
 */
const prefix = '/chat-bridge/relay'

/** A stand-in `chatBridge.relay`: it answers what it was handed, so the test reads what the route passed on. */
const echo = definePlugin({
  id: 'relay-echo',
  version: '0.0.0',
  operations: [chatBridgeRelay],
  setup: Effect.succeed([
    contribute(chatBridgeRelay).impl({
      name: 'relay-echo',
      run: input => Effect.succeed({ status: 200, body: JSON.stringify(input), contentType: 'application/json' as const }),
    }),
  ]),
})

const routeFor = (entry: HttpMountEntry | undefined) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([echo])
    return yield* httpMount({
      kernel,
      prefix,
      entry,
      participant: { id: 'owner', kind: 'human' },
      authenticate: layerStaticTokens(new Map()),
      resolveSecret: () => Effect.succeed(undefined),
    })
  })

const hubOn: HttpMountEntry = { enabled: true, config: { routing: 'routed' } }

const send = (route: MountedRoute, input: { readonly method: string; readonly path: string; readonly body?: string; readonly authorization?: string }) =>
  route.app.pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(
        new Request(`http://127.0.0.1${input.path}`, {
          method: input.method,
          ...(input.body === undefined ? {} : { body: input.body }),
          headers: input.authorization === undefined ? {} : { authorization: input.authorization },
        }),
      ),
    ),
    Effect.flatMap(response =>
      Effect.map(
        Effect.promise(() => HttpServerResponse.toWeb(response).text()),
        text => ({ status: response.status, text }),
      ),
    ),
  )

describe('the chat-bridge relay route (M60)', () => {
  it.effect('is served only by the bridge that hears the platform itself and routes', () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* routeFor(undefined), 'the bridge off by default')
      assert.isUndefined(yield* routeFor({ enabled: true }), 'the single-listener lock, the default')
      assert.isUndefined(yield* routeFor({ enabled: true, config: { routing: 'routed', transport: 'relay' } }), 'a server that pulls from a relay')
      assert.strictEqual(
        (yield* routeFor({ enabled: true, config: { routing: 'routed', platforms: ['discord', 'slack'] } }))?.prefix,
        prefix,
        'Discord and Slack at once: Discord’s Gateway holder routes as before M66, Slack beside it stays on this server',
      )
      assert.isUndefined(yield* routeFor({ enabled: true, config: { routing: 'routed', platform: 'slack', transport: 'relay' } }), 'a Slack peer')
      assert.strictEqual(
        (yield* routeFor({ enabled: true, config: { routing: 'routed', platform: 'slack' } }))?.prefix,
        prefix,
        'the Slack server that receives the Request URL routes for the others (M66)',
      )
      assert.isUndefined(yield* routeFor({ enabled: false, config: { routing: 'routed' } }), 'the bridge turned off')
      assert.strictEqual((yield* routeFor(hubOn))?.prefix, prefix)
    }).pipe(Effect.scoped),
  )

  it.effect('hands the request, its query and its bearer token to chatBridge.relay', () =>
    Effect.gen(function* () {
      const route = yield* routeFor(hubOn)
      if (route === undefined) return assert.fail('no route')
      const pulled = yield* send(route, { method: 'GET', path: `${prefix}/relay/events?after=0&server=b`, authorization: 'Bearer token-1' })
      assert.strictEqual(pulled.status, 200)
      assert.deepStrictEqual(JSON.parse(pulled.text), {
        method: 'GET',
        path: '/relay/events',
        query: { after: '0', server: 'b' },
        authorization: 'Bearer token-1',
        body: '',
      })
      const posted = yield* send(route, { method: 'POST', path: `${prefix}/relay`, body: '{"_tag":"Touch","place":"p"}' })
      assert.deepStrictEqual(JSON.parse(posted.text), { method: 'POST', path: '/relay', query: {}, body: '{"_tag":"Touch","place":"p"}' })
    }).pipe(Effect.scoped),
  )
})
