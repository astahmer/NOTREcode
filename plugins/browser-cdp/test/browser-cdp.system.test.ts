import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentBrowserBuiltin } from '@notrecode/agent-browser/builtin'
import { browserClose, browserEngines, browserNavigate, BrowserRefused, browserSnapshot } from '@notrecode/agent-browser/contracts'
import { browserCdpBuiltin } from '@notrecode/browser-cdp/builtin'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SecretNotFound, Secrets } from '@notrecode/runtime-contracts/secrets'
import { makeNodeHttpServer } from '@notrecode/transport/node-server'
import { Effect, Redacted, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { runningChrome } from '@notrecode/agent-browser/testing'

/**
 * The claim: a thread opens its page in a Chrome that already runs, without its sign-ins unless the settings say so, and
 * closing the thread leaves that Chrome and the tabs its owner has in it alone. The Chrome is a real Chromium with a
 * profile that holds a sign-in cookie; the page says in its title which cookie it got.
 */

const page = '<!doctype html><title>signed out</title><script>if (document.cookie) document.title = document.cookie</script>'

const site = Effect.gen(function* () {
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(Effect.map(HttpServerRequest.HttpServerRequest, () => HttpServerResponse.text(page, { headers: { 'content-type': 'text/html' } })))

  return HttpServer.formatAddress(server.address)
})

const kernelWith = (config: typeof browserCdpBuiltin.config.Type, secret?: string) =>
  Effect.gen(function* () {
    const browser = yield* Effect.promise(() => agentBrowserBuiltin.load({}))
    const cdp = yield* Effect.promise(() => browserCdpBuiltin.load(config))

    return yield* makeKernel([...browser, ...cdp])
  }).pipe(
    Effect.provideService(Secrets, {
      resolve: ref =>
        secret === undefined
          ? Effect.fail(new SecretNotFound({ ref, variable: 'NONE', message: `${ref} is not set`, hint: 'notre secrets set chrome' }))
          : Effect.succeed(Redacted.make(secret)),
    }),
  )

const threadId = 'thread-cdp'

describe('a browser that already runs', () => {
  it.live(
    'opens a thread in a running Chrome, signed out by default and signed in when its own profile is chosen, and leaves that Chrome open',
    () =>
      Effect.gen(function* () {
        const origin = yield* site
        const { context, endpoint } = yield* runningChrome
        yield* Effect.promise(() => context.addCookies([{ name: 'session', value: 'ada', url: origin }]))
        const before = context.pages().length
        const titleIn = (config: typeof browserCdpBuiltin.config.Type, secret?: string) =>
          Effect.gen(function* () {
            const kernel = yield* kernelWith(config, secret)
            yield* kernel.invoke(browserNavigate, { threadId, url: origin, engine: 'cdp' })
            const { title } = yield* kernel.invoke(browserSnapshot, { threadId })
            yield* kernel.invoke(browserClose, { threadId })

            return title
          }).pipe(Effect.scoped)

        assert.strictEqual(yield* titleIn({ endpoint }), 'signed out', 'a private window has no sign-in')
        assert.strictEqual(yield* titleIn({ endpoint: 'secret:chrome', profile: 'own' }, endpoint), 'session=ada', 'its own profile is signed in')
        assert.strictEqual(context.pages().length, before, 'the tabs its owner has are the ones left')
        assert.strictEqual(yield* Effect.promise(async () => (await context.newPage()).evaluate(() => 1 + 1)), 2, 'the Chrome still runs')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )

  it.live('lists the browser with what is missing until it has an address, and names the secret that is not set', () =>
    Effect.gen(function* () {
      const bare = yield* kernelWith({})
      const row = (yield* bare.invoke(browserEngines, {})).engines.find(each => each.engine === 'cdp')
      assert.isFalse(row?.ready)
      assert.include(row?.hint, 'notre plugins configure browser-cdp')
      const refused = yield* Effect.flip(bare.invoke(browserNavigate, { threadId, url: 'http://localhost:1', engine: 'cdp' }))
      assert.isTrue(Schema.is(BrowserRefused)(refused) && refused.hint === row?.hint, refused.message)

      const unset = yield* kernelWith({ endpoint: 'secret:chrome' })
      const missing = yield* Effect.flip(unset.invoke(browserNavigate, { threadId, url: 'http://localhost:1', engine: 'cdp' }))
      assert.isTrue(Schema.is(BrowserRefused)(missing) && missing.hint === 'notre secrets set chrome', missing.message)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('takes a DevTools address or a secret, and nothing else', () => {
    const accepts = (endpoint: string) => Schema.is(browserCdpBuiltin.config)({ endpoint })
    assert.isTrue(accepts('http://127.0.0.1:9222') && accepts('wss://hosted.example/devtools?token=x') && accepts('secret:CHROME'))
    assert.isFalse(accepts('127.0.0.1:9222') || accepts('secret:not a name') || accepts('file:///etc/passwd'))
  })
})
