import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Option, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpServer } from 'effect/http'
import { webAuthPlugin } from '../src/plugin.ts'
import { webAuthRoute } from '../src/route.ts'
import { tailnetLogin } from '../src/tailnet-identity.ts'

const tailnetHost = 'box.tail1234.ts.net'
const ownerLogin = 'owner@example.com'

/** What `tailscale serve` adds to a request it proxies from a tailnet device to this machine's loopback. */
const servedHeaders = {
  host: tailnetHost,
  origin: `https://${tailnetHost}`,
  'x-forwarded-for': '100.64.0.7',
  'tailscale-user-login': ownerLogin,
  'tailscale-user-name': 'Owner',
}

const Redeemed = Schema.Struct({ token: Schema.String, sessionId: Schema.String, participant: Schema.Struct({ id: Schema.String }), expiresAt: Schema.Int })
const decodeRedeemed = Schema.decodeUnknownEffect(Schema.fromJsonString(Redeemed))

const tailnetRequest = (url: string, headers: Readonly<Record<string, string>>) =>
  Object.entries(headers).reduce((request, [name, value]) => HttpClientRequest.setHeader(request, name, value), HttpClientRequest.post(`${url}/web/tailnet`))

const scenario = (
  title: string,
  options: { readonly tailnetLogins: ReadonlyArray<string> },
  body: (served: {
    readonly url: string
    readonly send: (headers: Readonly<Record<string, string>>) => Effect.Effect<{ status: number; setCookie: string; body: string }, unknown>
  }) => Effect.Effect<void, unknown>,
) =>
  it.effect(title, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const database = `${yield* fs.makeTempDirectoryScoped()}/web-auth.db`
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([webAuthPlugin({ tailnetLogins: [...options.tailnetLogins], ownerParticipant: { id: 'owner', kind: 'human' } })])
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* server.serve(webAuthRoute({ kernel }))
          const client = yield* HttpClient.HttpClient
          const url = HttpServer.formatAddress(server.address)
          const send = (headers: Readonly<Record<string, string>>) =>
            Effect.gen(function* () {
              const response = yield* client.execute(tailnetRequest(url, headers))

              return { status: response.status, setCookie: response.headers['set-cookie'] ?? '', body: yield* response.text }
            })
          yield* body({ url, send })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
      }),
    ).pipe(Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp])),
  )

describe('Tailscale identity headers', () => {
  it('are trusted only from this machine’s loopback, on a tailnet name, with no Funnel or tunnel marker', () => {
    const headers = { ...servedHeaders }
    assert.deepStrictEqual(tailnetLogin({ address: '127.0.0.1', headers }), Option.some(ownerLogin), 'tailscale serve dials loopback')
    assert.deepStrictEqual(tailnetLogin({ address: '::ffff:127.0.0.1', headers }), Option.some(ownerLogin))
    assert.deepStrictEqual(tailnetLogin({ address: '::1', headers }), Option.some(ownerLogin))
    for (const address of ['192.168.1.20', '100.64.0.7', '10.0.0.2', null])
      assert.isTrue(Option.isNone(tailnetLogin({ address, headers })), `a header sent from ${String(address)} reached the server around tailscaled`)
    assert.isTrue(
      Option.isNone(tailnetLogin({ address: '127.0.0.1', headers: { ...headers, 'tailscale-funnel-request': '?1' } })),
      'Funnel carries the internet',
    )
    assert.isTrue(
      Option.isNone(tailnetLogin({ address: '127.0.0.1', headers: { ...headers, 'cf-connecting-ip': '203.0.113.9' } })),
      'cloudflared dials loopback too',
    )
    assert.isTrue(Option.isNone(tailnetLogin({ address: '127.0.0.1', headers: { ...headers, 'cf-ray': '8a1b' } })))
    assert.isTrue(Option.isNone(tailnetLogin({ address: '127.0.0.1', headers: { ...headers, host: '127.0.0.1:7340' } })), 'serve names the tailnet host')
    assert.isTrue(Option.isNone(tailnetLogin({ address: '127.0.0.1', headers: { ...headers, host: 'evil.example' } })))
    assert.isTrue(Option.isNone(tailnetLogin({ address: '127.0.0.1', headers: { ...headers, 'tailscale-user-login': '' } })))
  })

  scenario('a listed tailnet login opening the page through tailscale serve is signed in as the owner', { tailnetLogins: [ownerLogin] }, ({ send }) =>
    Effect.gen(function* () {
      const answered = yield* send(servedHeaders)
      assert.strictEqual(answered.status, 200, answered.body)
      const session = yield* decodeRedeemed(answered.body)
      assert.strictEqual(session.participant.id, 'owner')
      assert.match(answered.setCookie, /^__Host-notrecode-session=mws_/, 'and keeps it like any sign-in')
    }),
  )

  scenario('a header any other client sends signs nobody in', { tailnetLogins: [ownerLogin] }, ({ send }) =>
    Effect.gen(function* () {
      const refusals = [
        { 'tailscale-funnel-request': '?1' },
        { 'cf-connecting-ip': '203.0.113.9' },
        { host: 'evil.example', origin: 'https://evil.example' },
        { 'tailscale-user-login': 'stranger@example.com' },
      ]
      for (const extra of refusals) {
        const answered = yield* send({ ...servedHeaders, ...extra })
        assert.strictEqual(answered.status, 403, `${JSON.stringify(extra)} signs nobody in`)
        assert.strictEqual(answered.setCookie, '', 'and no session cookie')
      }
      const crossSite = yield* send({ ...servedHeaders, origin: 'https://evil.example' })
      assert.strictEqual(crossSite.status, 403, 'a cross-site page cannot sign itself in')
    }),
  )

  scenario('with no tailnet login configured (the default) the headers sign nobody in', { tailnetLogins: [] }, ({ send }) =>
    Effect.gen(function* () {
      const answered = yield* send(servedHeaders)
      assert.strictEqual(answered.status, 403, 'no tailnet login is listed')
    }),
  )
})
