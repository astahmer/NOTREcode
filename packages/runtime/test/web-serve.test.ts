import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { activityList } from '@notrecode/activity/contracts'
import { human } from '@notrecode/kernel-test/invocation'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { webSignIn, webRedeem, webRevoke, webSessions } from '@notrecode/web-auth/contracts'
import { Clock, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Runtime, server } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

const token = 'alice-token-4d2a'
const ownerToken = 'owner-token-8c17'
const alice = human('alice', { correlationId: 'corr-web-serve' })
const aliceConfig = { server: { port: 0, tokens: [{ token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } }] } }

const serverLayer = (home: string) =>
  server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: home, NOTRECODE_SECRET_ALICE: token })))

const get = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.get(url))

    return { status: response.status, headers: response.headers, body: yield* response.text }
  }).pipe(Effect.orDie)

const getAccepting = (options: { readonly url: string; readonly accept: string }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.get(options.url).pipe(HttpClientRequest.setHeader('accept', options.accept)))

    return { status: response.status, headers: response.headers, body: yield* response.text }
  }).pipe(Effect.orDie)

const post = (options: { readonly url: string; readonly body: string; readonly headers?: Readonly<Record<string, string>> | undefined }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(options.url).pipe(HttpClientRequest.bodyText(options.body, 'application/json'))
    const sent = Object.entries(options.headers ?? {}).reduce((each, [name, value]) => HttpClientRequest.setHeader(each, name, value), request)
    const response = yield* client.execute(sent)

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.orDie)

const postInvoke = (url: string, operation: string, bearer: string) =>
  post({ url: `${url}/invoke/${operation}`, body: '{}', headers: { authorization: `Bearer ${bearer}` } }).pipe(Effect.map(answer => answer.status))

const codeOf = (link: string): string => {
  const marker = '#login='
  const at = link.indexOf(marker)
  assert.notStrictEqual(at, -1, 'the login link carries its one-time code in the fragment')
  return link.slice(at + marker.length)
}

const ownerInvocation = human('owner', { correlationId: 'corr-owner-ui' })

/** The one-time code a browser would send back, minted by the served installation itself. */
const mintLogin = (options: { readonly origin?: string | undefined; readonly invocation?: Invocation | undefined } = {}) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const running = Option.getOrThrow((yield* Runtime).server)
    const minted = yield* kernel
      .invoke(webSignIn, options.origin === undefined ? {} : { origin: options.origin })
      .pipe(withInvocation(options.invocation ?? alice))

    return { running, minted, code: codeOf(minted.link) }
  })

/** Redeems one code over the served origin: what the page does with the link the CLI printed. */
const redeem = (options: { readonly url: string; readonly code: string }) =>
  post({
    url: `${options.url}/web/login`,
    body: JSON.stringify({ code: options.code }),
    headers: { origin: options.url, 'content-type': 'application/json' },
  }).pipe(
    Effect.map(answer => {
      assert.strictEqual(answer.status, 200, answer.body)
      return Schema.decodeUnknownSync(Schema.fromJsonString(webRedeem.output))(answer.body)
    }),
  )

/**
 * `GET /` answers the built page, so this file needs the UI's build. `apps/web/dist` is gitignored, so it is built here
 * when it is missing (3–5 s, Vite) instead of depending on a developer's copy; a built binary embeds the same files.
 */
beforeAll(
  () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* path.fromFileUrl(new URL('../../../', import.meta.url))
          const index = path.join(root, 'apps/web/dist/index.html')
          if (yield* fs.exists(index)) return
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const child = yield* spawner.spawn(ChildProcess.make('node', ['apps/web/src/build.ts'], { cwd: root, extendEnv: true }))
          const [stderr, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: 'unbounded' })
          assert.strictEqual(exitCode, 0, `node apps/web/src/build.ts built the served UI: ${stderr}`)
        }).pipe(Effect.provide(Layer.mergeAll(platform, FetchHttpClient.layer))),
      ),
    ),
  180_000,
)

/**
 * The first server a worker starts loads every plugin: on a busy fleet host the first three tests took 9 to 10 s each and
 * the first two ran out of their limit, against 0.3 s for the two after them (2026-12-24). It is paid here once, with the
 * first page and the first WebSocket, under a limit of its own.
 */
beforeAll(
  () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, aliceConfig)
      yield* Effect.gen(function* () {
        const running = Option.getOrThrow((yield* Runtime).server)
        yield* get(`${running.url}/`)
        yield* Effect.scoped(connect(running.wsUrl, { token }))
      }).pipe(Effect.provide(serverLayer(dirs.home)))
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform)), Effect.runPromise),
  60_000,
)

/**
 * Each test boots a real loopback server in a fresh home and drives it over HTTP and WebSocket: 0.2–0.9 s measured once
 * the first boot is paid, 1.2–2.5 s under load. 10 s is that budget with room.
 */
const timeout = 10_000

describe('the served web UI on the server profile', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform), { excludeTestServices: true })(it => {
    it.effect(
      'GET / answers the built page, while /health and /invoke keep their own answers',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, aliceConfig)
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const page = yield* get(`${running.url}/`)
            assert.strictEqual(page.status, 200)
            assert.include(page.body, '<meta name="notrecode-served" content="1">', 'the page carries the served marker')
            assert.strictEqual(page.headers['cache-control'], 'no-store')
            assert.include(page.headers['content-security-policy'] ?? '', "frame-ancestors 'none'")
            assert.strictEqual(page.headers['referrer-policy'], 'no-referrer')

            assert.strictEqual((yield* get(`${running.url}/health`)).body, JSON.stringify({ status: 'ok' }), 'liveness stays unauthenticated')
            assert.strictEqual((yield* get(`${running.url}/invoke/runtime.info`)).status, 404, '/invoke is the transport’s, never the page')
            assert.strictEqual((yield* post({ url: `${running.url}/web/login`, body: '{}' })).status, 403, 'a cross-site login is refused')
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'a login link redeems once into a session token that calls threads.list as the participant who minted it',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, aliceConfig)
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const { running, minted, code } = yield* mintLogin({})
            assert.isTrue(minted.link.startsWith(`${running.url}/#login=`), 'the link names the address the server bound')
            assert.isAbove(minted.expiresAt, yield* Clock.currentTimeMillis)

            const exchanged = yield* post({
              url: `${running.url}/web/login`,
              body: JSON.stringify({ code }),
              headers: { origin: running.url, 'content-type': 'application/json' },
            })
            assert.strictEqual(exchanged.status, 200)
            const redeemed = Schema.decodeUnknownSync(Schema.fromJsonString(webRedeem.output))(exchanged.body)
            assert.deepStrictEqual(redeemed.participant, { id: 'alice', kind: 'human' }, 'the session speaks for the link’s minter')

            const replay = yield* post({
              url: `${running.url}/web/login`,
              body: JSON.stringify({ code }),
              headers: { origin: running.url, 'content-type': 'application/json' },
            })
            assert.strictEqual(replay.status, 401, 'the code is single use')

            const thread = yield* kernel.invoke(threadsCreate, { title: 'served mode' }).pipe(withInvocation(alice))
            assert.strictEqual(yield* postInvoke(running.url, 'threads.list', redeemed.token), 200, 'the session is a server credential on every transport')

            const list = yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(running.wsUrl, { token: redeemed.token })
                assert.deepStrictEqual(client.participant, { id: 'alice', kind: 'human' })
                const page = yield* client.invoke(threadsList, {})
                const sessions = yield* kernel.invoke(webSessions, {}).pipe(withInvocation(alice))
                const session = sessions.sessions[0]
                assert.isDefined(session)
                assert.strictEqual(session.participant.id, 'alice')
                assert.strictEqual(session.revokedAt, null)
                yield* kernel.invoke(webRevoke, { id: session.id, confirm: true }).pipe(withInvocation(alice))
                const refused = yield* Effect.flip(client.invoke(threadsList, {}))

                // The revoke closes the login's sockets (b7ece6ea), so the next call's reconnect is refused at Hello.
                assert.strictEqual(refused._tag, 'Unauthenticated', 'a revoked session is refused on its next call')
                return page
              }),
            )
            assert.include(
              list.threads.map(each => each.id),
              thread.id,
            )
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'with the built-in off, / is a 404 naming the plugin to enable (the transport JSON for a script) and a session token is unknown',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, aliceConfig)
          const minted = yield* Effect.scoped(
            Effect.gen(function* () {
              const { running, code } = yield* mintLogin({})
              const exchanged = yield* post({
                url: `${running.url}/web/login`,
                body: JSON.stringify({ code }),
                headers: { origin: running.url, 'content-type': 'application/json' },
              })

              assert.strictEqual(exchanged.status, 200)
              return { url: running.url, session: Schema.decodeUnknownSync(Schema.fromJsonString(webRedeem.output))(exchanged.body).token }
            }).pipe(Effect.provide(serverLayer(dirs.home))),
          )
          yield* dirs.writeJson(dirs.installationFile, {
            ...aliceConfig,
            plugins: { builtin: { 'web-app': { enabled: false }, 'web-auth': { enabled: false } } },
          })
          yield* Effect.scoped(
            Effect.gen(function* () {
              const running = Option.getOrThrow((yield* Runtime).server)
              assert.strictEqual((yield* get(`${running.url}/`)).status, 404, 'no route is mounted when the built-in is off')
              // A browser is told which plugin serves the page and the command that turns it on, not the transport's JSON.
              const page = yield* getAccepting({ url: `${running.url}/`, accept: 'text/html,application/xhtml+xml' })
              assert.strictEqual(page.status, 404)
              assert.include(page.headers['content-type'] ?? '', 'text/html')
              assert.include(page.body, 'notre plugins enable web-app')
              assert.include((yield* get(`${running.url}/`)).body, 'NotFound', 'a script still gets the transport answer')
              assert.strictEqual(yield* postInvoke(running.url, 'threads.list', minted.session), 401, 'no resolver is wired either')
              assert.strictEqual(yield* postInvoke(running.url, 'threads.list', token), 200, 'the configured tokens still work')
            }).pipe(Effect.provide(serverLayer(dirs.home))),
          )
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'a @default + @ui token is refused web.signIn, so a paired device cannot mint itself a browser session',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, {
            server: {
              port: 0,
              expose: ['@default', '@ui'],
              tokens: [{ token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } }],
            },
          })
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            assert.strictEqual(yield* postInvoke(running.url, 'threads.list', token), 200, 'the ui exposure serves the page’s reads')
            assert.strictEqual(yield* postInvoke(running.url, 'web.signIn', token), 403, 'minting a login link is @admin')
            assert.strictEqual(yield* postInvoke(running.url, 'web.redeem', token), 403, 'web.redeem is exposed to nobody')
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'the owner credential and its browser session reach @ui while another token and its session stay on server.expose',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* dirs.writeJson(dirs.installationFile, {
            participant: { id: 'owner', kind: 'human' },
            server: {
              host: '127.0.0.1',
              port: 0,
              // No `expose`: the built-in `@default`, as `notre serve` leaves a fresh home.
              tokens: [
                { token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } },
                { token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } },
              ],
            },
          })
          yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true })
          yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'), `${ownerToken}\n`)
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const running = Option.getOrThrow((yield* Runtime).server)
            const ownerThread = yield* kernel.invoke(threadsCreate, { title: 'the owner’s page' }).pipe(withInvocation(ownerInvocation))
            assert.strictEqual(yield* postInvoke(running.url, 'ui.contributions', ownerToken), 200, 'the owner credential carries @ui')
            assert.strictEqual(yield* postInvoke(running.url, 'threads.list', ownerToken), 200)
            assert.strictEqual(yield* postInvoke(running.url, 'ui.contributions', token), 403, 'another token stays on server.expose')
            assert.strictEqual(yield* postInvoke(running.url, 'threads.list', token), 200, 'it keeps the @default reads')

            const ownerSession = yield* redeem({ url: running.url, code: (yield* mintLogin({ invocation: ownerInvocation })).code })
            assert.deepStrictEqual(ownerSession.participant, { id: 'owner', kind: 'human' })
            assert.strictEqual(yield* postInvoke(running.url, 'ui.contributions', ownerSession.token), 200, 'the owner’s session inherits the groups')
            const aliceSession = yield* redeem({ url: running.url, code: (yield* mintLogin()).code })
            assert.strictEqual(
              yield* postInvoke(running.url, 'ui.contributions', aliceSession.token),
              403,
              'another participant’s session stays on server.expose',
            )

            const reached = yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(running.wsUrl, { token: ownerSession.token })
                return yield* client.invoke(threadsList, {})
              }),
            )
            assert.include(
              reached.threads.map(each => each.id),
              ownerThread.id,
            )

            // Activity's host-only kinds: the owner's own session is the person at this machine over a transport, so it
            // reads its decisions and traces; another participant's session holds the reads (@default grants them) and
            // still gets them withheld, because it cannot prove a row is its own.
            const activityOf = (sessionToken: string) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const client = yield* connect(running.wsUrl, { token: sessionToken })
                  return yield* client.invoke(activityList, { kinds: ['decision', 'trace'] })
                }),
              )
            const ownerActivity = yield* activityOf(ownerSession.token)
            assert.deepInclude(
              ownerActivity.kinds.map(kind => [kind.kind, kind.state]),
              ['decision', 'ok'],
            )
            assert.deepStrictEqual(
              ownerActivity.kinds.filter(kind => kind.state === 'withheld').map(kind => kind.kind),
              [],
              'no kind is withheld from the owner’s own session; an unavailable kind has no loaded owner, not a refusal',
            )
            const aliceActivity = yield* activityOf(aliceSession.token)
            assert.deepStrictEqual(
              aliceActivity.kinds.map(kind => [kind.kind, kind.state]),
              [
                ['decision', 'withheld'],
                ['trace', 'withheld'],
              ],
            )
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      timeout,
    )
  })
})
