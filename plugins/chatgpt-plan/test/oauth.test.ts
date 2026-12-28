import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { type Jwks, PlanOAuth, type Pending } from '../src/oauth.ts'
import { PlanError } from '../src/shared.ts'
import { fakeNowSeconds, makeSigner, startFakeChatGpt } from './fixtures/fake-chatgpt.ts'

const base = 'https://auth.openai.com'
const redirectUri = 'http://127.0.0.1:1455/auth/callback'
const hostId = 'urn:uuid:0b6f6d2e-6f1c-4c9e-9a57-1d2f3a4b5c6d'
const first: Pending = { state: 'state-a', redirectUri, clientId: undefined }
const later: Pending = { state: 'state-a', redirectUri, clientId: 'oaiapp_issued_1' }
const audience = 'oaiapp_issued_1'

/** The claims of a good ID token at the fixed time; a test changes its expiry. */
const claims = (overrides: { readonly exp?: number } = {}) => ({
  iss: base,
  aud: audience,
  sub: 'subject-1',
  iat: fakeNowSeconds,
  exp: fakeNowSeconds + 600,
  nonce: 'nonce-a',
  ...overrides,
})

const verify = (token: string, jwks: Jwks, overrides: Partial<{ issuer: string; audience: string; nonce: string; algorithms: ReadonlyArray<string> }> = {}) =>
  PlanOAuth.verifyIdToken({
    token,
    jwks,
    issuer: overrides.issuer ?? base,
    audience: overrides.audience ?? audience,
    nonce: overrides.nonce ?? 'nonce-a',
    algorithms: overrides.algorithms ?? ['RS256'],
    now: fakeNowSeconds,
  })

/** The error of a refused effect; `instanceOf` and `reason` are both asserted, never the bare failure. */
const refusedWith = (effect: Effect.Effect<unknown, PlanError>, reason: string) =>
  Effect.flip(effect).pipe(
    Effect.map(error => {
      assert.instanceOf(error, PlanError, 'a refusal is a PlanError')
      assert.strictEqual(error.reason, reason)
    }),
  )

describe('authorize request', () => {
  it('a first registration names the agent and the host and asks for the plan scope', () => {
    const url = new URL(
      PlanOAuth.authorizeUrl({
        base,
        clientId: 'dynamic_agent_client',
        hostId,
        agentName: 'NOTREcode',
        redirectUri,
        state: 'state-a',
        nonce: 'nonce-a',
        challenge: 'challenge-a',
      }),
    )
    assert.strictEqual(url.origin + url.pathname, `${base}/api/accounts/authorize`)
    assert.strictEqual(url.searchParams.get('client_id'), 'dynamic_agent_client')
    assert.strictEqual(url.searchParams.get('agent_name_hint'), 'NOTREcode')
    assert.strictEqual(url.searchParams.get('ext_agent_host_id'), hostId)
    assert.strictEqual(url.searchParams.get('resource'), 'https://api.openai.com/v1')
    assert.strictEqual(url.searchParams.get('code_challenge_method'), 'S256')
    assert.strictEqual(url.searchParams.get('code_challenge'), 'challenge-a')
    assert.strictEqual(url.searchParams.get('response_type'), 'code')
    assert.strictEqual(url.searchParams.get('scope'), 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct')
    assert.strictEqual(url.searchParams.get('redirect_uri'), redirectUri)
    assert.strictEqual(url.searchParams.get('state'), 'state-a')
    assert.strictEqual(url.searchParams.get('nonce'), 'nonce-a')
  })

  it('a later sign-in with the saved client id sends no agent name and no identity hint', () => {
    const url = new URL(
      PlanOAuth.authorizeUrl({
        base,
        clientId: 'oaiapp_issued_1',
        hostId,
        agentName: undefined,
        redirectUri,
        state: 'state-a',
        nonce: 'nonce-a',
        challenge: 'challenge-a',
      }),
    )
    assert.strictEqual(url.searchParams.get('client_id'), 'oaiapp_issued_1')
    assert.isNull(url.searchParams.get('agent_name_hint'), 'reauthorization omits the name')
    assert.isNull(url.searchParams.get('id_token_hint'))
    assert.isNull(url.searchParams.get('login_hint'))
  })
})

describe('callback', () => {
  it.effect('a first registration callback with its issued client id is read', () =>
    Effect.gen(function* () {
      const answer = yield* PlanOAuth.readCallback({ pending: first, address: `${redirectUri}?code=code-1&state=state-a&client_id=oaiapp_issued_1` })
      assert.strictEqual(answer.code, 'code-1')
      assert.strictEqual(answer.clientId, 'oaiapp_issued_1')
    }),
  )

  it.effect('a state that is not the pending one is refused, and the same address with the right state is not', () =>
    Effect.gen(function* () {
      yield* refusedWith(
        PlanOAuth.readCallback({ pending: first, address: `${redirectUri}?code=code-1&state=other&client_id=oaiapp_issued_1` }),
        'wrong-callback',
      )
      const answer = yield* PlanOAuth.readCallback({ pending: first, address: `${redirectUri}?code=code-1&state=state-a&client_id=oaiapp_issued_1` })
      assert.strictEqual(answer.code, 'code-1')
    }),
  )

  it.effect('a first registration without an issued client id is incomplete', () =>
    Effect.gen(function* () {
      yield* refusedWith(PlanOAuth.readCallback({ pending: first, address: `${redirectUri}?code=code-1&state=state-a` }), 'incomplete-registration')
    }),
  )

  it.effect('a later callback that brings a different client id is refused; the same one or none uses the saved one', () =>
    Effect.gen(function* () {
      yield* refusedWith(
        PlanOAuth.readCallback({ pending: later, address: `${redirectUri}?code=code-1&state=state-a&client_id=oaiapp_other` }),
        'wrong-callback',
      )
      const same = yield* PlanOAuth.readCallback({ pending: later, address: `${redirectUri}?code=code-1&state=state-a&client_id=oaiapp_issued_1` })
      assert.strictEqual(same.clientId, 'oaiapp_issued_1')
      const none = yield* PlanOAuth.readCallback({ pending: later, address: `${redirectUri}?code=code-1&state=state-a` })
      assert.strictEqual(none.clientId, 'oaiapp_issued_1')
    }),
  )

  it.effect('a pasted address of another host or another path is refused; the exact address is not', () =>
    Effect.gen(function* () {
      yield* refusedWith(
        PlanOAuth.readCallback({ pending: first, address: `http://localhost:1455/auth/callback?code=code-1&state=state-a&client_id=oaiapp_issued_1` }),
        'wrong-callback',
      )
      yield* refusedWith(
        PlanOAuth.readCallback({
          pending: first,
          address: `${redirectUri.replace('/auth/callback', '/callback')}?code=code-1&state=state-a&client_id=oaiapp_issued_1`,
        }),
        'wrong-callback',
      )
      const exact = yield* PlanOAuth.readCallback({ pending: first, address: `${redirectUri}?code=code-1&state=state-a&client_id=oaiapp_issued_1` })
      assert.strictEqual(exact.code, 'code-1')
    }),
  )

  it.effect('an OAuth error in the callback with the pending state is a decline', () =>
    Effect.gen(function* () {
      yield* refusedWith(PlanOAuth.readCallback({ pending: first, address: `${redirectUri}?error=access_denied&state=state-a` }), 'declined')
    }),
  )

  it.effect('a callback without a code is refused', () =>
    Effect.gen(function* () {
      yield* refusedWith(PlanOAuth.readCallback({ pending: first, address: `${redirectUri}?state=state-a&client_id=oaiapp_issued_1` }), 'wrong-callback')
    }),
  )
})

describe('key set', () => {
  it.effect('a key set with one malformed key (its kid is a number) still verifies a token of the good key', () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const context = yield* Layer.buildWithScope(scope)(NodeHttpServer.layerTest)
      const fake = yield* startFakeChatGpt({ extraKeys: [{ kid: 1, kty: 'RSA' }] }).pipe(Effect.provideContext(context))
      const jwks = yield* PlanOAuth.fetchJwks(`${fake.base}/.well-known/jwks.json`)
      const token = yield* fake.sign({ ...claims(), iss: fake.base })
      const found = yield* verify(token, jwks, { issuer: fake.base })
      assert.strictEqual(found.sub, 'subject-1')
    }).pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped),
  )
})

describe('ID token', () => {
  it.effect('a good token with the right issuer, audience, nonce and key is accepted, identity is sub', () =>
    Effect.gen(function* () {
      const signer = yield* makeSigner
      const token = yield* signer.sign(claims())
      const found = yield* verify(token, signer.jwks)
      assert.strictEqual(found.sub, 'subject-1')
    }),
  )

  it.effect('a wrong nonce, audience or issuer is each refused as a bad identity', () =>
    Effect.gen(function* () {
      const signer = yield* makeSigner
      const token = yield* signer.sign(claims())
      yield* refusedWith(verify(token, signer.jwks, { nonce: 'other' }), 'bad-identity')
      yield* refusedWith(verify(token, signer.jwks, { audience: 'oaiapp_other' }), 'bad-identity')
      yield* refusedWith(verify(token, signer.jwks, { issuer: 'https://evil.example' }), 'bad-identity')
    }),
  )

  it.effect('a token for several clients, or one that names its client, is accepted only when it was issued to ours', () =>
    Effect.gen(function* () {
      const signer = yield* makeSigner
      const ours = claims().aud
      const several = [ours, 'oaiapp_other']
      const signed = (extra: { readonly aud?: ReadonlyArray<string>; readonly azp?: string }) => signer.sign({ ...claims(), ...extra })
      yield* refusedWith(verify(yield* signed({ aud: several }), signer.jwks), 'bad-identity')
      yield* refusedWith(verify(yield* signed({ aud: several, azp: 'oaiapp_other' }), signer.jwks), 'bad-identity')
      yield* refusedWith(verify(yield* signed({ azp: 'oaiapp_other' }), signer.jwks), 'bad-identity')
      assert.strictEqual((yield* verify(yield* signed({ aud: several, azp: ours }), signer.jwks)).sub, 'subject-1')
      assert.strictEqual((yield* verify(yield* signed({ azp: ours }), signer.jwks)).sub, 'subject-1')
    }),
  )

  it.effect('a token signed by another key is refused; the same token with its own key is not', () =>
    Effect.gen(function* () {
      const signer = yield* makeSigner
      const other = yield* makeSigner
      const token = yield* other.sign(claims())
      yield* refusedWith(verify(token, signer.jwks), 'bad-identity')
      const own = yield* signer.sign(claims())
      assert.strictEqual((yield* verify(own, signer.jwks)).sub, 'subject-1')
    }),
  )

  it.effect('alg none is refused, whatever the discovery document names', () =>
    Effect.gen(function* () {
      const signer = yield* makeSigner
      const signed = yield* signer.sign(claims(), { alg: 'none', typ: 'JWT' })
      const [header = '', payload = ''] = signed.split('.')
      yield* refusedWith(verify(`${header}.${payload}.`, signer.jwks, { algorithms: ['none', 'RS256'] }), 'bad-identity')
    }),
  )

  it.effect('an algorithm the discovery document does not name is refused', () =>
    Effect.gen(function* () {
      const signer = yield* makeSigner
      const token = yield* signer.sign(claims())
      yield* refusedWith(verify(token, signer.jwks, { algorithms: ['ES256'] }), 'bad-identity')
      assert.strictEqual((yield* verify(token, signer.jwks, { algorithms: ['RS256'] })).sub, 'subject-1')
    }),
  )

  it.effect('an expired token is refused, a live one is not', () =>
    Effect.gen(function* () {
      const signer = yield* makeSigner
      const expired = yield* signer.sign(claims({ exp: fakeNowSeconds - 600 }))
      yield* refusedWith(verify(expired, signer.jwks), 'bad-identity')
      const live = yield* signer.sign(claims({ exp: fakeNowSeconds + 60 }))
      assert.strictEqual((yield* verify(live, signer.jwks)).sub, 'subject-1')
    }),
  )

  it.effect('a token whose key id the set does not hold is refused', () =>
    Effect.gen(function* () {
      const signer = yield* makeSigner
      const token = yield* signer.sign(claims(), { alg: 'RS256', kid: 'unknown-kid', typ: 'JWT' })
      yield* refusedWith(verify(token, signer.jwks), 'bad-identity')
    }),
  )
})
