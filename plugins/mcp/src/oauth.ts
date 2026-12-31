import { Effect, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from 'effect/http'
import { McpLoginFailed } from './contracts/servers.ts'

/**
 * OAuth for remote MCP servers, as the MCP authorization spec lays it out and Claude Code, Codex and OpenCode run it:
 * protected-resource metadata (RFC 9728) names the authorization server, its metadata (RFC 8414) the endpoints, dynamic
 * client registration (RFC 7591) a client id when none was given, and the code comes back through PKCE (S256).
 */

const ProtectedResource = Schema.Struct({
  resource: Schema.optionalKey(Schema.String),
  authorization_servers: Schema.optionalKey(Schema.Array(Schema.String)),
})

const AuthorizationServer = Schema.Struct({
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optionalKey(Schema.String),
})

const Registration = Schema.Struct({ client_id: Schema.String })

const Tokens = Schema.Struct({ access_token: Schema.String, refresh_token: Schema.optionalKey(Schema.String) })
export type Tokens = typeof Tokens.Type

/** What the token endpoint needs again after the browser step, and on every refresh. Holds no secret. */
export interface Client {
  readonly clientId: string
  readonly tokenEndpoint: string
  readonly resource: string
}

/** A sign-in waiting for the browser: the PKCE verifier stays here, never in a URL. */
export interface Pending extends Client {
  readonly name: string
  readonly verifier: string
  readonly redirectUri: string
}

const loginFailed = (name: string, message: string) =>
  new McpLoginFailed({
    name,
    message,
    hint: `Check the server URL with \`notre mcp servers config --name ${name}\`; a provider that does not register clients itself needs \`notre mcp sign-in ${name} --client-id <id>\`.`,
  })

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')

const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)))

const challengeOf = (verifier: string) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
    digest => base64Url(new Uint8Array(digest)),
  )

/** `resource_metadata="…"` in a 401's `WWW-Authenticate`. */
const resourceMetadataOf = (header: string | undefined) => Option.fromNullishOr(/resource_metadata="([^"]+)"/u.exec(header ?? '')?.[1])

/** The well-known document under `url`'s origin, with the path after it (RFC 8414 §3.1, RFC 9728 §3.1). */
const wellKnown = (url: string, document: string) => {
  const parsed = new URL(url)
  const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/u, '')
  return [`${parsed.origin}/.well-known/${document}${path}`, `${parsed.origin}/.well-known/${document}`]
}

/** A 2xx answer whose JSON `schema` decodes; anything else is no document. */
const decodeFrom =
  <A>(schema: Schema.Decoder<A>) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    response.status >= 200 && response.status < 300
      ? Effect.option(Effect.flatMap(response.json, Schema.decodeUnknownEffect(schema)))
      : Effect.succeed(Option.none<A>())

const documentAt = <A>(request: Effect.Effect<HttpClientResponse.HttpClientResponse, unknown>, schema: Schema.Decoder<A>) =>
  request.pipe(
    Effect.flatMap(decodeFrom(schema)),
    Effect.orElseSucceed(() => Option.none<A>()),
  )

/** The first of `urls` that answers a document `schema` decodes. */
const firstDocument = Effect.fn('mcp oauth metadata')(function* <A>(urls: ReadonlyArray<string>, schema: Schema.Decoder<A>) {
  const client = yield* HttpClient.HttpClient
  for (const url of urls) {
    const found = yield* documentAt(client.get(url, { acceptJson: true }), schema)
    if (Option.isSome(found)) return found
  }

  return Option.none<A>()
})

/** The resource-metadata URL a server names when it refuses an unauthenticated `initialize`. */
const probe = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({ accept: 'application/json, text/event-stream' }),
      HttpClientRequest.bodyJsonUnsafe({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    )
    const response = yield* client.execute(request)

    return response.status === 401 ? resourceMetadataOf(response.headers['www-authenticate']) : Option.none<string>()
  }).pipe(Effect.orElseSucceed(() => Option.none<string>()))

const discover = Effect.fn('mcp oauth discover')(function* (name: string, url: string) {
  const named = yield* probe(url)
  const resource = yield* firstDocument([...Option.toArray(named), ...wellKnown(url, 'oauth-protected-resource')], ProtectedResource)
  const issuer = Option.flatMap(resource, document => Option.fromNullishOr(document.authorization_servers?.[0])).pipe(
    Option.getOrElse(() => new URL(url).origin),
  )
  const server = yield* firstDocument([...wellKnown(issuer, 'oauth-authorization-server'), ...wellKnown(issuer, 'openid-configuration')], AuthorizationServer)
  if (Option.isNone(server)) return yield* loginFailed(name, `${url} names no OAuth authorization server notrecode could read (tried ${issuer})`)

  return {
    server: server.value,
    resource: Option.flatMap(resource, document => Option.fromNullishOr(document.resource)).pipe(Option.getOrElse(() => url)),
  }
})

const register = Effect.fn('mcp oauth register')(function* (name: string, endpoint: string | undefined, redirectUri: string) {
  if (endpoint === undefined) return yield* loginFailed(name, `the authorization server of ${name} does not register clients itself`)
  const client = yield* HttpClient.HttpClient
  const request = HttpClientRequest.post(endpoint).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.bodyJsonUnsafe({
      client_name: 'notrecode',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  )
  const registered = yield* documentAt(client.execute(request), Registration)
  if (Option.isNone(registered)) return yield* loginFailed(name, `the authorization server of ${name} refused to register notrecode as a client`)

  return registered.value.client_id
})

/** Discovers the server's provider, registers when no client id was given, and answers the URL to open with a fresh state. */
const startLogin = (input: { readonly name: string; readonly url: string; readonly redirectUri: string; readonly clientId?: string | undefined }) =>
  Effect.gen(function* () {
    const found = yield* discover(input.name, input.url)
    const clientId = input.clientId ?? (yield* register(input.name, found.server.registration_endpoint, input.redirectUri))
    const verifier = randomToken()
    const state = randomToken()
    const authorization = new URL(found.server.authorization_endpoint)
    const params = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: input.redirectUri,
      state,
      code_challenge: yield* challengeOf(verifier),
      code_challenge_method: 'S256',
      resource: found.resource,
    }

    for (const [key, value] of Object.entries(params)) authorization.searchParams.set(key, value)
    const pending: Pending = {
      name: input.name,
      verifier,
      redirectUri: input.redirectUri,
      clientId,
      tokenEndpoint: found.server.token_endpoint,
      resource: found.resource,
    }
    return { authorizationUrl: authorization.toString(), state, pending }
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.withSpan('mcp oauth start', { attributes: { server: input.name } }))

const tokenRequest = (name: string, client: Client, grant: Record<string, string>) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(client.tokenEndpoint).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.bodyUrlParams({ ...grant, client_id: client.clientId, resource: client.resource }),
    )
    const tokens = yield* documentAt(http.execute(request), Tokens)
    if (Option.isNone(tokens)) return yield* loginFailed(name, `the token endpoint of ${name} refused the ${grant['grant_type'] ?? 'token'} request`)

    return tokens.value
  }).pipe(Effect.provide(FetchHttpClient.layer))

/** The browser's code for tokens; the verifier proves this is the client that started the sign-in. */
const exchangeCode = (pending: Pending, code: string) =>
  tokenRequest(pending.name, pending, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirectUri,
    code_verifier: pending.verifier,
  }).pipe(Effect.withSpan('mcp oauth exchange', { attributes: { server: pending.name } }))

const refreshTokens = (name: string, client: Client, refreshToken: string) =>
  tokenRequest(name, client, { grant_type: 'refresh_token', refresh_token: refreshToken }).pipe(
    Effect.withSpan('mcp oauth refresh', { attributes: { server: name } }),
  )

/** The three steps of a sign-in: start it, finish it with the browser's code, and refresh what it stored. */
export class McpOAuth {
  static readonly start = startLogin
  static readonly exchange = exchangeCode
  static readonly refresh = refreshTokens
}
