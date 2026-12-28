// The sign-in protocol's pure parts and its requests: the authorize address, the callback reader, the discovery document,
// the key set, the code exchange and the ID-token check. Nothing here keeps state; `sign-in.ts` owns the listener and the
// one pending sign-in. The protocol's functions are static members of `PlanOAuth`, the way `PlanWire` groups its readers.
import { Effect, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from 'effect/http'
import { notrecodeVersion } from '@notrecode/runtime-contracts/build-stamp'
import { PlanError, type PlanEndpoints, type PlanErrorReason, planResource, planScopes } from './shared.ts'

export interface AuthorizeInput {
  readonly base: string
  readonly clientId: string
  readonly hostId: string
  /** The name shown to the person; only a first registration sends it. */
  readonly agentName: string | undefined
  readonly redirectUri: string
  readonly state: string
  readonly nonce: string
  readonly challenge: string
}

export interface Pending {
  readonly state: string
  readonly redirectUri: string
  /** The saved client id of a later sign-in; `undefined` for a first registration. */
  readonly clientId: string | undefined
}

export interface CallbackAnswer {
  readonly code: string
  readonly clientId: string
}

/** One key of the set, as the ID-token check reads it: the fields WebCrypto needs to import an RSA public key, and no others. */
const JwkWire = Schema.Struct({
  kid: Schema.optionalKey(Schema.String),
  kty: Schema.optionalKey(Schema.String),
  n: Schema.optionalKey(Schema.String),
  e: Schema.optionalKey(Schema.String),
  alg: Schema.optionalKey(Schema.String),
  use: Schema.optionalKey(Schema.String),
  ext: Schema.optionalKey(Schema.Boolean),
  key_ops: Schema.optionalKey(Schema.Array(Schema.String)),
})
type JwkKey = typeof JwkWire.Type

export interface Jwks {
  readonly keys: ReadonlyArray<JwkKey>
}

export interface VerifyInput {
  readonly token: string
  readonly jwks: Jwks
  readonly issuer: string
  readonly audience: string
  readonly nonce: string
  /** The algorithms the discovery document names. */
  readonly algorithms: ReadonlyArray<string>
  /** Seconds since the epoch, from `Clock`. */
  readonly now: number
}

const refuse = (reason: PlanErrorReason, message: string, hint: string) => Effect.fail(new PlanError({ reason, message, hint }))

const wrongCallback = refuse(
  'wrong-callback',
  'This address does not answer the sign-in in progress.',
  'Use the address the sign-in gave you, or start the sign-in again.',
)

const badIdentity = (why: string) =>
  new PlanError({
    reason: 'bad-identity',
    message: `The ID token was refused: ${why}.`,
    hint: 'Start the sign-in again. Nothing was stored.',
  })

const decodeBase64UrlBytes = (part: string) => {
  const padded = part
    .replaceAll('-', '+')
    .replaceAll('_', '/')
    .padEnd(Math.ceil(part.length / 4) * 4, '=')
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0))
}

/** The kind of a failure only: an `Error`'s name, or `unknown` for anything else. Never its message. */
const failureKind = (error: unknown): string => (error instanceof Error ? error.name : 'unknown')

/** A JWT part is a JSON object: any other JSON value (an array, a number, `null`) is refused as not JSON. */
const JwtObject = Schema.Record(Schema.String, Schema.Unknown)
const JwtObjectJson = Schema.fromJsonString(JwtObject)

const jsonPart = (part: string): typeof JwtObject.Type | undefined => {
  try {
    const value = Option.getOrUndefined(Schema.decodeUnknownOption(JwtObjectJson)(new TextDecoder().decode(decodeBase64UrlBytes(part))))
    return value === undefined || Array.isArray(value) ? undefined : value
  } catch {
    // `atob` throws on bytes that are not base64url: the part is then not JSON either.
    return undefined
  }
}

const DiscoveryWire = Schema.Struct({
  issuer: Schema.String,
  token_endpoint: Schema.String,
  jwks_uri: Schema.String,
  revocation_endpoint: Schema.optionalKey(Schema.String),
  id_token_signing_alg_values_supported: Schema.Array(Schema.String),
})

/** The key set's entries are read one by one below, so a malformed entry never fails the whole set. */
const JwksWire = Schema.Struct({ keys: Schema.Array(Schema.Unknown) })

const TokenWire = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  id_token: Schema.NonEmptyString,
  expires_in: Schema.Int,
  scope: Schema.String,
})

/** Read on its own, so a refresh token is known also when the rest of the answer is not usable. */
const decodeGiven = Schema.decodeUnknownOption(Schema.Struct({ refresh_token: Schema.NonEmptyString }))

const ErrorWire = Schema.Struct({ error: Schema.String })

const unavailable = (what: string) =>
  new PlanError({
    reason: 'unavailable',
    message: `${what} did not answer usefully. Nothing was lost.`,
    hint: 'Try the sign-in again in a few minutes.',
  })

/** How long one step may take, the reading of its answer included, before it counts as unavailable. */
const stepTimeout = '30 seconds'

const inTime = (what: string) => Effect.timeoutOrElse({ duration: stepTimeout, orElse: () => Effect.fail(unavailable(what)) })

/**
 * One request to the sign-in service: our user agent, no tracing header, and no redirect followed (a redirect would resend
 * the bearer or the code and the verifier to an address nobody checked). Any network failure is `unavailable`.
 */
const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest, what: string) {
  const client = yield* HttpClient.HttpClient
  return yield* client
    .execute(
      request.pipe(HttpClientRequest.setHeader('user-agent', `notrecode/${notrecodeVersion}`), HttpClientRequest.setHeader('accept', 'application/json')),
    )
    .pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
      Effect.mapError(() => unavailable(what)),
    )
})

/** A 2xx answer passes; a redirect, 429 and 5xx are `unavailable`. */
const expectOk = (response: HttpClientResponse.HttpClientResponse, what: string) => {
  if (response.status >= 200 && response.status < 300) return Effect.void
  return Effect.fail(unavailable(`${what} (status ${response.status})`))
}

const jsonBody = <A, I, R>(response: HttpClientResponse.HttpClientResponse, schema: Schema.Codec<A, I, R>, what: string) =>
  response.json.pipe(
    Effect.flatMap(body => Schema.decodeUnknownEffect(schema)(body)),
    Effect.mapError(() => unavailable(`The answer of ${what}`)),
  )

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** The sign-in protocol: each function is one step of it, and `sign-in.ts` calls them in that order. */
export class PlanOAuth {
  /** The address the person opens. A first registration names the agent and the host; a later one sends neither. */
  static authorizeUrl(input: AuthorizeInput): string {
    const url = new URL(`${input.base}/api/accounts/authorize`)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', input.clientId)
    url.searchParams.set('redirect_uri', input.redirectUri)
    url.searchParams.set('scope', planScopes)
    url.searchParams.set('resource', planResource)
    url.searchParams.set('code_challenge', input.challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('state', input.state)
    url.searchParams.set('nonce', input.nonce)
    if (input.agentName !== undefined) {
      url.searchParams.set('agent_name_hint', input.agentName)
      url.searchParams.set('ext_agent_host_id', input.hostId)
    }
    return url.toString()
  }

  /** Reads the address the browser ended on (or the one pasted). Only the pending state's answer is taken. */
  static readCallback = Effect.fnUntraced(function* (input: { readonly pending: Pending; readonly address: string }) {
    const url = URL.parse(input.address)
    const expected = URL.parse(input.pending.redirectUri)
    if (url === null || expected === null || url.origin !== expected.origin || url.pathname !== expected.pathname) return yield* wrongCallback
    const params = url.searchParams
    if (params.get('state') !== input.pending.state) return yield* wrongCallback
    if (params.has('error')) return yield* refuse('declined', 'The sign-in was declined.', 'Start the sign-in again and approve it to connect the plan.')
    const code = params.get('code')
    if (code === null || code === '') return yield* wrongCallback
    const issued = params.get('client_id')
    if (input.pending.clientId === undefined) {
      if (issued === null || issued === '')
        return yield* refuse(
          'incomplete-registration',
          'OpenAI did not issue a client id for this installation.',
          'Start the sign-in again. If it keeps happening, sign in with the same ChatGPT account in a browser first.',
        )
      return { code, clientId: issued }
    }
    if (issued !== null && issued !== '' && issued !== input.pending.clientId) return yield* wrongCallback

    return { code, clientId: input.pending.clientId }
  })

  /** Checks the ID token: RS256 only, a key of the set by its id, then issuer, audience, expiry, nonce and identity. */
  static verifyIdToken = Effect.fnUntraced(function* (input: VerifyInput) {
    const parts = input.token.split('.')
    const [headerPart = '', payloadPart = '', signaturePart = ''] = parts
    if (parts.length !== 3) return yield* Effect.fail(badIdentity('it is not three parts'))
    const header = jsonPart(headerPart)
    const claims = jsonPart(payloadPart)
    if (header === undefined || claims === undefined) return yield* Effect.fail(badIdentity('it is not JSON'))
    const alg = header.alg
    if (alg === 'none') return yield* Effect.fail(badIdentity('the algorithm is none'))
    if (alg !== 'RS256' || !input.algorithms.includes('RS256') || typeof alg !== 'string' || !input.algorithms.includes(alg))
      return yield* Effect.fail(badIdentity('the algorithm is not RS256 as the discovery document names it'))
    const key = input.jwks.keys.find(candidate => candidate.kid === header.kid && candidate.kty === 'RSA')
    if (key === undefined) return yield* Effect.fail(badIdentity('no key of the set has its key id'))
    const { key_ops: operations, ...fields } = key
    const publicJwk: JsonWebKey = operations === undefined ? fields : { ...fields, key_ops: [...operations] }
    const verified = yield* Effect.tryPromise({
      try: async () => {
        const publicKey = await crypto.subtle.importKey('jwk', publicJwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
        return crypto.subtle.verify(
          'RSASSA-PKCS1-v1_5',
          publicKey,
          decodeBase64UrlBytes(signaturePart),
          new TextEncoder().encode(`${headerPart}.${payloadPart}`),
        )
      },
      // `PlanError` cannot hold a cause, and the error text can echo key or signature bytes: only the kind of failure (the
      // error's name, such as `OperationError`) reaches the message, never its text.
      catch: error => badIdentity(`the signature could not be checked (${failureKind(error)})`),
    })
    if (!verified) return yield* Effect.fail(badIdentity('the signature does not match the key'))
    if (claims.iss !== input.issuer) return yield* Effect.fail(badIdentity('the issuer is not the discovery issuer'))
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!audience.includes(input.audience)) return yield* Effect.fail(badIdentity('the audience is not this client'))
    // A token for several clients names the one it was issued to; ours alone is accepted.
    if ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== input.audience)
      return yield* Effect.fail(badIdentity('it was issued to another client'))
    if (typeof claims.exp !== 'number' || claims.exp <= input.now) return yield* Effect.fail(badIdentity('the token has expired'))
    if (claims.nonce !== input.nonce) return yield* Effect.fail(badIdentity('the nonce is not the pending sign-in'))
    if (typeof claims.sub !== 'string' || claims.sub === '') return yield* Effect.fail(badIdentity('it names no identity'))
    const email = typeof claims.email === 'string' ? claims.email : null

    return { sub: claims.sub, email }
  })

  /** Discovery names the token and key addresses: they must be on the origin of the sign-in address, or nothing is sent. */
  static discover = Effect.fn('sign-in discover')(function* (auth: string) {
    const response = yield* send(HttpClientRequest.get(`${auth}/.well-known/openid-configuration`), 'The sign-in service')
    yield* expectOk(response, 'The sign-in service')
    const wire = yield* jsonBody(response, DiscoveryWire, 'the sign-in service')
    const origin = URL.parse(auth)?.origin
    const named = [wire.token_endpoint, wire.jwks_uri, wire.revocation_endpoint].filter((address): address is string => address !== undefined)
    for (const address of named) {
      if (origin === undefined || URL.parse(address)?.origin !== origin)
        return yield* Effect.fail(
          new PlanError({
            reason: 'unsupported-host',
            message: 'The sign-in service named an address on another host. The sign-in stopped before it sent anything there.',
            hint: 'This version of NOTREcode does not know this sign-in address. Updating NOTREcode may help; the sign-in stopped before it sent anything.',
          }),
        )
    }

    return {
      issuer: wire.issuer,
      tokenEndpoint: wire.token_endpoint,
      jwksUri: wire.jwks_uri,
      revocationEndpoint: wire.revocation_endpoint,
      algorithms: wire.id_token_signing_alg_values_supported,
    }
  }, inTime('The sign-in service'))

  /** The key set. Each entry is read on its own: an entry that does not decode is skipped, and the others still verify. */
  static fetchJwks = Effect.fn('sign-in key set')(function* (uri: string) {
    const response = yield* send(HttpClientRequest.get(uri), 'The key set')
    yield* expectOk(response, 'The key set')
    const wire = yield* jsonBody(response, JwksWire, 'the key set')

    return { keys: wire.keys.flatMap(entry => Option.toArray(Schema.decodeUnknownOption(JwkWire)(entry))) }
  }, inTime('The key set'))

  /** The code exchange: the code, the verifier and the client id; no client secret and no scope. A redirect is never followed. */
  static exchangeCode = Effect.fn('sign-in code exchange')(function* (input: {
    readonly tokenEndpoint: string
    readonly clientId: string
    readonly redirectUri: string
    readonly code: string
    readonly verifier: string
    /** Told of the refresh token before the rest of the answer is read. */
    readonly given: (refresh: Redacted.Redacted<string>) => Effect.Effect<void>
  }) {
    const request = HttpClientRequest.post(input.tokenEndpoint).pipe(
      HttpClientRequest.bodyUrlParams({
        grant_type: 'authorization_code',
        client_id: input.clientId,
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.verifier,
      }),
    )
    const response = yield* send(request, 'The token request')
    if (response.status === 400 || response.status === 401) {
      const refusal = yield* response.json.pipe(
        Effect.map(body => Option.map(Schema.decodeUnknownOption(ErrorWire)(body), found => found.error).pipe(Option.getOrUndefined)),
        Effect.orElseSucceed(() => undefined),
      )
      if (refusal === 'invalid_client')
        return yield* Effect.fail(
          new PlanError({
            reason: 'invalid-client',
            message: 'OpenAI refused this installation as a client.',
            hint: 'Signing in again does not help. Use the sign-in from another account or contact the plugin maintainer.',
          }),
        )
      if (refusal === 'invalid_grant')
        return yield* Effect.fail(
          new PlanError({
            reason: 'no-sign-in',
            message: 'The sign-in code was used already or has expired.',
            hint: 'Start the sign-in again.',
          }),
        )
    }
    yield* expectOk(response, 'The token request')
    const body = yield* jsonBody(response, Schema.Unknown, 'the token request')
    const given = decodeGiven(body)
    if (Option.isSome(given)) yield* input.given(Redacted.make(given.value.refresh_token))

    return yield* Schema.decodeUnknownEffect(TokenWire)(body).pipe(Effect.mapError(() => unavailable('The answer of the token request')))
  }, inTime('The token request'))

  /** True for OpenAI's own addresses, and for loopback ones (tests only). Anything else is refused. */
  static endpointsAllowed(endpoints: PlanEndpoints): boolean {
    return [endpoints.auth, endpoints.api].every(address => {
      const url = URL.parse(address)
      if (url === null) return false
      if (url.origin === 'https://auth.openai.com' || url.origin === 'https://api.openai.com') return true
      return url.protocol === 'http:' && loopbackHosts.has(url.hostname)
    })
  }

  /** Whether this host may use the plan at all: never a Cloudflare Worker, and only OpenAI's own addresses or loopback. */
  static usableHere(
    endpoints: PlanEndpoints,
    // SAFETY: `navigator` exists only in some runtimes; the optional chain reads a string or undefined, and the `''` default covers both.
    userAgent = (globalThis as { readonly navigator?: { readonly userAgent?: string } }).navigator?.userAgent ?? '',
  ): boolean {
    return PlanOAuth.endpointsAllowed(endpoints) && !userAgent.includes('Cloudflare-Workers')
  }
}
