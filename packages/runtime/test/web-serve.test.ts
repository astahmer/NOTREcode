import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { activityList } from '@notrecode/activity/contracts'
import { human } from '@notrecode/kernel-test/invocation'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { webLogin, webRedeem, webRevoke, webSessions } from '@notrecode/web-auth/contracts'
import { Clock, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, Stream } from 'effect'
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

const postInvokeBody = (url: string, operation: string, bearer: string, body: Schema.Json) =>
  post({ url: `${url}/invoke/${operation}`, body: JSON.stringify(body), headers: { authorization: `Bearer ${bearer}` } })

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
      .invoke(webLogin, options.origin === undefined ? {} : { origin: options.origin })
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
 * Each test boots a real loopback server in a fresh home and drives it over HTTP and WebSocket: 0.2–0.9 s measured once
 * the shared boot is warm (server.system.test.ts pays that once), 1.2–2.5 s under load. 10 s is that budget with room.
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
      'a @default + @ui token is refused web.login, so a paired device cannot mint itself a browser session',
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
            assert.strictEqual(yield* postInvoke(running.url, 'web.login', token), 403, 'minting a login link is @admin')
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

/** An installation whose owner (the configured participant) and alice both hold server tokens. */
const accessConfig = (webApp: { readonly requestTtlSeconds?: number; readonly requestLimit?: number; readonly requestLimitPerAddress?: number } = {}) => ({
  participant: { id: 'owner', kind: 'human' },
  server: {
    host: '127.0.0.1',
    port: 0,
    expose: ['@default', '@ui', '@admin'],
    tokens: [
      { token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } },
      { token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } },
    ],
  },
  plugins: { builtin: { 'web-auth': { config: { ...webApp } } } },
})

const requestAccess = (url: string, body: Schema.Json = {}) =>
  post({ url: `${url}/web/request`, body: JSON.stringify(body), headers: { origin: url, 'content-type': 'application/json' } })

const requestStatus = (url: string, requestId: string) =>
  post({ url: `${url}/web/request/status`, body: JSON.stringify({ requestId }), headers: { origin: url, 'content-type': 'application/json' } })

const CreatedRequest = Schema.Struct({
  requestId: Schema.String,
  matchCode: Schema.String,
  host: Schema.String,
  expiresAt: Schema.Int,
  approveCommand: Schema.String,
  otherHome: Schema.Boolean,
})
const PendingStatus = Schema.Struct({ _tag: Schema.Literal('Pending'), matchCode: Schema.String, approveCommand: Schema.String, otherHome: Schema.Boolean })
const ApprovedStatus = Schema.Struct({
  _tag: Schema.Literal('Approved'),
  token: Schema.String,
  participant: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  expiresAt: Schema.Int,
})
const TagOnlyStatus = Schema.Struct({ _tag: Schema.Union([Schema.Literal('Expired'), Schema.Literal('Denied'), Schema.Literal('Used')]) })
const RequestList = Schema.Struct({
  requests: Schema.Array(Schema.Struct({ id: Schema.String, matchCode: Schema.String, name: Schema.NullOr(Schema.String) })),
})
const RefusalBody = Schema.Struct({ error: Schema.String, hint: Schema.String })

const created = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(CreatedRequest))(body)
const refusal = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(RefusalBody))(body)
const approved = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(ApprovedStatus))(body)
const tagOnly = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(TagOnlyStatus))(body)._tag
const StatusTag = Schema.Struct({ _tag: Schema.Literals(['Pending', 'Approved', 'Expired', 'Denied', 'Used']) })
const statusTag = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(StatusTag))(body)._tag
const pendingList = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(RequestList))(body)
const ExpiredList = Schema.Struct({
  requests: Schema.Array(Schema.Struct({ id: Schema.String })),
  lastExpired: Schema.NullOr(Schema.Struct({ matchCode: Schema.String })),
})
const expiredList = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(ExpiredList))(body)

const accessLayer = (home: string, variables: Readonly<Record<string, string>>) =>
  server({ project: null, pluginLoad: 'off' }).pipe(
    Layer.provide(environment({ NOTRECODE_HOME: home, NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_SECRET_ALICE: token, ...variables })),
  )

describe('sign-in requests approved by the owner', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform), { excludeTestServices: true })(it => {
    it.effect(
      'a browser asks, the owner approves, and its status call returns a session that calls threads.list',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, accessConfig())
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const running = Option.getOrThrow((yield* Runtime).server)
            const thread = yield* kernel.invoke(threadsCreate, { title: 'through an approved request' }).pipe(withInvocation(ownerInvocation))

            const asked = yield* requestAccess(running.url, { name: 'Visitor' })
            assert.strictEqual(asked.status, 200, asked.body)
            const request = created(asked.body)
            assert.match(request.matchCode, /^[a-z]+-[a-z]+$/u, 'the owner compares two words')
            assert.isAbove(request.expiresAt, yield* Clock.currentTimeMillis)
            // The page is unauthenticated: it gets the bare command and a flag for the non-default home, never the path.
            assert.strictEqual(request.approveCommand, `notre approve ${request.matchCode}`)
            assert.isTrue(request.otherHome)
            assert.notInclude(asked.body, dirs.home, 'the unauthenticated answer never carries the home path')
            assert.notInclude(request.approveCommand, request.requestId, 'the page never shows its own secret request id')
            const polled = yield* requestStatus(running.url, request.requestId)
            assert.strictEqual(
              Schema.decodeUnknownSync(Schema.fromJsonString(PendingStatus))(polled.body).approveCommand,
              request.approveCommand,
              'a reloaded page gets the command back from its poll',
            )
            assert.notInclude(polled.body, dirs.home, 'nor does the poll')

            const listed = yield* postInvokeBody(running.url, 'web.accessRequests', ownerToken, {})
            assert.strictEqual(listed.status, 200, listed.body)
            const pending = pendingList(listed.body)
            assert.strictEqual(pending.requests.length, 1)
            assert.strictEqual(pending.requests[0]?.name, 'Visitor')
            assert.strictEqual(pending.requests[0]?.matchCode, request.matchCode)
            assert.notInclude(listed.body, request.requestId, 'the browser’s request id never reaches the owner list')

            const inbox = yield* postInvokeBody(running.url, 'inbox.list', ownerToken, { status: 'all' })
            assert.strictEqual(inbox.status, 200, inbox.body)
            assert.include(inbox.body, 'asks to sign in', 'the owner is notified in their inbox')
            assert.include(inbox.body, request.matchCode, 'the notification carries the code to compare')
            assert.include(inbox.body, `NOTRECODE_HOME=${dirs.home} notre approve ${request.matchCode}`, 'the owner’s notification names the home')
            assert.include(inbox.body, '"kind":"web.access-request"', 'the center accepted the kind from its registered producer')
            assert.include(inbox.body, '"operation":"web.approveAccess"', 'the row offers Approve as a typed operation call')

            const approvedAnswer = yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id: pending.requests[0]?.id ?? '', as: 'owner' })
            assert.strictEqual(approvedAnswer.status, 200, approvedAnswer.body)
            const needsYou = yield* postInvokeBody(running.url, 'inbox.list', ownerToken, { view: 'needs-you' })
            assert.strictEqual(needsYou.status, 200, needsYou.body)
            assert.notInclude(needsYou.body, request.matchCode, 'approving closes the notification')

            const status = yield* requestStatus(running.url, request.requestId)
            assert.strictEqual(status.status, 200, status.body)
            const session = approved(status.body)
            assert.match(session.token, /^mws_[A-Za-z0-9_-]{43}$/u)
            assert.deepStrictEqual(session.participant, { id: 'owner', kind: 'human' }, 'the browser acts as the owner who approved')
            assert.strictEqual(yield* postInvoke(running.url, 'threads.list', session.token), 200, 'the token is a live server credential')

            const page = yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(running.wsUrl, { token: session.token })
                return yield* client.invoke(threadsList, {})
              }),
            )
            assert.include(
              page.threads.map(each => each.id),
              thread.id,
            )
            assert.deepStrictEqual(tagOnly((yield* requestStatus(running.url, request.requestId)).body), 'Used', 'one request yields one session')
          }).pipe(Effect.provide(accessLayer(dirs.home, {})))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'a denied request can never be approved, and the browser is told',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, accessConfig())
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const request = created((yield* requestAccess(running.url, { name: 'Refused' })).body)
            const pending = pendingList((yield* postInvokeBody(running.url, 'web.accessRequests', ownerToken, {})).body)
            const denied = yield* postInvokeBody(running.url, 'web.denyAccess', ownerToken, { id: pending.requests[0]?.id ?? '' })
            assert.strictEqual(denied.status, 200, denied.body)
            assert.deepStrictEqual(tagOnly((yield* requestStatus(running.url, request.requestId)).body), 'Denied')
            const late = yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id: pending.requests[0]?.id ?? '' })
            assert.strictEqual(late.status, 422, 'a denied request is never approved')
            assert.deepStrictEqual(pendingList((yield* postInvokeBody(running.url, 'web.accessRequests', ownerToken, {})).body).requests, [])
          }).pipe(Effect.provide(accessLayer(dirs.home, {})))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'a request expires after its configured TTL, and an expired request cannot be approved',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, accessConfig({ requestTtlSeconds: 1 }))
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const request = created((yield* requestAccess(running.url)).body)
            const pending = pendingList((yield* postInvokeBody(running.url, 'web.accessRequests', ownerToken, {})).body)
            const status = yield* requestStatus(running.url, request.requestId).pipe(
              Effect.map(answer => statusTag(answer.body)),
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: tag => tag === 'Expired', times: 30 }),
            )
            assert.deepStrictEqual(status, 'Expired')
            const late = yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id: pending.requests[0]?.id ?? '' })
            assert.strictEqual(late.status, 422, 'an expired request is never approved')
            const byCode = yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id: request.matchCode })
            assert.strictEqual(byCode.status, 422, byCode.body)
            assert.include(byCode.body, 'expired', 'the match code of an expired request says it expired, not that it is unknown')
            const after = expiredList((yield* postInvokeBody(running.url, 'web.accessRequests', ownerToken, {})).body)
            assert.deepStrictEqual(after.requests, [])
            assert.strictEqual(after.lastExpired?.matchCode, request.matchCode, 'an empty list names the request that just expired')
          }).pipe(Effect.provide(accessLayer(dirs.home, {})))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'a sixth pending request from one address is refused with HTTP 429 and a hint',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, accessConfig())
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            for (let index = 0; index < 5; index += 1) assert.strictEqual((yield* requestAccess(running.url, { name: `Visitor ${String(index)}` })).status, 200)
            const refused = yield* requestAccess(running.url, { name: 'One too many' })
            assert.strictEqual(refused.status, 429, refused.body)
            const body = refusal(refused.body)
            assert.include(body.error, 'pending')
            assert.isNotEmpty(body.hint, 'a refusal always names the recovery path')
          }).pipe(Effect.provide(accessLayer(dirs.home, {})))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'one request is approved once: a second approval is refused',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, accessConfig())
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            yield* requestAccess(running.url)
            const pending = pendingList((yield* postInvokeBody(running.url, 'web.accessRequests', ownerToken, {})).body)
            const id = pending.requests[0]?.id ?? ''
            assert.strictEqual((yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id })).status, 200)
            const again = yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id })
            assert.strictEqual(again.status, 422, again.body)
            assert.include(again.body, 'already approved')
          }).pipe(Effect.provide(accessLayer(dirs.home, {})))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'the owner approves or denies with the match code the waiting page shows',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, accessConfig())
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const request = created((yield* requestAccess(running.url, { name: 'By code' })).body)
            const refused = created((yield* requestAccess(running.url, { name: 'Refused by code' })).body)
            const approvedAnswer = yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id: request.matchCode.toUpperCase() })
            assert.strictEqual(approvedAnswer.status, 200, approvedAnswer.body)
            assert.deepStrictEqual(approved((yield* requestStatus(running.url, request.requestId)).body).participant, { id: 'owner', kind: 'human' })
            const again = yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id: request.matchCode })
            assert.strictEqual(again.status, 422, again.body)
            assert.include(again.body, 'already signed a browser in', 'a match code approves one request once')
            assert.strictEqual((yield* postInvokeBody(running.url, 'web.denyAccess', ownerToken, { id: refused.matchCode })).status, 200)
            assert.deepStrictEqual(tagOnly((yield* requestStatus(running.url, refused.requestId)).body), 'Denied')
            const unknown = yield* postInvokeBody(running.url, 'web.approveAccess', ownerToken, { id: 'abandon-abandon' })
            assert.strictEqual(unknown.status, 422, unknown.body)
            assert.include(unknown.body, 'no pending sign-in request')
          }).pipe(Effect.provide(accessLayer(dirs.home, {})))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'the pending list never carries the browser’s request id',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, accessConfig())
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const request = created((yield* requestAccess(running.url, { name: 'Private id' })).body)
            const listed = yield* postInvokeBody(running.url, 'web.accessRequests', ownerToken, {})
            assert.strictEqual(listed.status, 200)
            assert.notInclude(listed.body, request.requestId)
            assert.notInclude(listed.body, 'requestId')
          }).pipe(Effect.provide(accessLayer(dirs.home, {})))
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'a non-admin token can neither list nor approve sign-in requests',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // The owner credential `notre serve` mints carries @admin on a loopback bind; alice’s token keeps @default.
          yield* dirs.writeJson(dirs.installationFile, {
            participant: { id: 'owner', kind: 'human' },
            server: {
              host: '127.0.0.1',
              port: 0,
              tokens: [
                { token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } },
                { token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } },
              ],
            },
          })
          yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true })
          yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'), `${ownerToken}\n`)
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const request = created((yield* requestAccess(running.url)).body)
            const pending = pendingList((yield* postInvokeBody(running.url, 'web.accessRequests', ownerToken, {})).body)
            assert.strictEqual((yield* postInvokeBody(running.url, 'web.accessRequests', token, {})).status, 403, 'the list is @admin')
            const refused = yield* postInvokeBody(running.url, 'web.approveAccess', token, { id: pending.requests[0]?.id ?? '' })
            assert.strictEqual(refused.status, 403, 'approving is @admin')
            const status = yield* requestStatus(running.url, request.requestId)
            assert.include(status.body, '"Pending"', 'nothing was approved')
          }).pipe(Effect.provide(accessLayer(dirs.home, {})))
        }).pipe(Effect.scoped),
      timeout,
    )
  })
})
