import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import type { Authenticate } from '@notrecode/transport'
import type { HttpMount, HttpMountContext, MountedApp } from '@notrecode/transport/http-mount'
import { Effect, type Layer, Option, Schema } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { mcpServersSignInComplete, mcpSignInCallbackPath, mcpSignInChannel, type McpSignInAnswer } from './contracts/servers.ts'
import { McpConfig } from './settings.ts'

const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

/** The tab the provider sent back: what happened in words, and a note to the page that started it when they share an origin. */
const callbackPage = (answer: typeof McpSignInAnswer.Type, status: number) => {
  const text = answer.failure === null ? `Signed in to ${answer.name}. You can close this tab.` : `The sign-in to ${answer.name} failed: ${answer.failure}`
  const note = JSON.stringify(answer).replaceAll('<', '\\u003c')
  return HttpServerResponse.text(
    `<!doctype html><meta charset="utf-8"><title>MCP sign-in</title><p data-mcp-signin-result="${answer.failure === null ? 'ok' : 'failed'}">${escapeHtml(text)}</p>` +
      `<script>try{const c=new BroadcastChannel(${JSON.stringify(mcpSignInChannel)});c.postMessage(${note});c.close()}catch{}</script>`,
    { status, contentType: 'text/html; charset=utf-8' },
  )
}

/** What the sign-in's own errors carry: the server they name (McpLoginFailed, McpServerNotFound), why, and the next step. */
const Named = Schema.Struct({ _tag: Schema.Literals(['McpLoginFailed', 'McpServerNotFound']), name: Schema.String })
const Described = Schema.Struct({ message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })

const failureOf = (error: unknown) => {
  const named = Schema.decodeUnknownOption(Named)(error)
  const described = Option.getOrElse(Schema.decodeUnknownOption(Described)(error), () => ({ message: undefined, hint: undefined }))
  const message = described.message === undefined || described.message === '' ? 'the server could not finish it' : described.message
  const hint = described.hint === undefined || described.hint === '' ? 'Press Sign in again.' : described.hint
  return { name: Option.isSome(named) ? named.value.name : 'the MCP server', failure: `${message}. ${hint}` }
}

/**
 * `GET <mount>/oauth/callback`: the provider's redirect after a person signed in from the web page. The browser carries
 * no bearer token here; the `state` mcp.servers.signIn answered is the proof, single-use and ten minutes long, and
 * mcp.servers.signInComplete runs as the installation's person, as the CLI's loopback listener runs it.
 */
const signInCallback = Effect.fn('mcp sign-in callback')(function* (kernel: KernelShape, participant: Participant) {
  const request = yield* HttpServerRequest.HttpServerRequest
  const url = new URL(request.url, 'http://localhost')
  const state = url.searchParams.get('state') ?? ''
  const refused = url.searchParams.get('error')
  if (refused !== null)
    return callbackPage(
      { state, name: 'the MCP server', failure: `the provider refused the sign-in (${refused}). Press Sign in again and approve the access it asks for.` },
      400,
    )
  const finished = yield* Effect.result(
    kernel
      .invoke(mcpServersSignInComplete, { state, code: url.searchParams.get('code') ?? '' })
      .pipe(withInvocation({ participant, scope: {}, correlationId: `mcp-sign-in-${state.slice(0, 8)}` })),
  )

  if (finished._tag === 'Success') return callbackPage({ state, name: finished.success.name, failure: null }, 200)
  return callbackPage({ state, ...failureOf(finished.failure) }, 400)
})

/**
 * The apps already built, per server (its `authenticate` layer) and per path: a config apply that keeps the path keeps
 * the app, so open MCP sessions survive it.
 */
const built = processState({ key: '@notrecode/mcp/http-mount#built', make: () => new WeakMap<Layer.Layer<Authenticate>, Map<string, MountedApp>>() })

/**
 * The Streamable HTTP endpoint at `http.path` (default the manifest's `/mcp`), authenticated by the server's own tokens.
 * On unless `http.enabled` is `false`: a `notre mcp serve` an agent CLI spawns forwards its client here. The MCP server
 * module is loaded only when the route is mounted.
 */
export const httpMount: HttpMount = Effect.fn('mcp http mount')(function* (context: HttpMountContext) {
  if (context.entry?.enabled === false) return undefined
  const decoded = Schema.decodeUnknownOption(McpConfig)(context.entry?.config ?? {})
  if (decoded._tag === 'None' || decoded.value.http?.enabled === false) return undefined
  const configured = decoded.value.http?.path
  const path: `/${string}` = configured === undefined || !configured.startsWith('/') ? context.prefix : `/${configured.slice(1)}`
  const apps = built.get(context.authenticate) ?? new Map<string, MountedApp>()
  built.set(context.authenticate, apps)
  const existing = apps.get(path)
  if (existing !== undefined) return { prefix: path, app: existing }
  const { makeHttpApp } = yield* Effect.promise(() => import('./server.ts'))
  const mcp = yield* makeHttpApp({ kernel: context.kernel, onBehalfOf: context.participant, path }).pipe(Effect.provide(context.authenticate), Effect.orDie)
  const app: MountedApp = Effect.flatMap(HttpServerRequest.HttpServerRequest, request =>
    request.method === 'GET' && new URL(request.url, 'http://localhost').pathname === mcpSignInCallbackPath
      ? signInCallback(context.kernel, context.participant)
      : mcp,
  )
  apps.set(path, app)

  return { prefix: path, app }
})
