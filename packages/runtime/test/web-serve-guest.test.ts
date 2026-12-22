import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { threadsShare } from '@notrecode/members/contracts'
import { messagesList, messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { webGuestLogin, webLogin, webRedeem } from '@notrecode/web-auth/contracts'
import { Effect, FileSystem, Layer, Option, Path, Result, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Runtime, server } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * The `@guest` ceiling the runtime wires for an invitation's browser sessions, over a real `notre serve` server profile in a
 * temp home: `plugins/web-auth/src/builtin.ts` hands the resolver its ceiling names, and `server.ts` keeps the ceiling a browser
 * session brought instead of replacing it with `server.expose`. Neither half alone is safe: without the first a guest
 * cannot sign in at all, and without the second the guest is widened to everything the installation serves.
 */

const aliceToken = 'alice-token-h4'
const ownerToken = 'owner-token-h4'
const alice = human('alice', { correlationId: 'corr-h4-alice' })
const owner = human('owner', { correlationId: 'corr-h4-owner' })
const root = human('root', { correlationId: 'corr-h4-root' })

/** One invitation's guests, and the thread it shares: the members rule scopes the thread, the ceiling the operations. */
const guestPrefix = 'guest:inv_h4'

/** A served installation that exposes `@guest` beside the ordinary groups, so only the credential's own ceiling narrows it. */
const servedConfig = {
  server: {
    host: '127.0.0.1',
    port: 0,
    expose: ['@default', '@ui', '@guest'],
    tokens: [{ token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } }],
  },
}

const serverLayer = (home: string) =>
  server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: home, NOTRECODE_SECRET_ALICE: aliceToken })))

const post = (options: { readonly url: string; readonly body: string; readonly headers?: Readonly<Record<string, string>> | undefined }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(options.url).pipe(HttpClientRequest.bodyText(options.body, 'application/json'))
    const sent = Object.entries(options.headers ?? {}).reduce((each, [name, value]) => HttpClientRequest.setHeader(each, name, value), request)
    const response = yield* client.execute(sent)

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.orDie)

const postInvoke = (options: { readonly url: string; readonly operation: string; readonly token: string; readonly body?: unknown }) =>
  post({
    url: `${options.url}/invoke/${options.operation}`,
    body: JSON.stringify(options.body ?? {}),
    headers: { authorization: `Bearer ${options.token}` },
  })

/** The code a browser sends back: it lives in the fragment, next to the thread the invitation names. */
const codeOf = (link: string): string => {
  const marker = '#login='
  const at = link.indexOf(marker)
  assert.notStrictEqual(at, -1, 'the guest link carries its code in the fragment')
  return link.slice(at + marker.length)
}

/** Redeems a code over the served origin: what the page does with the link the invite plugin handed out. */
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

/** `approvals.getMode`'s answer: the mode in effect and where it was set. */
const ModeRead = Schema.fromJsonString(Schema.Struct({ mode: Schema.String, source: Schema.String }))
const modeOf = (answer: { readonly body: string }) => Schema.decodeUnknownSync(ModeRead)(answer.body)

/**
 * A thread shared with one invitation's guests, and the link it minted: the kernel is in process here because
 * `web.guestLogin` is Internal, so only the `invites` plugin's own setup calls it in production.
 */
const invitation = (options: { readonly origin: string }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const invited = yield* kernel.invoke(threadsCreate, { title: 'Invited' }).pipe(withInvocation(root))
    yield* kernel.invoke(threadsShare, { thread: invited.id, with: `${guestPrefix}:*`, rights: ['read', 'queue'] }).pipe(withInvocation(root))
    const minted = yield* kernel
      .invoke(webGuestLogin, {
        prefix: guestPrefix,
        ceiling: '@guest',
        maxUses: 1,
        ttlSeconds: 300,
        thread: invited.id,
        origin: options.origin,
      })
      .pipe(withInvocation(root))

    return { invited, minted }
  })

describe('a browser guest on a real notre serve', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform), { excludeTestServices: true })(it => {
    it.effect(
      'web.guestLogin mints a link that redeems into a numbered guest session calling @guest operations on its thread',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, servedConfig)
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const { invited, minted } = yield* invitation({ origin: running.url })
            assert.isTrue(minted.link.startsWith(`${running.url}/?thread=${invited.id}#login=`), 'the link names this server and thread')
            const code = codeOf(minted.link)

            const session = yield* redeem({ url: running.url, code })
            assert.deepStrictEqual(session.participant, { id: `${guestPrefix}:1`, kind: 'human' }, 'the first use is guest number 1')
            const replay = yield* post({
              url: `${running.url}/web/login`,
              body: JSON.stringify({ code }),
              headers: { origin: running.url, 'content-type': 'application/json' },
            })
            assert.strictEqual(replay.status, 401, 'the link signs in one browser')

            yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(running.wsUrl, { token: session.token })
                assert.strictEqual(client.participant.id, `${guestPrefix}:1`)
                assert.strictEqual((yield* client.invoke(threadsGet, { thread: invited.id })).id, invited.id)
                const sent = yield* client.invoke(messagesSend, { thread: invited.id, parts: [{ _tag: 'Text', text: 'joined' }] })
                assert.strictEqual(sent.thread, invited.id)
              }),
            )
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      // A full runtime boot, the members and web-app migrations, a bind, a login round trip and a WebSocket call.
      15_000,
    )

    it.effect(
      'a guest session is refused every operation outside @guest, and a thread its invitation never shared',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, servedConfig)
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const running = Option.getOrThrow((yield* Runtime).server)
            const { invited, minted } = yield* invitation({ origin: running.url })
            const other = yield* kernel.invoke(threadsCreate, { title: 'Elsewhere' }).pipe(withInvocation(root))
            const session = yield* redeem({ url: running.url, code: codeOf(minted.link) })

            yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(running.wsUrl, { token: session.token })
                // The family the invitation names: reads and sends on its thread pass before any refusal below.
                yield* client.invoke(threadsGet, { thread: invited.id })

                const create = yield* Effect.result(client.invoke(threadsCreate, { title: 'Mine now' }))
                assert.isTrue(Result.isFailure(create), 'threads.create is outside @guest')
                if (Result.isFailure(create)) {
                  assert.instanceOf(create.failure, OperationDenied)
                  assert.include(create.failure.reason, 'not exposed')
                }

                // A query outside @guest that no members rule guards: without the session's ceiling the door serves it.
                const explain = yield* postInvoke({
                  url: running.url,
                  operation: 'operations.explain',
                  token: session.token,
                  body: { operation: 'threads.create' },
                })
                assert.strictEqual(explain.status, 403, 'operations.explain is outside @guest')

                const elsewhere = yield* Effect.result(client.invoke(messagesList, { thread: other.id }))
                assert.isTrue(Result.isFailure(elsewhere), 'the members rule scopes a guest to its invited thread')
                if (Result.isFailure(elsewhere)) {
                  assert.instanceOf(elsewhere.failure, OperationDenied)
                  assert.include(elsewhere.failure.reason, 'no read grant')
                }
              }),
            )
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      15_000,
    )

    it.effect(
      'a non-guest browser session keeps the exposure it had, while the owner keeps its zero-config widening',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, servedConfig)
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const running = Option.getOrThrow((yield* Runtime).server)
            const aliceSession = yield* redeem({
              url: running.url,
              code: codeOf((yield* kernel.invoke(webLogin, { origin: running.url }).pipe(withInvocation(alice))).link),
            })
            assert.deepStrictEqual(aliceSession.participant, { id: 'alice', kind: 'human' })
            const created = yield* postInvoke({ url: running.url, operation: 'threads.create', token: aliceSession.token, body: { title: 'Alice’s own' } })
            assert.strictEqual(created.status, 200, `threads.create over an ordinary browser session: ${created.body}`)
            const thread = Schema.decodeUnknownSync(Schema.fromJsonString(threadsCreate.output))(created.body)
            const renamed = yield* postInvoke({
              url: running.url,
              operation: 'threads.rename',
              token: aliceSession.token,
              body: { thread: thread.id, title: 'Alice’s own, renamed' },
            })
            assert.strictEqual(renamed.status, 200, `threads.rename over an ordinary browser session: ${renamed.body}`)
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      15_000,
    )

    it.effect(
      'the owner credential’s zero-config widening still reaches @ui, and its browser session inherits it',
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
            assert.strictEqual((yield* postInvoke({ url: running.url, operation: 'ui.contributions', token: ownerToken })).status, 200)
            assert.strictEqual((yield* postInvoke({ url: running.url, operation: 'ui.contributions', token: aliceToken })).status, 403)

            const ownerSession = yield* redeem({
              url: running.url,
              code: codeOf((yield* kernel.invoke(webLogin, { origin: running.url }).pipe(withInvocation(owner))).link),
            })
            assert.strictEqual((yield* postInvoke({ url: running.url, operation: 'ui.contributions', token: ownerSession.token })).status, 200)
            assert.strictEqual((yield* postInvoke({ url: running.url, operation: 'threads.list', token: ownerSession.token })).status, 200)

            // Approval mode is the owner's own control: the two ids are in no static group, so only the minted owner's
            // grant serves them. One thread's mode must move without touching another's, and clearing it inherits again.
            const a = yield* kernel.invoke(threadsCreate, { title: 'A' }).pipe(withInvocation(owner))
            const b = yield* kernel.invoke(threadsCreate, { title: 'B' }).pipe(withInvocation(owner))
            const readMode = (thread: string, token: string) => postInvoke({ url: running.url, operation: 'approvals.getMode', token, body: { thread } })
            const writeMode = (thread: string, mode: 'auto-edit' | null, token: string) =>
              postInvoke({ url: running.url, operation: 'approvals.setMode', token, body: { level: 'thread', id: thread, mode } })

            const opened = yield* readMode(b.id, ownerSession.token)
            assert.strictEqual(opened.status, 200, `approvals.getMode over the owner’s browser session: ${opened.body}`)
            assert.deepInclude(modeOf(opened), { mode: 'ask', source: 'default' }, 'a fresh thread inherits the default')

            const set = yield* writeMode(b.id, 'auto-edit', ownerSession.token)
            assert.strictEqual(set.status, 200, `approvals.setMode over the owner’s browser session: ${set.body}`)
            assert.deepStrictEqual(modeOf(yield* readMode(b.id, ownerSession.token)), { mode: 'auto-edit', source: 'thread' })
            assert.deepStrictEqual(modeOf(yield* readMode(a.id, ownerSession.token)), { mode: 'ask', source: 'default' }, 'another thread keeps its own mode')

            assert.strictEqual((yield* writeMode(b.id, null, ownerSession.token)).status, 200, 'the owner clears it again')
            assert.deepStrictEqual(
              modeOf(yield* readMode(b.id, ownerSession.token)),
              { mode: 'ask', source: 'default' },
              'clearing inherits the project, then the default',
            )

            // A guest invited to one thread stays outside approval mode on it, and an ordinary browser token gets neither.
            const { invited, minted } = yield* invitation({ origin: running.url })
            const guestSession = yield* redeem({ url: running.url, code: codeOf(minted.link) })
            yield* Effect.scoped(
              Effect.gen(function* () {
                const guest = yield* connect(running.wsUrl, { token: guestSession.token })
                assert.strictEqual((yield* guest.invoke(threadsGet, { thread: invited.id })).id, invited.id)
              }),
            )
            for (const [name, answer] of [
              ['approvals.getMode', yield* readMode(invited.id, guestSession.token)],
              ['approvals.setMode', yield* writeMode(invited.id, 'auto-edit', guestSession.token)],
            ] as const)
              assert.strictEqual(answer.status, 403, `${name} over a guest session: ${answer.body}`)
            for (const [name, answer] of [
              ['approvals.getMode', yield* readMode(b.id, aliceToken)],
              ['approvals.setMode', yield* writeMode(b.id, 'auto-edit', aliceToken)],
            ] as const)
              assert.strictEqual(answer.status, 403, `${name} over an ordinary browser token: ${answer.body}`)
          }).pipe(
            // The approval policy is part of the boot: the landing queue ships on by default and requires `workspace`,
            // which requires `tools`, whose entry contributes the `approvals` plugin. Mounting `approvalsPlugin()` here
            // again would be two implementations of `approvals.getMode` (`ImplConflict`), not a stronger test.
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: aliceToken }))),
            ),
          )
        }).pipe(Effect.scoped),
      15_000,
    )
  })
})
