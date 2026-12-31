import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { OwnerAuthorities, OwnerTokens, Runtime, server } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'
import { expand } from './distributed-operations.ts'

const ownerToken = 'owner-token-8c17'
const aliceToken = 'alice-token-4d2a'

/**
 * The operations the minted owner credential has to reach over the transport: creating, changing, test-firing a trigger
 * and queueing or cancelling a landing write with the installation's authority, so they are `@admin` decisions; the
 * reads of the same families are `@ui` page reads. None of them is a `@default` read, and none may widen another group.
 */
const ownerWrites = [
  'triggers.create',
  'triggers.update',
  'triggers.runNow',
  'integrations.enqueue',
  'integrations.cancel',
  'integrations.retry',
  'integrations.move',
] as const

const ownerReads = ['triggers.get', 'triggers.sources', 'integrations.list', 'integrations.watch', 'checks.list', 'checks.runs'] as const

/**
 * The event bus carries every plugin's payloads across threads (parked landings, trigger fires, MCP notifications), so
 * reading it (`events.recent`) or following it (`events.watch`) is the owner's view. Not a `@ui` read: paired phones and
 * web sessions carry `@ui`, and publishing (`events.publish`) stays in no group at all.
 */
const ownerBusReads = ['events.recent', 'events.watch'] as const

/** A one-line answer against a served installation. */
const post = (options: { readonly url: string; readonly body: string; readonly headers?: Readonly<Record<string, string>> | undefined }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(options.url).pipe(HttpClientRequest.bodyText(options.body, 'application/json'))
    const sent = Object.entries(options.headers ?? {}).reduce((each, [name, value]) => HttpClientRequest.setHeader(each, name, value), request)
    const response = yield* client.execute(sent)

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.orDie)

const postInvokeBody = (url: string, operation: string, bearer: string, body: Schema.Json) =>
  post({ url: `${url}/invoke/${operation}`, body: JSON.stringify(body), headers: { authorization: `Bearer ${bearer}` } })

/**
 * `server.expose` no longer caps the owner: what is worth pinning is *who* the owner credential is, and where the ids
 * its page calls live in the groups a paired device carries, so a guest never inherits one by accident.
 */
describe('the operations the minted owner credential reaches', () => {
  it('is the owner participant whatever server.expose says, while the trigger and queue ids stay out of @default', () => {
    for (const expose of [['@default'], ['@default', '@ui'], ['@ui'], ['@admin'], ['@default', '@tools']]) {
      // Passed as a whole, so the exposure list is present in the config and visibly unread.
      const payoff = { server: { host: '127.0.0.1', expose, tokens: [{ token: OwnerTokens.reference, participant: { id: 'owner' } }] } }
      assert.deepStrictEqual(OwnerAuthorities.of(payoff), { participantId: 'owner' }, `a loopback serve mints the owner for ${expose.join(',')}`)
    }
    // The assignment, not just the outcome: a write is an owner decision, a read is a full-client read, and neither is a
    // `@default` call, so a paired phone on `@default` never reaches one.
    for (const operation of ownerWrites) assert.include(expand(['@admin']), operation, `${operation} is an owner decision`)
    for (const operation of ownerReads) assert.include(expand(['@ui']), operation, `${operation} is a page read`)
    const plain = expand(['@default'])
    for (const operation of [...ownerWrites, ...ownerReads]) assert.notInclude(plain, operation, `${operation} is not a @default call`)
    // The event bus: reading it (`events.recent`) or following it (`events.watch`) is the owner's view, and a paired
    // phone (which carries `@ui`) sees neither, so a parked landing stays the owner's to act on.
    for (const operation of ownerBusReads) {
      assert.include(expand(['@admin']), operation, `${operation} carries every plugin's payloads: an owner decision`)
      assert.notInclude(expand(['@ui']), operation, `${operation} is not a full-client page read: a paired phone must not follow the bus`)
      assert.notInclude(plain, operation, `${operation} is an owner read, not a @default one`)
      assert.notInclude(expand(['@default', '@ui']), operation, `${operation} stays out of the served page's groups`)
    }
    assert.notInclude(expand(['@default', '@ui', '@admin']), 'events.publish', 'publishing an event stays in no exposure group')
  })
})

const ownerLayer = (home: string) =>
  server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: home, NOTRECODE_SECRET_ALICE: aliceToken })))

const timeout = 10_000

describe('the minted owner credential over HTTP', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform), { excludeTestServices: true })(it => {
    it.effect(
      'over HTTP the owner token creates a trigger and reads the sources; a @default token is refused the create',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // The owner credential `notre serve` mints: no `expose` key, so `OwnerAuthorities.of` applies and the token carries
          // `@default`, `@ui` and `@admin`.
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
            const sources = yield* postInvokeBody(running.url, 'triggers.sources', ownerToken, {})
            assert.strictEqual(sources.status, 200, sources.body)
            assert.include(sources.body, 'timer', 'the source catalog names the built-in timer source')
            const created = yield* postInvokeBody(running.url, 'triggers.create', ownerToken, {
              name: 'owner-made',
              source: { type: 'timer', config: { every: '1 hour' } },
              action: { _tag: 'Invoke', operation: 'threads.list', input: {} },
              enabled: false,
            })
            assert.strictEqual(created.status, 200, created.body)
            assert.include(created.body, 'owner-made')
            const refused = yield* postInvokeBody(running.url, 'triggers.create', aliceToken, {
              name: 'alice-made',
              source: { type: 'timer', config: { every: '1 hour' } },
              action: { _tag: 'Invoke', operation: 'threads.list', input: {} },
              enabled: false,
            })
            assert.strictEqual(refused.status, 403, refused.body)
            assert.include(refused.body, 'not exposed', 'a @default token learns nothing about the group it is missing')

            // The password this process minted for its home's sessions opens what the owner token opens, here only.
            const own = Option.getOrThrow(Option.fromUndefinedOr((yield* Runtime).homePassword))
            assert.strictEqual((yield* postInvokeBody(running.url, 'triggers.sources', own, {})).status, 200)
            const elsewhere = yield* scratch
            yield* elsewhere.writeJson(elsewhere.installationFile, {
              server: { host: '127.0.0.1', port: 0, tokens: [{ token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } }] },
            })
            yield* fs.makeDirectory(path.join(elsewhere.home, 'secrets'), { recursive: true })
            yield* fs.writeFileString(path.join(elsewhere.home, 'secrets', 'SERVER_OWNER'), `${ownerToken}\n`)
            const others = yield* Effect.gen(function* () {
              return Option.getOrThrow(Option.fromUndefinedOr((yield* Runtime).homePassword))
            }).pipe(Effect.provide(ownerLayer(elsewhere.home)))
            assert.notStrictEqual(others, own)
            assert.strictEqual((yield* postInvokeBody(running.url, 'triggers.sources', others, {})).status, 401)
          }).pipe(Effect.provide(ownerLayer(dirs.home)))
        }).pipe(Effect.scoped),
      timeout,
    )
  })
})

/**
 * `server.expose` says what a caller that is not the installation's owner may call: the owner credential, and every
 * browser session speaking for the owner participant, reaches whatever the local CLI reaches, whatever list the owner
 * set. A guest token stays on `server.expose`, with the same refusal and hint it always got.
 */
describe('the owner credential beside an exposure list the owner set', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform), { excludeTestServices: true })(it => {
    it.effect(
      'reaches web.signIn while the guest token on the same server stays on server.expose',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // An exposure the owner set: `@admin` is not in it, so `web.signIn` (an @admin write) is only reachable through
          // the owner's own credential. `alice` is a paired guest, not the installation owner.
          yield* dirs.writeJson(dirs.installationFile, {
            participant: { id: 'owner', kind: 'human' },
            server: {
              host: '127.0.0.1',
              port: 0,
              expose: ['@default', '@ui'],
              tokens: [
                { token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } },
                { token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } },
              ],
            },
          })
          yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true })
          yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'), `${ownerToken}\n`)
          yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'ALICE'), `${aliceToken}\n`)
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const byOwner = yield* postInvokeBody(running.url, 'web.signIn', ownerToken, {})
            assert.strictEqual(byOwner.status, 200, byOwner.body)
            assert.include(byOwner.body, 'link', 'the owner minted the login link the served page asks for')

            const byGuest = yield* postInvokeBody(running.url, 'web.signIn', aliceToken, {})
            assert.strictEqual(byGuest.status, 403, byGuest.body)
            assert.include(byGuest.body, 'not exposed', 'a guest is refused in the words it always was')
            assert.include(byGuest.body, 'server.expose', 'and the hint still names the setting to change')

            // Only the owner widened: the guest keeps the exposure it was paired with.
            const guestRead = yield* postInvokeBody(running.url, 'threads.list', aliceToken, {})
            assert.strictEqual(guestRead.status, 200, guestRead.body)
            assert.strictEqual((yield* postInvokeBody(running.url, 'ui.contributions', aliceToken, {})).status, 200, 'a @ui read stays the guest’s')
          }).pipe(Effect.provide(ownerLayer(dirs.home)))
        }).pipe(Effect.scoped),
      timeout,
    )
  })
})
