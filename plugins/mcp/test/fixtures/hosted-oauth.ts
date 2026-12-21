import { makeKernel } from '@notrecode/kernel/kernel'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { layerStaticTokens, makeNodeHttpServer } from '@notrecode/transport'
import { assert } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { makeHttpApp, mcpPlugin } from '../../src/index.ts'
import { notesPlugin } from './notes.ts'

/** The upstream endpoint's own credential: the provider below lets a request through only with a token it issued. */
const upstreamToken = 'upstream-token'

/** What the provider saw, and which access tokens it accepts right now. */
export interface Provider {
  valid: Set<string>
  challenge: string | undefined
  refreshes: number
}

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')

const s256 = (verifier: string) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
    digest => base64Url(new Uint8Array(digest)),
  )

/**
 * A remote MCP server behind OAuth, as a hosted one runs it: protected-resource and authorization-server metadata,
 * dynamic registration, an authorize step that answers the browser's redirect as text (the test is the browser) or, with
 * `redirect`, sends a real browser there as a provider does after its consent screen, a token
 * endpoint that checks the PKCE verifier and rotates refresh tokens, and `/mcp`, which answers 401 with the metadata URL
 * to anything without a token it issued and forwards the rest to a real notrecode MCP endpoint.
 */
export const hostedServer = (options: { readonly redirect?: boolean } = {}) =>
  Effect.gen(function* () {
    const provider: Provider = { valid: new Set(), challenge: undefined, refreshes: 0 }
    // The provider's own installation, apart from the one under test.
    const upstreamKernel = yield* makeKernel([mcpPlugin(), notesPlugin]).pipe(
      Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), layerEnvSecrets())),
    )
    const app = yield* makeHttpApp({ kernel: upstreamKernel, onBehalfOf: { id: 'owner', kind: 'human' }, path: '/mcp' }).pipe(
      Effect.provide(layerStaticTokens(new Map([[upstreamToken, { participant: { id: 'remote-owner', kind: 'human' as const }, scope: {} }]]))),
    )
    const upstream = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* upstream.serve(app)
    const upstreamUrl = `${HttpServer.formatAddress(upstream.address)}/mcp`
    const front = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    const base = HttpServer.formatAddress(front.address)
    const issue = (access: string, refresh: string) => {
      provider.valid = new Set([access])
      return HttpServerResponse.jsonUnsafe({ access_token: access, token_type: 'Bearer', refresh_token: refresh, expires_in: 3600 })
    }
    yield* front.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, base)
        if (url.pathname.startsWith('/.well-known/oauth-protected-resource'))
          return HttpServerResponse.jsonUnsafe({ resource: `${base}/mcp`, authorization_servers: [base] })
        if (url.pathname === '/.well-known/oauth-authorization-server')
          return HttpServerResponse.jsonUnsafe({
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
          })
        if (url.pathname === '/register') return HttpServerResponse.jsonUnsafe({ client_id: 'notrecode-client' })
        if (url.pathname === '/authorize') {
          assert.strictEqual(url.searchParams.get('code_challenge_method'), 'S256')
          assert.strictEqual(url.searchParams.get('client_id'), 'notrecode-client')
          provider.challenge = url.searchParams.get('code_challenge') ?? undefined
          const back = `${url.searchParams.get('redirect_uri')}?code=code-1&state=${url.searchParams.get('state')}`
          return options.redirect === true ? HttpServerResponse.redirect(back, { status: 302 }) : HttpServerResponse.text(back)
        }
        if (url.pathname === '/token') {
          const form = new URLSearchParams(yield* request.text)
          if (form.get('grant_type') === 'authorization_code') {
            const proved = form.get('code') === 'code-1' && (yield* s256(form.get('code_verifier') ?? '')) === provider.challenge
            return proved ? issue('access-1', 'refresh-1') : HttpServerResponse.jsonUnsafe({ error: 'invalid_grant' }, { status: 400 })
          }
          if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'refresh-1') {
            provider.refreshes += 1
            return issue('access-2', 'refresh-2')
          }
          return HttpServerResponse.jsonUnsafe({ error: 'invalid_grant' }, { status: 400 })
        }
        if (request.method !== 'POST') return HttpServerResponse.empty({ status: 405 })
        const bearer = request.headers['authorization']?.replace(/^Bearer /u, '')
        if (bearer === undefined || !provider.valid.has(bearer))
          return HttpServerResponse.empty({
            status: 401,
            headers: { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` },
          })
        const client = yield* HttpClient.HttpClient
        const session = request.headers['mcp-session-id']
        const forward = HttpClientRequest.post(upstreamUrl).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${upstreamToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': request.headers['mcp-protocol-version'] ?? '2025-11-25',
          }),
          HttpClientRequest.bodyText(yield* request.text, 'application/json'),
        )
        const forwarded = yield* client
          .execute(session === undefined ? forward : HttpClientRequest.setHeader('mcp-session-id', session)(forward))
          .pipe(Effect.scoped)
        const response = HttpServerResponse.text(yield* forwarded.text, {
          status: forwarded.status,
          headers: { 'content-type': forwarded.headers['content-type'] ?? 'application/json' },
        })

        const issued = forwarded.headers['mcp-session-id']
        return issued === undefined ? response : HttpServerResponse.setHeader('mcp-session-id', issued)(response)
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    )

    return { provider, url: `${base}/mcp` }
  })
