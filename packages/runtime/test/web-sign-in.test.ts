import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { connect } from '@notrecode/transport/client'
import { Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpServerRequest } from 'effect/http'
import { Runtime, server } from '../src/index.ts'
import { LocalSignIn } from '../src/local-sign-in.ts'
import { environment, platform, scratch } from './harness.ts'

const ownerToken = 'owner-token-5e09'

const LocalSession = Schema.Struct({ token: Schema.String, participant: Schema.Struct({ id: Schema.String, kind: Schema.String }) })

/** What `notre serve` leaves a fresh home on loopback: the minted owner credential and nothing else. */
const ownerConfig = (extra: Readonly<Record<string, Schema.Json>> = {}): Schema.Json => ({
  participant: { id: 'owner', kind: 'human' },
  server: { host: '127.0.0.1', port: 0, tokens: [{ token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } }] },
  ...extra,
})

const serverLayer = (home: string) => server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: home })))

const request = (options: { readonly method: 'GET' | 'POST'; readonly url: string; readonly headers?: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const base =
      options.method === 'GET'
        ? HttpClientRequest.get(options.url)
        : HttpClientRequest.post(options.url).pipe(HttpClientRequest.bodyText('{}', 'application/json'))
    const sent = Object.entries(options.headers ?? {}).reduce((each, [name, value]) => HttpClientRequest.setHeader(each, name, value), base)
    const response = yield* client.execute(sent)

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.orDie)

const withOwnerHome = <A, E, R>(config: Schema.Json, body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* dirs.writeJson(dirs.installationFile, config)
    yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true })
    yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'), `${ownerToken}\n`)
    return yield* body.pipe(Effect.provide(serverLayer(dirs.home)))
  }).pipe(Effect.scoped)

/** A loopback server boots per test, 0.2–0.9 s warm and 1.2–2.5 s under load (web-serve.test.ts measured the same boot). */
const timeout = 10_000

describe('browser sign-in on a loopback server', () => {
  // Node's own HTTP client, not fetch: fetch drops a Host header, and the Host is what a rebinding attack changes.
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, NodeHttpClient.layerNodeHttp, platform), { excludeTestServices: true })(it => {
    it.effect(
      'with web-auth on (the default) the loopback page is the owner without signing in, and any other name still signs in',
      () =>
        withOwnerHome(
          ownerConfig(),
          Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const port = new URL(running.url).port
            const local = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { origin: running.url } })
            assert.strictEqual(local.status, 200, local.body)
            const session = Schema.decodeUnknownSync(Schema.fromJsonString(LocalSession))(local.body)
            assert.deepStrictEqual(session.participant, { id: 'owner', kind: 'human' }, 'the page at this machine is the owner')
            const reached = yield* request({
              method: 'POST',
              url: `${running.url}/invoke/ui.contributions`,
              headers: { authorization: `Bearer ${session.token}` },
            })
            assert.strictEqual(reached.status, 200, 'the owner’s page reaches @ui')
            const tailnet = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { host: `studio.tailnet.ts.net:${port}` } })
            assert.strictEqual(tailnet.status, 204, 'a page reached through another name (a tailnet proxy, a rebinding page) signs in')
            assert.notInclude(tailnet.body, '"token"')
            const proxied = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { 'x-forwarded-for': '100.101.102.103' } })
            assert.strictEqual(proxied.status, 204, 'a request a proxy forwarded came from another machine')
            assert.strictEqual((yield* request({ method: 'POST', url: `${running.url}/invoke/threads.list` })).status, 401, 'a call without a token is refused')
            const refused = yield* Effect.flip(Effect.scoped(connect(running.wsUrl, { token: 'not-a-session' })))
            assert.strictEqual(refused._tag, 'Unauthenticated', 'a WebSocket with an unknown token is refused')
            const remotePage = yield* request({ method: 'GET', url: `${running.url}/`, headers: { host: `studio.tailnet.ts.net:${port}` } })
            assert.notStrictEqual(remotePage.status, 403, 'sign-in is the guard for other names, so they still reach the sign-in page')
            const signIn = yield* request({ method: 'POST', url: `${running.url}/web/login`, headers: { origin: running.url } })
            assert.notStrictEqual(signIn.status, 404, 'the sign-in endpoints still answer for invites and links')
            const resumed = yield* request({ method: 'POST', url: `${running.url}/web/resume`, headers: { origin: running.url } })
            assert.strictEqual(resumed.status, 401, 'a page with no session cookie reaches the resume endpoint and is told so')
          }),
        ),
      timeout,
    )

    it.effect(
      'the loopback page speaks for the owner credential’s participant, also when the installation names another',
      () =>
        withOwnerHome(
          { server: { host: '127.0.0.1', port: 0, tokens: [{ token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } }] } },
          Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const local = yield* request({ method: 'GET', url: `${running.url}/web/local` })
            const session = Schema.decodeUnknownSync(Schema.fromJsonString(LocalSession))(local.body)
            assert.strictEqual(session.participant.id, 'owner', 'the owner credential’s participant')
            const admin = yield* request({
              method: 'POST',
              url: `${running.url}/invoke/ui.contributions`,
              headers: { authorization: `Bearer ${session.token}` },
            })
            assert.strictEqual(admin.status, 200, admin.body)
          }),
        ),
      timeout,
    )

    it.effect(
      'with web-auth on another site’s script asking the loopback server for its credential is refused',
      () =>
        withOwnerHome(
          ownerConfig(),
          Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const crossSite = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { origin: 'https://evil.example' } })
            assert.strictEqual(crossSite.status, 403, crossSite.body)
            assert.notInclude(crossSite.body, '"token"')
          }),
        ),
      timeout,
    )

    // A tunnel (Tailscale Funnel, cloudflared) dials 127.0.0.1 from this machine, so the socket looks local and a tunnel
    // that rewrites Host (`cloudflared --http-host-header`) even names a loopback host: only its headers say "internet".
    const tunnelled = {
      'Tailscale Funnel': { 'tailscale-funnel-request': '?1' },
      cloudflared: { 'cf-connecting-ip': '203.0.113.9', 'cf-ray': '8f2c1d-CDG' },
    } as const
    for (const [tunnel, headers] of Object.entries(tunnelled))
      it.effect(
        `a request that came through ${tunnel} is remote: no page credential, the owner’s calls refused, sign-in still offered`,
        () =>
          withOwnerHome(
            ownerConfig(),
            Effect.gen(function* () {
              const running = Option.getOrThrow((yield* Runtime).server)
              const local = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { ...headers, origin: running.url } })
              assert.strictEqual(local.status, 204, `a ${tunnel} request is never handed the owner’s page credential`)
              assert.notInclude(local.body, '"token"')
              const call = yield* request({ method: 'POST', url: `${running.url}/invoke/threads.list`, headers })
              assert.strictEqual(call.status, 401, 'with no invitation it reaches nothing')
              const signIn = yield* request({ method: 'POST', url: `${running.url}/web/login`, headers: { ...headers, origin: running.url } })
              assert.notStrictEqual(signIn.status, 404, 'an invitation link still signs the guest in')
            }),
          ),
        timeout,
      )

    for (const [tunnel, headers] of Object.entries(tunnelled))
      it.effect(
        `with web-auth off a request that came through ${tunnel} is refused outright, page and credential alike`,
        () =>
          withOwnerHome(
            ownerConfig({ plugins: { builtin: { 'web-auth': { enabled: false } } } }),
            Effect.gen(function* () {
              const running = Option.getOrThrow((yield* Runtime).server)
              const local = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { ...headers, origin: running.url } })
              assert.strictEqual(local.status, 403, local.body)
              assert.notInclude(local.body, '"token"')
              const page = yield* request({ method: 'GET', url: `${running.url}/`, headers })
              assert.strictEqual(page.status, 403, 'nobody signs in here, so the internet gets nothing')
            }),
          ),
        timeout,
      )

    for (const [label, plugins] of [
      ['on', {}],
      ['off', { plugins: { builtin: { 'web-auth': { enabled: false } } } }],
    ] as const)
      it.effect(
        `with web-auth ${label} a page served at another loopback port is refused the credential`,
        () =>
          withOwnerHome(
            ownerConfig(plugins),
            Effect.gen(function* () {
              const running = Option.getOrThrow((yield* Runtime).server)
              const url = new URL(running.url)
              const otherPort = String(Number(url.port) === 65_535 ? 1024 : Number(url.port) + 1)
              const neighbour = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { origin: `http://127.0.0.1:${otherPort}` } })
              assert.strictEqual(neighbour.status, 403, 'a dev server on another port is another origin')
              assert.notInclude(neighbour.body, '"token"')
              const otherName = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { origin: `http://localhost:${url.port}` } })
              assert.strictEqual(otherName.status, 403, 'the Origin must name the host the request reached')
              const own = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { origin: running.url } })
              assert.strictEqual(own.status, 200, own.body)
            }),
          ),
        timeout,
      )

    for (const [setting, webAuth] of [
      ['web-auth.localSignIn', { localSignIn: true }],
      ['web-auth.publicUrl', { publicUrl: 'https://studio.example.com' }],
    ] as const)
      it.effect(
        `${setting} keeps sign-in on this machine too: the loopback page holds no credential until it signs in`,
        () =>
          withOwnerHome(
            ownerConfig({ plugins: { builtin: { 'web-auth': { config: webAuth } } } }),
            Effect.gen(function* () {
              const running = Option.getOrThrow((yield* Runtime).server)
              const local = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { origin: running.url } })
              assert.strictEqual(local.status, 204, 'the page’s probe gets “nothing here”, not a failed request in its console')
              assert.notInclude(local.body, '"token"')
            }),
          ),
        timeout,
      )

    it.effect(
      'with web-auth off the loopback page needs no sign-in: /web/local hands it a credential that acts as the owner',
      () =>
        withOwnerHome(
          ownerConfig({ plugins: { builtin: { 'web-auth': { enabled: false } } } }),
          Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const origin = { origin: running.url }
            const local = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: origin })
            assert.strictEqual(local.status, 200, local.body)
            const session = Schema.decodeUnknownSync(Schema.fromJsonString(LocalSession))(local.body)
            assert.deepStrictEqual(session.participant, { id: 'owner', kind: 'human' }, 'the page is the owner at their own machine')
            const reached = yield* request({
              method: 'POST',
              url: `${running.url}/invoke/ui.contributions`,
              headers: { authorization: `Bearer ${session.token}` },
            })
            assert.strictEqual(reached.status, 200, 'the owner’s page reaches @ui without server.expose naming it')
            const client = yield* Effect.scoped(Effect.map(connect(running.wsUrl, { token: session.token }), connected => connected.participant))
            assert.strictEqual(client.id, 'owner')
            const again = Schema.decodeUnknownSync(Schema.fromJsonString(LocalSession))(
              (yield* request({ method: 'GET', url: `${running.url}/web/local` })).body,
            )
            assert.strictEqual(again.token, session.token, 'one credential per server process, so two tabs share it')
            const signIn = yield* request({ method: 'POST', url: `${running.url}/web/login`, headers: origin })
            assert.strictEqual(signIn.status, 404, 'no sign-in endpoint answers while web-auth is off')
          }),
        ),
      timeout,
    )

    it.effect(
      'with web-auth off a foreign Host or Origin is refused, so a rebinding page never reaches the owner’s credential',
      () =>
        withOwnerHome(
          ownerConfig({ plugins: { builtin: { 'web-auth': { enabled: false } } } }),
          Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const port = new URL(running.url).port
            const rebound = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { host: `rebound.example:${port}` } })
            assert.strictEqual(rebound.status, 403, 'a page reached through another name is refused')
            assert.include(rebound.body, '127.0.0.1', 'the refusal names the address that works')
            assert.notInclude(rebound.body, '"token"')
            const page = yield* request({ method: 'GET', url: `${running.url}/`, headers: { host: `rebound.example:${port}` } })
            assert.strictEqual(page.status, 403, 'the page itself is refused too')
            const crossSite = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { origin: 'https://evil.example' } })
            assert.strictEqual(crossSite.status, 403, 'another site’s script is refused')
            const invoked = yield* request({
              method: 'POST',
              url: `${running.url}/invoke/threads.list`,
              headers: { host: `rebound.example:${port}`, authorization: `Bearer ${ownerToken}` },
            })
            assert.strictEqual(invoked.status, 403, 'every route checks the Host, the transport included')
            const named = yield* request({ method: 'GET', url: `${running.url}/web/local`, headers: { host: `localhost:${port}` } })
            assert.strictEqual(named.status, 200, 'localhost is this machine too')
          }),
        ),
      timeout,
    )

    it.effect(
      'with web-auth off a bind other machines can reach refuses to start, naming both ways out',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, {
            participant: { id: 'owner', kind: 'human' },
            server: { host: '0.0.0.0', port: 0, tokens: [{ token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } }] },
            plugins: { builtin: { 'web-auth': { enabled: false } } },
          })
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true })
          yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'), `${ownerToken}\n`)
          const refused = yield* Effect.flip(Effect.scoped(Layer.build(serverLayer(dirs.home))))
          const said = JSON.stringify(refused)
          assert.include(said, 'web-auth', 'the refusal names the plugin that is off')
          assert.include(said, 'notre plugins enable web-auth')
          assert.include(said, '127.0.0.1')
        }).pipe(Effect.scoped),
      timeout,
    )
  })
})

describe('who the page’s own credential is handed to', () => {
  const mode = (host: string, builtin: Parameters<typeof LocalSignIn.mode>[0]['plugins']['builtin'] = {}) =>
    LocalSignIn.mode({ server: { host }, plugins: { builtin } })
  it('a loopback bind hands it to this machine’s page; any other bind signs everyone in', () => {
    assert.strictEqual(mode('127.0.0.1'), 'local-page')
    assert.strictEqual(mode('::1'), 'local-page')
    for (const host of ['0.0.0.0', '192.168.1.44', '100.101.102.103', 'studio.tailnet.ts.net']) assert.strictEqual(mode(host), 'sign-in', host)
    assert.strictEqual(mode('127.0.0.1', { 'web-auth': { config: { localSignIn: true } } }), 'sign-in')
    assert.strictEqual(mode('127.0.0.1', { 'web-app': { enabled: false } }), 'sign-in', 'no page, no page credential')
    assert.strictEqual(mode('127.0.0.1', { 'web-auth': { enabled: false } }), 'no-sign-in')
  })

  it('a LAN bind the owner turned on keeps this machine’s page signed in; a wildcard bind without it does not', () => {
    const lan = (host: string, enabled: boolean) => LocalSignIn.mode({ server: { host, lan: { enabled, host: '0.0.0.0' } }, plugins: { builtin: {} } })
    assert.strictEqual(lan('0.0.0.0', true), 'local-page')
    assert.strictEqual(lan('0.0.0.0', false), 'sign-in')
    assert.strictEqual(lan('192.168.1.44', true), 'sign-in', 'only the LAN host the owner named')
  })

  it('this machine is the connected socket, not the Host header a LAN visitor sends', () => {
    const request = (peer: string, host = '127.0.0.1:7340') =>
      HttpServerRequest.fromWeb(new Request(`http://${host}/`, { headers: { host } })).modify({
        remoteAddress: Option.some(peer),
        peerAddress: Option.some(peer),
      })
    assert.isTrue(LocalSignIn.fromThisMachine(request('127.0.0.1')))
    assert.isTrue(LocalSignIn.fromThisMachine(request('::ffff:127.0.0.1')))
    assert.isFalse(LocalSignIn.fromThisMachine(request('192.168.1.60')), 'a LAN visitor forging Host: 127.0.0.1')
  })
})
