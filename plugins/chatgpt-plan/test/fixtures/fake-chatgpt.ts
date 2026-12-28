import { Effect, Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/**
 * A fake OpenAI on 127.0.0.1: discovery, JWKS, the authorize redirect, the token endpoint (with PKCE and a real RS256
 * ID token), revocation and refresh. The tokens it issues carry a marker so a test can search every output for them.
 * Nothing here talks to a real OpenAI address. The server comes from the `HttpServer` service: a test provides
 * `NodeHttpServer.layerTest` (a random port on 127.0.0.1) around `startFakeChatGpt`.
 */

export const accessMarker = 'FAKE-ACCESS-TOKEN-7d1f'
export const refreshMarker = 'FAKE-REFRESH-TOKEN-9b2c'
export const idMarker = 'FAKE-ID-TOKEN-4e8a'
/** The fixed time the fake signs with, in seconds; tests set `TestClock` to the same instant. */
export const fakeNowSeconds = 1_800_000_000
export const fakeSubject = 'fake-subject-1'

export interface Recorded {
  readonly method: string
  readonly path: string
  readonly query: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export type FakeIdToken = 'good' | 'wrong-nonce' | 'wrong-audience' | 'wrong-issuer' | 'expired' | 'missing'

export interface FakeOptions {
  /** False: the callback of a first registration carries no issued client id. */
  readonly issueClientId?: boolean
  /** The scope string the token endpoint grants; default the full plan set. */
  readonly grantedScopes?: string
  /** What `grant_type=refresh_token` answers: `ok` a new set, `unavailable` a 503, any other word a 400 with that error code. */
  readonly refresh?: string
  /** Status the revocation endpoint answers with. */
  readonly revokeStatus?: number
  /** The ID token the sign-in receives: `good`, or one the sign-in must refuse. */
  readonly idToken?: FakeIdToken
  /** When set, the token endpoint answers 307 to this address (an other server): a sign-in must not follow it. */
  readonly tokenRedirectTo?: string
  /** When set, discovery names the token and key addresses on this origin instead of the fake's own. */
  readonly foreignBase?: string
  /** When set, discovery names the revocation address on this origin instead of the fake's own. */
  readonly revocationBase?: string
  /** True: the code exchange answers 400 `invalid_grant`, as for a code that was used or has expired. */
  readonly codeRefused?: boolean
  /** The lifetime, in seconds, the code exchange names; default one hour. */
  readonly expiresIn?: number
  /** Run by the fake before it answers the code exchange: a test holds the answer here to interrupt a sign-in mid-answer. */
  readonly onCodeExchange?: Effect.Effect<void>
  /** Run by the fake before it answers a revocation: a test waits here for one, or holds its answer. */
  readonly onRevoke?: Effect.Effect<void>
  /** Keys published before the good one: a test puts a malformed key here to see the set still verifies. */
  readonly extraKeys?: ReadonlyArray<{ readonly kid: number; readonly kty: 'RSA' }>
}

/** The claims a test signs: the ones the sign-in reads, plus the marker the fake's own token carries. */
export interface JwtClaims {
  readonly iss?: string
  readonly aud?: string | ReadonlyArray<string>
  readonly sub?: string
  readonly iat?: number
  readonly exp?: number
  readonly nonce?: string
  readonly email?: string
  readonly marker?: string
}

/** The header a test signs with: the algorithm, the key id and the type. */
export interface JwtHeader {
  readonly alg?: string
  readonly kid?: string
  readonly typ?: string
}

export interface FakeChatGpt {
  readonly base: string
  readonly recorded: Array<Recorded>
  readonly options: Required<FakeOptions>
  /** A JWT signed like the fake's JWKS, for the ID-token tests. */
  readonly sign: (claims: JwtClaims, header?: JwtHeader) => Effect.Effect<string>
  readonly jwks: { readonly keys: ReadonlyArray<JsonWebKey & { readonly kid: string }> }
}

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')

const json = (value: JwtClaims | JwtHeader) => base64Url(new TextEncoder().encode(JSON.stringify(value)))

export const sha256Base64Url = async (text: string) => base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))

const keyPair = Effect.promise(() =>
  crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, [
    'sign',
    'verify',
  ]),
)

const kid = 'fake-kid-1'

/** A signer with the fake's key: the JWKS it publishes and a RS256 `sign` (the ID-token tests build bad tokens with it). */
export const makeSigner = Effect.gen(function* () {
  const pair = yield* keyPair
  const publicJwk = yield* Effect.promise(() => crypto.subtle.exportKey('jwk', pair.publicKey))
  const jwks = { keys: [{ ...publicJwk, kid, alg: 'RS256', use: 'sig' }] }
  const sign = (claims: JwtClaims, header: JwtHeader = { alg: 'RS256', kid, typ: 'JWT' }) =>
    Effect.promise(async () => {
      const signingInput = `${json(header)}.${json(claims)}`
      const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(signingInput))
      return `${signingInput}.${base64Url(new Uint8Array(signature))}`
    })

  return { jwks, sign }
})

/** The fake's server: the caller provides `HttpServer` (`NodeHttpServer.layerTest`); the fake lives while the scope does. */
export const startFakeChatGpt = (input: FakeOptions = {}): Effect.Effect<FakeChatGpt, unknown, HttpServer.HttpServer | Scope.Scope> =>
  Effect.gen(function* () {
    const options: Required<FakeOptions> = {
      issueClientId: input.issueClientId ?? true,
      grantedScopes: input.grantedScopes ?? 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke',
      refresh: input.refresh ?? 'ok',
      revokeStatus: input.revokeStatus ?? 200,
      idToken: input.idToken ?? 'good',
      tokenRedirectTo: input.tokenRedirectTo ?? '',
      foreignBase: input.foreignBase ?? '',
      revocationBase: input.revocationBase ?? '',
      codeRefused: input.codeRefused ?? false,
      expiresIn: input.expiresIn ?? 3600,
      onCodeExchange: input.onCodeExchange ?? Effect.void,
      onRevoke: input.onRevoke ?? Effect.void,
      extraKeys: input.extraKeys ?? [],
    }
    const pair = yield* keyPair
    const publicJwk = yield* Effect.promise(() => crypto.subtle.exportKey('jwk', pair.publicKey))
    const jwks = { keys: [{ ...publicJwk, kid, alg: 'RS256', use: 'sig' }] }
    const recorded: Array<Recorded> = []
    const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; nonce: string }>()
    const issued = { clients: 0, refreshes: 0 }
    const sign = (claims: JwtClaims, header: JwtHeader = { alg: 'RS256', kid, typ: 'JWT' }) =>
      Effect.promise(async () => {
        const signingInput = `${json(header)}.${json(claims)}`
        const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(signingInput))
        return `${signingInput}.${base64Url(new Uint8Array(signature))}`
      })
    const idTokenFor = (clientId: string, nonce: string, issuer: string) => {
      const claims = {
        iss: options.idToken === 'wrong-issuer' ? 'https://evil.example' : issuer,
        aud: options.idToken === 'wrong-audience' ? 'oaiapp_other' : clientId,
        sub: fakeSubject,
        iat: fakeNowSeconds,
        exp: options.idToken === 'expired' ? fakeNowSeconds - 600 : fakeNowSeconds + 3600,
        nonce: options.idToken === 'wrong-nonce' ? 'nonce-of-another-sign-in' : nonce,
        email: 'fixture@example.test',
        marker: idMarker,
      }
      return sign(claims)
    }

    const server = yield* HttpServer.HttpServer
    const base = HttpServer.formatAddress(server.address)

    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, base)
        const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
        const headers = { ...request.headers }
        recorded.push({ method: request.method, path: url.pathname, query: url.search, headers, body })

        if (url.pathname === '/.well-known/openid-configuration') {
          const named = options.foreignBase === '' ? base : options.foreignBase
          return HttpServerResponse.jsonUnsafe({
            issuer: base,
            authorization_endpoint: `${base}/api/accounts/authorize`,
            token_endpoint: `${named}/api/accounts/oauth/token`,
            jwks_uri: `${named}/.well-known/jwks.json`,
            revocation_endpoint: `${options.revocationBase === '' ? base : options.revocationBase}/api/accounts/oauth/revoke`,
            id_token_signing_alg_values_supported: ['RS256'],
          })
        }
        if (url.pathname === '/.well-known/jwks.json') return HttpServerResponse.jsonUnsafe({ keys: [...options.extraKeys, ...jwks.keys] })
        if (url.pathname === '/api/accounts/authorize') {
          const redirectUri = url.searchParams.get('redirect_uri') ?? ''
          const requested = url.searchParams.get('client_id') ?? ''
          const clientId = requested === 'dynamic_agent_client' ? `oaiapp_fake_${(issued.clients += 1)}` : requested
          const code = `code-${codes.size + 1}-${clientId}`
          codes.set(code, {
            clientId,
            redirectUri,
            challenge: url.searchParams.get('code_challenge') ?? '',
            nonce: url.searchParams.get('nonce') ?? '',
          })
          const target = new URL(redirectUri)
          target.searchParams.set('code', code)
          target.searchParams.set('state', url.searchParams.get('state') ?? '')
          target.searchParams.set('scope', options.grantedScopes)
          if (options.issueClientId || requested !== 'dynamic_agent_client') target.searchParams.set('client_id', clientId)
          return HttpServerResponse.empty({ status: 302, headers: { location: target.toString() } })
        }
        if (url.pathname === '/api/accounts/oauth/token') {
          if (options.tokenRedirectTo !== '') return HttpServerResponse.empty({ status: 307, headers: { location: options.tokenRedirectTo } })
          const form = new URLSearchParams(body)
          if (form.get('grant_type') === 'refresh_token') {
            issued.refreshes += 1
            if (options.refresh === 'unavailable') return HttpServerResponse.jsonUnsafe({ detail: 'temporarily unavailable' }, { status: 503 })
            if (options.refresh !== 'ok') return HttpServerResponse.jsonUnsafe({ error: options.refresh }, { status: 400 })
            const clientId = form.get('client_id') ?? ''
            return HttpServerResponse.jsonUnsafe({
              access_token: `${accessMarker}-${issued.refreshes}`,
              refresh_token: `${refreshMarker}-${issued.refreshes}`,
              id_token: yield* idTokenFor(clientId, 'refresh', base),
              token_type: 'Bearer',
              expires_in: 3600,
              scope: options.grantedScopes,
            })
          }
          yield* options.onCodeExchange
          if (options.codeRefused) return HttpServerResponse.jsonUnsafe({ error: 'invalid_grant' }, { status: 400 })
          const stored = codes.get(form.get('code') ?? '')
          if (stored === undefined) return HttpServerResponse.jsonUnsafe({ error: 'invalid_grant' }, { status: 400 })
          codes.delete(form.get('code') ?? '')
          if ((yield* Effect.promise(() => sha256Base64Url(form.get('code_verifier') ?? ''))) !== stored.challenge)
            return HttpServerResponse.jsonUnsafe({ error: 'invalid_grant', error_description: 'pkce' }, { status: 400 })
          return HttpServerResponse.jsonUnsafe({
            access_token: `${accessMarker}-1`,
            refresh_token: `${refreshMarker}-1`,
            ...(options.idToken === 'missing' ? {} : { id_token: yield* idTokenFor(stored.clientId, stored.nonce, base) }),
            token_type: 'Bearer',
            expires_in: options.expiresIn,
            scope: options.grantedScopes,
          })
        }
        if (url.pathname === '/api/accounts/oauth/revoke') {
          yield* options.onRevoke
          return HttpServerResponse.empty({ status: options.revokeStatus })
        }

        return HttpServerResponse.empty({ status: 404 })
      }),
    )

    return { base, recorded, options, sign, jwks }
  })
