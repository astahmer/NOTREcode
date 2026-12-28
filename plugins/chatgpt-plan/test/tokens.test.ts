import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Redacted, Ref, Scope, Tracer } from 'effect'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { makePlanTokens } from '../src/tokens.ts'
import { makePlanState } from '../src/state.ts'
import { type PlanEndpoints, planResource, planScope, PlanError, type PlanSession, type PlanVault } from '../src/shared.ts'
import {
  accessMarker,
  atT0,
  expiredSession,
  freshSession,
  hostId,
  idMarker,
  memoryVault,
  refreshed,
  refreshMarker,
  startTokenServer,
  T0,
  type RecordedRequest,
  type TokenScript,
} from './fixtures/vault.ts'

/** Every test gets the platform and the HTTP client; each loopback stand-in starts its own server in the test's scope. */
const run = (name: string, body: () => Effect.Effect<void, unknown, NodeServices.NodeServices | HttpClient.HttpClient | Scope.Scope>) =>
  it.live(name, () => body().pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)), Effect.orDie), 10_000)

const tokenPath = '/api/accounts/oauth/token'
const revokePath = '/api/accounts/oauth/revoke'
const refreshes = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.filter(request => request.path === tokenPath && request.body.includes('grant_type=refresh_token'))
const revokes = (requests: ReadonlyArray<RecordedRequest>) => requests.filter(request => request.path === revokePath)

/** The text of a refusal: everything a person or a log can read of it. */
const textOf = (error: PlanError) => [error._tag, error.reason, error.message, error.hint].join('\n')

/** The renewal and sign-out of the tokens, at `T0`, with the in-memory vault and the loopback OpenAI stand-in. */
const withTokens = (endpoints: PlanEndpoints, vault: Layer.Layer<PlanVault>) => makePlanTokens(endpoints, { retryDelay: 0 }).pipe(Effect.provide(vault))

const refreshIn = (session: PlanSession | null) => (session === null || session.tokens === null ? null : Redacted.value(session.tokens.refresh))

/** Another sign-in than the one a test starts from, good for an hour: what a second process on the store saved. */
const otherSignIn = (clientId: string): PlanSession => ({ ...freshSession(), clientId })

/** Confirms every withdrawal; `revoked` completes at the first one. */
const confirmed = Effect.map(Deferred.make<void>(), revoked => ({
  revoked,
  revoke: () => {
    Effect.runSync(Deferred.succeed(revoked, undefined))

    return { status: 200 }
  },
}))

/**
 * The clock of `atT0`, except that each pause between two revocation tries is recorded in `sleeps` and passes at once.
 * The request timeout (30 seconds) is a pause too: it keeps the live clock, or every request would time out at once.
 */
const withRecordedSleeps =
  (sleeps: Array<number>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.clockWith(live => {
      const clock: Clock.Clock = Object.assign(Object.create(live), {
        currentTimeMillis: Effect.succeed(T0),
        unsafeCurrentTimeMillis: () => T0,
        sleep: (duration: Duration.Duration) => {
          const millis = Duration.toMillis(duration)
          if (millis >= 30_000) return live.sleep(duration)
          return Effect.sync(() => {
            sleeps.push(millis)
          })
        },
      })
      return effect.pipe(Effect.provideService(Clock.Clock, clock))
    })

describe('token renewal', () => {
  run('two turns at once cause one renewal, and the second re-reads what the first stored', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      const [first, second] = yield* Effect.all([tokens.bearer, tokens.bearer], { concurrency: 'unbounded' })
      assert.strictEqual(refreshes(server.recorded).length, 1, 'one renewal for two turns')
      assert.strictEqual(Redacted.value(first), `${accessMarker}-1`, 'the positive case: the renewed bearer')
      assert.strictEqual(Redacted.value(second), `${accessMarker}-1`)
      const stored = yield* Ref.get(vault.state)
      assert.strictEqual(Redacted.value(stored?.tokens?.refresh ?? Redacted.make('')), `${refreshMarker}-1`)
    }).pipe(atT0),
  )

  run('the refresh is a form post with the client, the grant, the refresh token and the resource, and no scope', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* tokens.bearer
      const [request] = refreshes(server.recorded)
      assert.isDefined(request)
      const form = new URLSearchParams(request?.body ?? '')
      assert.deepStrictEqual([...form.keys()].sort(), ['client_id', 'grant_type', 'refresh_token', 'resource'])
      assert.strictEqual(form.get('grant_type'), 'refresh_token')
      assert.strictEqual(form.get('client_id'), 'oaiapp_fake_1')
      assert.strictEqual(form.get('refresh_token'), 'old-refresh')
      assert.strictEqual(form.get('resource'), planResource)
      assert.isFalse(form.has('scope'))
    }).pipe(atT0),
  )

  run('a set that is still good for over a minute is returned with no request at all', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.strictEqual(Redacted.value(yield* tokens.bearer), 'fresh-access')
      assert.strictEqual(refreshes(server.recorded).length, 0)
    }).pipe(atT0),
  )

  run('the renewed set is stored whole: identity, scopes and the new expiry, with the new refresh token', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* tokens.bearer
      const stored = yield* Ref.get(vault.state)
      assert.strictEqual(stored?.clientId, 'oaiapp_fake_1')
      assert.strictEqual(stored?.hostId, hostId)
      assert.strictEqual(stored?.sub, 'fake-subject-1')
      assert.strictEqual(stored?.tokens?.expiresAt, T0 + 3_600_000)
      assert.deepStrictEqual(stored?.tokens?.scopes, [planScope])
      assert.strictEqual(Redacted.value(stored?.tokens?.refresh ?? Redacted.make('')), `${refreshMarker}-1`)
    }).pipe(atT0),
  )

  run('a caller interrupted during a renewal still stores the new refresh token', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      const caller = yield* Effect.forkChild(tokens.bearer)
      // Interrupt only once the renewal has started under the lock: the vault read is its first step.
      yield* Deferred.await(vault.reading)
      yield* Fiber.interrupt(caller)
      yield* Deferred.await(vault.stored).pipe(Effect.timeout('10 seconds'))
      const stored = yield* Ref.get(vault.state)
      assert.strictEqual(Redacted.value(stored?.tokens?.refresh ?? Redacted.make('')), `${refreshMarker}-1`, 'the new refresh token is not lost')
    }).pipe(atT0),
  )

  run('invalid_grant and its kin mean signed out: the tokens go, the registration stays, and the message says to sign in again', () =>
    Effect.gen(function* () {
      const healthy = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const healthyVault = yield* memoryVault(expiredSession())
      const healthyTokens = yield* withTokens(healthy.endpoints, healthyVault.layer)
      assert.strictEqual(Redacted.value(yield* healthyTokens.bearer), `${accessMarker}-1`, 'positive control: a good answer renews')

      const codes = ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']
      yield* Effect.forEach(
        codes,
        code =>
          Effect.gen(function* () {
            const server = yield* startTokenServer({ refresh: () => ({ status: 400, body: { error: code } }), revoke: () => ({ status: 200 }) })
            const vault = yield* memoryVault(expiredSession())
            const tokens = yield* withTokens(server.endpoints, vault.layer)
            const failure = yield* Effect.flip(tokens.bearer)
            assert.strictEqual(failure.reason, 'signed-out', `${code} means signed out`)
            assert.include(failure.message + failure.hint, 'sign in again')
            const stored = yield* Ref.get(vault.state)
            assert.isNull(stored?.tokens ?? null, `${code} clears the tokens`)
            assert.strictEqual(stored?.clientId, 'oaiapp_fake_1', 'the registration stays for the next sign-in')
            assert.strictEqual(stored?.sub, 'fake-subject-1')
          }),
        { discard: true },
      )
    }).pipe(atT0),
  )

  run('a 503, a 429, a 400 with another code and a network error keep everything and say to try later', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{
        readonly name: string
        readonly endpoints: (base: string) => PlanEndpoints
        readonly answer: TokenScript['refresh'] | undefined
      }> = [
        { name: '503', endpoints: base => ({ auth: base, api: base }), answer: () => ({ status: 503, body: { detail: 'down' } }) },
        { name: '429', endpoints: base => ({ auth: base, api: base }), answer: () => ({ status: 429, body: { error: 'slow_down' } }) },
        { name: 'unknown 400 code', endpoints: base => ({ auth: base, api: base }), answer: () => ({ status: 400, body: { error: 'server_error' } }) },
        { name: 'network error', endpoints: () => ({ auth: 'http://127.0.0.1:1', api: 'http://127.0.0.1:1' }), answer: undefined },
      ]
      yield* Effect.forEach(
        cases,
        item =>
          Effect.gen(function* () {
            const server = yield* startTokenServer({ refresh: item.answer ?? (() => ({ status: 200 })), revoke: () => ({ status: 200 }) })
            const vault = yield* memoryVault(expiredSession())
            const tokens = yield* withTokens(item.endpoints(server.base), vault.layer)
            const failure = yield* Effect.flip(tokens.bearer)
            assert.strictEqual(failure.reason, 'unavailable', `${item.name} is unavailable, not signed out`)
            assert.include(failure.hint, 'try')
            const stored = yield* Ref.get(vault.state)
            assert.strictEqual(Redacted.value(stored?.tokens?.refresh ?? Redacted.make('')), 'old-refresh', `${item.name} keeps the saved set`)
          }),
        { discard: true },
      )
    }).pipe(atT0),
  )

  run('a sign-out made elsewhere while a renewal was asked for stays a sign-out, and the renewed sign-in is withdrawn', () =>
    Effect.gen(function* () {
      const vault = yield* memoryVault(expiredSession())
      const revoked = yield* Deferred.make<void>()
      const server = yield* startTokenServer({
        refresh: count => {
          Effect.runSync(Ref.set(vault.state, { ...expiredSession(), tokens: null }))
          return refreshed(count)
        },
        revoke: () => {
          Effect.runSync(Deferred.succeed(revoked, undefined))
          return { status: 200 }
        },
      })
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.strictEqual((yield* Effect.flip(tokens.bearer)).reason, 'signed-out')
      assert.isNull((yield* Ref.get(vault.state))?.tokens)
      yield* Deferred.await(revoked)
      assert.strictEqual(new URLSearchParams(revokes(server.recorded)[0]?.body ?? '').get('token'), `${refreshMarker}-1`)
    }).pipe(atT0),
  )

  run('a renewal refused because another process renewed first uses what that one stored', () =>
    Effect.gen(function* () {
      const vault = yield* memoryVault(expiredSession())
      const server = yield* startTokenServer({
        refresh: () => {
          Effect.runSync(Ref.set(vault.state, freshSession()))
          return { status: 400, body: { error: 'refresh_token_reused' } }
        },
        revoke: () => ({ status: 200 }),
      })
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.strictEqual(Redacted.value(yield* tokens.bearer), 'fresh-access')
      assert.deepStrictEqual(yield* Ref.get(vault.state), freshSession(), 'the stored sign-in is not cleared')
    }).pipe(atT0),
  )

  run('invalid_client keeps everything and has its own reason, so it is not mistaken for signed out', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: () => ({ status: 400, body: { error: 'invalid_client' } }), revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      const failure = yield* Effect.flip(tokens.bearer)
      assert.strictEqual(failure.reason, 'invalid-client')
      const stored = yield* Ref.get(vault.state)
      assert.strictEqual(Redacted.value(stored?.tokens?.refresh ?? Redacted.make('')), 'old-refresh')
    }).pipe(atT0),
  )

  run('an answer that cannot be used fails the turn, and the new refresh token in it is kept for the next try', () =>
    Effect.gen(function* () {
      const answers = [
        `"access_token":"${accessMarker}-1","expires_in":1e999`,
        `"access_token":"${accessMarker}-1","expires_in":0`,
        `"access_token":"${accessMarker}-1","expires_in":-5`,
        `"expires_in":3600`,
        `"access_token":"${accessMarker}-1","expires_in":"soon"`,
      ]
      yield* Effect.forEach(
        answers,
        answer =>
          Effect.gen(function* () {
            const server = yield* startTokenServer({
              refresh: count => (count === 1 ? { status: 200, raw: `{"refresh_token":"${refreshMarker}-1",${answer}}` } : refreshed(count)),
              revoke: () => ({ status: 200 }),
            })
            const vault = yield* memoryVault(expiredSession())
            const tokens = yield* withTokens(server.endpoints, vault.layer)
            assert.strictEqual((yield* Effect.flip(tokens.bearer)).reason, 'unavailable', answer)
            assert.strictEqual(refreshIn(yield* Ref.get(vault.state)), `${refreshMarker}-1`, `${answer}: the token that still works is saved`)
            assert.strictEqual(Redacted.value(yield* tokens.bearer), `${accessMarker}-2`, 'the next try renews with it')
            assert.strictEqual(new URLSearchParams(refreshes(server.recorded)[1]?.body ?? '').get('refresh_token'), `${refreshMarker}-1`)
          }),
        { discard: true },
      )
    }).pipe(atT0),
  )

  run('a store failure during renewal fails the turn and keeps the new set in memory; the next try stores it without a second request', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* Ref.set(vault.failing, true)
      const failure = yield* Effect.flip(tokens.bearer)
      assert.strictEqual(failure.reason, 'not-stored')
      assert.include(failure.message, 'could not be stored')
      assert.notInclude(textOf(failure), refreshMarker, 'the refresh token is not in the message')
      assert.strictEqual(Redacted.value((yield* Ref.get(vault.state))?.tokens?.refresh ?? Redacted.make('')), 'old-refresh', 'the store still has the old set')

      const again = yield* Effect.flip(tokens.bearer)
      assert.strictEqual(again.reason, 'not-stored', 'a second failing try is refused too')

      yield* Ref.set(vault.failing, false)
      assert.strictEqual(Redacted.value(yield* tokens.bearer), `${accessMarker}-1`, 'the next try stores what is in memory and answers it')
      assert.strictEqual(refreshes(server.recorded).length, 1, 'no second refresh request was sent')
      assert.strictEqual(Redacted.value((yield* Ref.get(vault.state))?.tokens?.refresh ?? Redacted.make('')), `${refreshMarker}-1`)
    }).pipe(atT0),
  )

  run('an answer with no new refresh token keeps the old one', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({
        refresh: () => ({ status: 200, body: { access_token: `${accessMarker}-1`, expires_in: 3600 } }),
        revoke: () => ({ status: 200 }),
      })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.strictEqual(Redacted.value(yield* tokens.bearer), `${accessMarker}-1`, 'the renewed access token is answered')
      assert.strictEqual(Redacted.value((yield* Ref.get(vault.state))?.tokens?.refresh ?? Redacted.make('')), 'old-refresh')
    }).pipe(atT0),
  )

  run('a 307 on renewal is not followed: the renewal is unavailable, and a second loopback server receives no request', () =>
    Effect.gen(function* () {
      const target = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const server = yield* startTokenServer({
        refresh: () => ({ status: 307, headers: { location: `${target.base}${tokenPath}` } }),
        revoke: () => ({ status: 200 }),
      })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      const failure = yield* Effect.flip(tokens.bearer)
      assert.strictEqual(failure.reason, 'unavailable', 'a redirect is not a renewal')
      assert.strictEqual(refreshes(server.recorded).length, 1, 'the one refresh went to the provider')
      assert.strictEqual(target.recorded.length, 0, 'the redirect target received no request, so no refresh token was resent')
      assert.strictEqual(Redacted.value((yield* Ref.get(vault.state))?.tokens?.refresh ?? Redacted.make('')), 'old-refresh')
    }).pipe(atT0),
  )
})

describe('sign-out and adopt', () => {
  run('sign-out revokes the refresh token at the discovered endpoint, with the hint and the client, and clears the set', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: true })
      const [revoke] = revokes(server.recorded)
      assert.isDefined(revoke)
      const form = new URLSearchParams(revoke?.body ?? '')
      assert.strictEqual(form.get('token'), 'fresh-refresh')
      assert.strictEqual(form.get('token_type_hint'), 'refresh_token')
      assert.strictEqual(form.get('client_id'), 'oaiapp_fake_1')
      const left = yield* Ref.get(vault.state)
      assert.isNull(left?.tokens ?? null, 'the set is cleared')
      assert.strictEqual(left?.clientId, 'oaiapp_fake_1', 'the registration stays')
    }).pipe(atT0),
  )

  run('a revocation that keeps failing is tried three times, reports withdrawn false, and still clears the set', () =>
    Effect.gen(function* () {
      const flaky = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 503 }) })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(flaky.endpoints, vault.layer)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false })
      assert.strictEqual(revokes(flaky.recorded).length, 3, 'three tries on a 5xx')
      assert.isNull((yield* Ref.get(vault.state))?.tokens ?? null)

      const refusing = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 400, body: { error: 'invalid_request' } }) })
      const other = yield* memoryVault(freshSession())
      const refused = yield* withTokens(refusing.endpoints, other.layer)
      assert.deepStrictEqual(yield* refused.signOut, { withdrawn: false })
      assert.strictEqual(revokes(refusing.recorded).length, 1, 'a 4xx is not retried')
    }).pipe(atT0),
  )

  run('a revocation endpoint on another origin than the auth address is not called, and sign-out is not confirmed', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(freshSession())
      // The same server under another host name: discovery answers its revocation at 127.0.0.1, a different origin.
      const elsewhere = server.base.replace('127.0.0.1', 'localhost')
      const tokens = yield* withTokens({ auth: elsewhere, api: elsewhere }, vault.layer)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false })
      assert.isTrue(
        server.recorded.some(request => request.path === '/.well-known/openid-configuration'),
        'discovery was reached, so the origin check is what refused',
      )
      assert.strictEqual(revokes(server.recorded).length, 0, 'no token is sent to another origin')
      assert.isNull((yield* Ref.get(vault.state))?.tokens ?? null)
    }).pipe(atT0),
  )

  run('a 307 on revocation is not followed: the sign-out is not confirmed, and a second loopback server receives no token', () =>
    Effect.gen(function* () {
      const target = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const server = yield* startTokenServer({
        refresh: refreshed,
        revoke: () => ({ status: 307, headers: { location: `${target.base}${revokePath}` } }),
      })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      const outcome = yield* tokens.signOut
      assert.strictEqual(target.recorded.length, 0, 'the redirect target received no request, so no token was resent')
      assert.strictEqual(revokes(server.recorded).length, 1, 'the revocation went to the provider once')
      assert.deepStrictEqual(outcome, { withdrawn: false }, 'a redirect does not confirm the withdrawal')
    }).pipe(atT0),
  )

  run('a sign-out whose withdrawal was not confirmed is not confirmed by a second sign-out either', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 503 }) })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false }, 'the first withdrawal is not confirmed')
      assert.isNull((yield* Ref.get(vault.state))?.tokens ?? null, 'the set is cleared even so')
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false }, 'the second sign-out does not report a withdrawal nobody confirmed')
      assert.strictEqual(revokes(server.recorded).length, 3, 'only the first sign-out sent its tries')
    }).pipe(atT0),
  )

  run('a sign-out whose cleared set could not be stored is run again: the second one withdraws the token the store still holds', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* Ref.set(vault.failing, true)
      assert.strictEqual((yield* Effect.flip(tokens.signOut)).reason, 'not-stored')
      const refusal = yield* Effect.exit(tokens.bearer)
      assert.isTrue(Exit.isFailure(refusal), 'while the cleared set is unsaved, no token is answered')
      yield* Ref.set(vault.failing, false)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: true })
      assert.strictEqual(revokes(server.recorded).length, 2, 'the second sign-out withdraws the token again')
      assert.isNull((yield* Ref.get(vault.state))?.tokens ?? null, 'the stored set is cleared')
      const fresh = yield* withTokens(server.endpoints, vault.layer)
      assert.strictEqual((yield* Effect.flip(fresh.bearer)).reason, 'signed-out', 'a new process reads the set as signed out')
    }).pipe(atT0),
  )

  run('an adopt that could not be stored leaves the old sign-in in use, and withdraws only the new refresh token', () =>
    Effect.gen(function* () {
      const { revoked, revoke } = yield* confirmed
      const server = yield* startTokenServer({ refresh: refreshed, revoke })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      const incoming = freshSession()
      const replacement: PlanSession = {
        ...incoming,
        sub: 'new-subject',
        tokens: { ...incoming.tokens!, access: Redacted.make('NEW-ACCESS'), refresh: Redacted.make('new-refresh') },
      }
      yield* Ref.set(vault.failing, true)
      assert.strictEqual((yield* Effect.flip(tokens.adopt(replacement))).reason, 'not-stored')
      yield* Ref.set(vault.failing, false)
      assert.strictEqual(Redacted.value(yield* tokens.bearer), 'fresh-access', 'the old account still answers')
      yield* Deferred.await(revoked)
      assert.deepStrictEqual(
        revokes(server.recorded).map(request => new URLSearchParams(request.body).get('token')),
        ['new-refresh'],
        'the new refresh token is withdrawn, and the old one is not',
      )
    }).pipe(atT0),
  )

  run('with no retry delay given, a revocation is tried again after one second, not at once', () => {
    const sleeps: Array<number> = []
    return Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 503 }) })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* makePlanTokens(server.endpoints).pipe(Effect.provide(vault.layer))
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false })
      assert.strictEqual(revokes(server.recorded).length, 3, 'three tries')
      assert.deepStrictEqual(sleeps, [1000, 1000], 'a second between the tries')
    }).pipe(withRecordedSleeps(sleeps))
  })

  run('a replaced sign-in whose withdrawal was not confirmed makes the next sign-out unconfirmed', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: count => ({ status: count === 1 ? 400 : 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const state = makePlanState()
      const tokens = yield* makePlanTokens(server.endpoints, { retryDelay: 0, state }).pipe(Effect.provide(vault.layer))
      yield* tokens.adopt({ ...freshSession(), tokens: { ...freshSession().tokens!, refresh: Redacted.make('new-refresh') } })
      // The first withdrawal has its answer before the sign-out asks for the second.
      while (!(yield* Ref.get(state.withdrawalUnconfirmed))) yield* Effect.yieldNow
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false })
    }).pipe(atT0),
  )

  run('a discovery with no revocation address withdraws nothing: sign-out is not confirmed, and the set is cleared', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }), discovery: 'without-revocation' })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false })
      assert.strictEqual(revokes(server.recorded).length, 0, 'no revocation is sent')
      assert.isNull((yield* Ref.get(vault.state))?.tokens ?? null)
    }).pipe(atT0),
  )

  run('a sign-out that cannot write the cleared set says it is not complete', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* Ref.set(vault.failing, true)
      const failure = yield* Effect.flip(tokens.signOut)
      assert.strictEqual(failure.reason, 'not-stored')
      assert.include(failure.message, 'not complete')
      assert.notInclude(textOf(failure), refreshMarker)
    }).pipe(atT0),
  )

  run('adopt writes the new set first, then withdraws the refresh token of the set it replaces, and only when it differs', () =>
    Effect.gen(function* () {
      const { revoked, revoke: confirm } = yield* confirmed
      const server = yield* startTokenServer({ refresh: refreshed, revoke: confirm })
      const vault = yield* memoryVault(expiredSession('old-refresh'))
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      const replacement: PlanSession = { ...freshSession(), tokens: { ...freshSession().tokens!, refresh: Redacted.make('new-refresh') } }
      yield* tokens.adopt(replacement)
      assert.strictEqual(Redacted.value((yield* Ref.get(vault.state))?.tokens?.refresh ?? Redacted.make('')), 'new-refresh')
      yield* Deferred.await(revoked)
      const [revoke] = revokes(server.recorded)
      assert.strictEqual(new URLSearchParams(revoke?.body ?? '').get('token'), 'old-refresh', 'the replaced token is withdrawn')
      assert.strictEqual(new URLSearchParams(revoke?.body ?? '').get('client_id'), 'oaiapp_fake_1')

      const same = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const kept = yield* memoryVault(replacement)
      // Its end waits for every withdrawal it still had to make.
      yield* Effect.scoped(Effect.flatMap(withTokens(same.endpoints, kept.layer), again => again.adopt(replacement)))
      assert.strictEqual(revokes(same.recorded).length, 0, 'the same refresh token is not withdrawn')
    }).pipe(atT0),
  )
})

describe('a store that cannot be read, or that another process changed', () => {
  run('a store closed during a renewal loses nothing: the new set waits in memory, and nothing is withdrawn', () =>
    Effect.gen(function* () {
      const vault = yield* memoryVault(expiredSession())
      const server = yield* startTokenServer({
        refresh: count => {
          Effect.runSync(Ref.set(vault.unreadable, true))
          return refreshed(count)
        },
        revoke: () => ({ status: 200 }),
      })
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.strictEqual((yield* Effect.flip(tokens.bearer)).reason, 'not-stored')
      assert.strictEqual(yield* Ref.get(vault.writes), 0, 'nothing is written over a store nobody could read')
      assert.isTrue((yield* tokens.session)?.signedIn, 'still signed in')
      yield* Ref.set(vault.unreadable, false)
      assert.strictEqual(Redacted.value(yield* tokens.bearer), `${accessMarker}-1`)
      assert.strictEqual(refreshes(server.recorded).length, 1, 'OpenAI is not asked again')
      assert.strictEqual(refreshIn(yield* Ref.get(vault.state)), `${refreshMarker}-1`)
      assert.strictEqual(revokes(server.recorded).length, 0)
    }).pipe(atT0),
  )

  run('a refused renewal clears nothing while the store cannot be read: another process may have renewed first', () =>
    Effect.gen(function* () {
      const vault = yield* memoryVault(expiredSession())
      const server = yield* startTokenServer({
        refresh: () => {
          Effect.runSync(Ref.set(vault.unreadable, true).pipe(Effect.andThen(Ref.set(vault.state, freshSession()))))
          return { status: 400, body: { error: 'refresh_token_reused' } }
        },
        revoke: () => ({ status: 200 }),
      })
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.strictEqual((yield* Effect.flip(tokens.bearer)).reason, 'not-readable')
      yield* Ref.set(vault.unreadable, false)
      assert.strictEqual(Redacted.value(yield* tokens.bearer), 'fresh-access')
    }).pipe(atT0),
  )

  run('a sign-out over a store that cannot be read says it is not complete, and the next one withdraws the sign-in', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(freshSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* Ref.set(vault.unreadable, true)
      const failure = yield* Effect.flip(tokens.signOut)
      assert.include(failure.message, 'not complete')
      yield* Ref.set(vault.unreadable, false)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: true })
      assert.isNull(refreshIn(yield* Ref.get(vault.state)))
    }).pipe(atT0),
  )

  run('a new sign-in kept over a store that cannot be read makes the next sign-out unconfirmed', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* Ref.set(vault.unreadable, true)
      yield* tokens.adopt(otherSignIn('oaiapp_fake_2'))
      yield* Ref.set(vault.unreadable, false)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false }, 'the one it replaced was never seen')
    }).pipe(atT0),
  )

  run('a renewed set kept in memory never replaces a sign-in made elsewhere meanwhile: it is withdrawn', () =>
    Effect.gen(function* () {
      const { revoked, revoke } = yield* confirmed
      const server = yield* startTokenServer({ refresh: refreshed, revoke })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* Ref.set(vault.failing, true)
      yield* Effect.flip(tokens.bearer)
      yield* Ref.set(vault.failing, false)
      yield* Ref.set(vault.state, otherSignIn('oaiapp_fake_2'))
      assert.strictEqual(Redacted.value(yield* tokens.bearer), 'fresh-access')
      assert.strictEqual((yield* Ref.get(vault.state))?.clientId, 'oaiapp_fake_2')
      yield* Deferred.await(revoked)
      assert.strictEqual(new URLSearchParams(revokes(server.recorded)[0]?.body ?? '').get('token'), `${refreshMarker}-1`)
    }).pipe(atT0),
  )

  run('a cleared set kept in memory never signs out a sign-in made elsewhere meanwhile', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* Ref.set(vault.failing, true)
      yield* Effect.flip(tokens.signOut)
      yield* Ref.set(vault.failing, false)
      yield* Ref.set(vault.state, otherSignIn('oaiapp_fake_2'))
      assert.isTrue((yield* tokens.session)?.signedIn, 'the page shows what is saved')
      assert.strictEqual(Redacted.value(yield* tokens.bearer), 'fresh-access')
      assert.strictEqual(refreshIn(yield* Ref.get(vault.state)), 'fresh-refresh')
    }).pipe(atT0),
  )

  run('a renewed set that gives way to another of the same registration is not withdrawn, and the next sign-out says so', () =>
    Effect.gen(function* () {
      const vault = yield* memoryVault(expiredSession())
      const server = yield* startTokenServer({
        refresh: count => {
          Effect.runSync(Ref.set(vault.state, freshSession()))
          return refreshed(count)
        },
        revoke: () => ({ status: 200 }),
      })
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      assert.strictEqual(Redacted.value(yield* tokens.bearer), 'fresh-access')
      assert.strictEqual(revokes(server.recorded).length, 0)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false })
    }).pipe(atT0),
  )

  run('a write that says it failed after the store took the set counts as stored', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      yield* Ref.set(vault.landing, true)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const tokens = yield* withTokens(server.endpoints, vault.layer)
          assert.strictEqual(Redacted.value(yield* tokens.bearer), `${accessMarker}-1`)
          yield* tokens.adopt({ ...freshSession(), tokens: { ...freshSession().tokens!, refresh: Redacted.make('new-refresh') } })
        }),
      )
      assert.deepStrictEqual(
        revokes(server.recorded).map(request => new URLSearchParams(request.body).get('token')),
        [`${refreshMarker}-1`],
        'only the replaced one is withdrawn, never the stored one',
      )
    }).pipe(atT0),
  )

  run('a stop that cannot finish says that a sign-in was not withdrawn', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const state = makePlanState()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const tokens = yield* makePlanTokens(server.endpoints, { retryDelay: 0, endTimeout: '50 millis', state }).pipe(Effect.provide(vault.layer))
          yield* Ref.set(vault.failing, true)
          yield* Effect.flip(tokens.bearer)
          yield* Ref.set(vault.beforeRead, Effect.never)
        }),
      )
      assert.isTrue(yield* Ref.get(state.withdrawalUnconfirmed))
    }).pipe(atT0),
  )
})

describe('nothing secret leaves the tokens module', () => {
  run('no token reaches an answer, an error, a log, a span, a span event or a failure cause', () =>
    Effect.gen(function* () {
      const logs: Array<string> = []
      const spans: Array<Tracer.NativeSpan> = []
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      const collector = Logger.make(options => {
        logs.push(String(options.message))
      })
      const healthy = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const healthyVault = yield* memoryVault(expiredSession())
      const healthyTokens = yield* withTokens(healthy.endpoints, healthyVault.layer)
      const broken = yield* startTokenServer({
        refresh: () => ({ status: 400, body: { error: 'invalid_grant', access_token: accessMarker, refresh_token: refreshMarker, id_token: idMarker } }),
        revoke: () => ({ status: 200 }),
      })
      const brokenVault = yield* memoryVault(expiredSession())
      const brokenTokens = yield* withTokens(broken.endpoints, brokenVault.layer)

      const answers: Array<unknown> = []
      const errors: Array<unknown> = []
      yield* Effect.gen(function* () {
        answers.push(yield* healthyTokens.bearer)
        answers.push(yield* healthyTokens.session)
        answers.push(yield* healthyTokens.signOut)
        // The whole cause is kept: its error, and anything a defect or an interruption would carry.
        const exit = yield* Effect.exit(brokenTokens.bearer)
        assert.isTrue(Exit.isFailure(exit), 'the broken renewal fails')
        if (Exit.isFailure(exit)) errors.push(Cause.pretty(exit.cause))
        yield* Effect.logInfo('CONTROL-MARKER-in-a-log')
      }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([collector])), Effect.provideService(Tracer.Tracer, tracer), Effect.withSpan('control span'))

      // The control marker proves the capture works: it must be in the captured log.
      assert.isTrue(
        logs.some(line => line.includes('CONTROL-MARKER-in-a-log')),
        'the capture sees a log line',
      )
      const text =
        JSON.stringify(answers, (_key, value) => value) +
        JSON.stringify(errors.map(error => (error instanceof PlanError ? textOf(error) : String(error)))) +
        logs.join('\n') +
        spans.map(span => JSON.stringify([span.name, [...span.attributes.entries()]])).join('\n') +
        spans.flatMap(span => span.events.map(event => JSON.stringify(event))).join('\n')
      for (const marker of [accessMarker, refreshMarker, idMarker, 'old-refresh', 'old-access', 'fresh-refresh'])
        assert.isFalse(text.includes(marker), `no ${marker} in anything we return or log`)
      assert.isTrue(spans.length > 0, 'spans were captured')
    }).pipe(atT0),
  )

  run('each request names only notrecode in its user agent and sends no tracing header', () =>
    Effect.gen(function* () {
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const vault = yield* memoryVault(expiredSession())
      const tokens = yield* withTokens(server.endpoints, vault.layer)
      yield* tokens.bearer
      yield* tokens.signOut
      assert.isTrue(server.recorded.length >= 3, 'discovery, refresh and revocation were all sent')
      for (const request of server.recorded) {
        assert.match(request.headers['user-agent'] ?? '', /^notrecode\/\S+$/u, `a ${request.path} request names only our client`)
        const tracing = Object.keys(request.headers).filter(key => key === 'traceparent' || key === 'tracestate' || key.startsWith('x-b3') || key === 'b3')
        assert.deepStrictEqual(tracing, [], `no tracing header on ${request.path}`)
      }
    }).pipe(atT0),
  )
})
