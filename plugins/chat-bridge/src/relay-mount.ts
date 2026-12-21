import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { HttpMount } from '@notrecode/transport/http-mount'
import { ByteSize, Effect, Option, Schema } from 'effect'
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { chatBridgeRelay } from './contracts.ts'

/**
 * Another NOTREcode server is anonymous to this one's own tokens: the relay token it presents, checked by the adapter
 * behind `chatBridge.relay` the way the Cloudflare Worker checks it, is what admits it. The route acts as that server,
 * never as the installation.
 */
const relayInvocation = { participant: { id: 'chat-bridge-relay', kind: 'webhook' as const }, scope: {}, correlationId: 'chat-bridge-relay' }

/** A watch list of a few hundred places, or an answer, is a few KiB; anything far past this is not a relay request. */
const maxBody = ByteSize.bytes(262_144)

/** The settings the route reads from `plugins.builtin.chat-bridge.config`; anything unreadable is the lock path's default. */
const decodeSettings = Schema.decodeUnknownOption(
  Schema.Struct({
    platform: Schema.optionalKey(Schema.String),
    transport: Schema.optionalKey(Schema.String),
    routing: Schema.optionalKey(Schema.String),
  }),
)

/**
 * `/chat-bridge/relay/...` (M60, D146 PROPOSED): the relay protocol of the Cloudflare chat-bridge Worker, served by the
 * server that holds the bot's Discord Gateway for several servers. Only a Discord bridge with `transport: gateway` and
 * `routing: routed` serves it; every other installation serves nothing here, exactly as before M60.
 */
export const httpMount: HttpMount = context => {
  if (context.entry?.enabled !== true) return Effect.succeed(undefined)
  const settings = Option.getOrUndefined(decodeSettings(context.entry.config ?? {})) ?? {}
  if ((settings.platform ?? 'discord') !== 'discord' || (settings.transport ?? 'gateway') !== 'gateway' || settings.routing !== 'routed')
    return Effect.succeed(undefined)
  return Effect.succeed({
    prefix: context.prefix,
    app: Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = new URL(request.url, 'http://relay.local')
      const path = url.pathname.slice(context.prefix.length)
      // The prefix has no trailing slash, so `/chat-bridge/relayed` would match it: only `/relay...` paths are the relay's.
      if (path !== '' && !path.startsWith('/')) return HttpServerResponse.text('not found', { status: 404 })
      const read = yield* request.text.pipe(Effect.provideService(HttpIncomingMessage.MaxBodySize, maxBody), Effect.result)
      if (read._tag === 'Failure') return HttpServerResponse.text('the relay request could not be read', { status: 400 })
      const query: Record<string, string> = {}
      for (const [name, value] of url.searchParams) query[name] = value
      const authorization = request.headers.authorization
      return yield* context.kernel
        .invoke(chatBridgeRelay, {
          method: request.method,
          path,
          query,
          ...(typeof authorization === 'string' ? { authorization } : {}),
          body: read.success,
        })
        .pipe(
          Effect.map(answer =>
            answer.contentType === 'application/json'
              ? HttpServerResponse.text(answer.body, { status: answer.status, contentType: 'application/json' })
              : HttpServerResponse.text(answer.body, { status: answer.status }),
          ),
          Effect.catch(error =>
            Effect.succeed(
              error._tag === 'ResolutionError'
                ? HttpServerResponse.text('the chat bridge is not loaded; enable plugins.builtin.chat-bridge', { status: 404 })
                : HttpServerResponse.text(`relay request failed: ${error._tag}`, { status: 500 }),
            ),
          ),
          Effect.provideService(CurrentInvocation, relayInvocation),
          Effect.withSpan('chat-bridge relay request', { attributes: { path } }),
        )
    }),
  })
}
