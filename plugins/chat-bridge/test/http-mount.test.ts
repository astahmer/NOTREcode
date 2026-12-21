import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { layerStaticTokens } from '@notrecode/transport'
import type { HttpMountEntry, MountedRoute } from '@notrecode/transport/http-mount'
import { Effect } from 'effect'
import { HttpServerRequest } from 'effect/http'
import { httpMount } from '../src/http-mount.ts'

/**
 * Multiplayer M57 (D140 PROPOSED): `POST /chat-bridge/events/<platform>` is anonymous on the wire, so it exists only where
 * a platform pushes events over HTTP (Slack), and it stops reading a body past its limit instead of holding all of it.
 */
const prefix = '/chat-bridge/events/'

const routeFor = (entry: HttpMountEntry | undefined) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([])
    return yield* httpMount({
      kernel,
      prefix,
      entry,
      participant: { id: 'owner', kind: 'human' },
      authenticate: layerStaticTokens(new Map()),
      resolveSecret: () => Effect.succeed(undefined),
    })
  })

const slackOn: HttpMountEntry = { enabled: true, config: { platform: 'slack' } }

/** One request through the route, as the server hands it over. A streamed body needs `duplex`, which the DOM types lack. */
const post = (route: MountedRoute, path: string, body: BodyInit) => {
  const init: RequestInit & { readonly duplex: 'half' } = { method: 'POST', body, duplex: 'half' }
  return route.app.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request(`http://127.0.0.1${path}`, init))),
    Effect.map(response => response.status),
  )
}

describe('the chat-bridge events route (M57)', () => {
  it.effect('is served only with the bridge on and a platform that pushes events over HTTP', () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* routeFor(undefined), 'the bridge off by default')
      assert.isUndefined(yield* routeFor({ enabled: false, config: { platform: 'slack' } }), 'the bridge turned off')
      assert.isUndefined(yield* routeFor({ enabled: true }), 'Discord, the default platform, is read over its Gateway')
      assert.isUndefined(yield* routeFor({ enabled: true, config: { platform: 'discord' } }), 'Discord named')
      assert.strictEqual((yield* routeFor(slackOn))?.prefix, prefix)
      // M59 (D145): Discord and Slack bridged together still need Slack's route; the list wins over `platform`.
      assert.strictEqual((yield* routeFor({ enabled: true, config: { platforms: ['discord', 'slack'] } }))?.prefix, prefix)
      assert.isUndefined(yield* routeFor({ enabled: true, config: { platform: 'slack', platforms: ['discord'] } }), 'the list names Discord alone')
    }).pipe(Effect.scoped),
  )

  it.live('stops reading a body past its limit and answers 413, and a malformed path is a 404', () =>
    Effect.gen(function* () {
      const route = yield* routeFor(slackOn)
      assert.isDefined(route)
      if (route === undefined) return
      // A sender that never stops: the route must give up once the limit is passed rather than read it all.
      const chunk = new Uint8Array(64 * 1024).fill(0x61)
      const endless = new ReadableStream<Uint8Array>({ pull: controller => controller.enqueue(chunk) })
      assert.strictEqual(yield* post(route, `${prefix}slack`, endless).pipe(Effect.timeout('5 seconds')), 413)
      assert.strictEqual(yield* post(route, `${prefix}%E0`, '{}'), 404)
    }).pipe(Effect.scoped),
  )
})
