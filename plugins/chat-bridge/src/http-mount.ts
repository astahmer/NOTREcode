import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { HttpMount } from '@notrecode/transport/http-mount'
import { ByteSize, Effect, Option, Schema } from 'effect'
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { chatBridgeEvents } from './contracts.ts'

/**
 * A platform's event deliveries are anonymous on the wire: the platform's own signature, checked by the adapter behind
 * `chatBridge.events`, is what authenticates them, so the route acts as a webhook, never as the installation.
 */
const eventsInvocation = { participant: { id: 'chat-bridge-events', kind: 'webhook' as const }, scope: {}, correlationId: 'chat-bridge-events' }

/**
 * Slack caps an event payload well below this; one delivery is read whole because the signature covers the exact bytes.
 * The limit holds while reading, so an anonymous sender cannot make the server hold an endless body before the check.
 */
const maxBody = ByteSize.bytes(1_048_576)

/**
 * The platforms that push their events to this server over HTTP. Discord is read over its Gateway or the relay, so an
 * installation bridging it serves no anonymous route at all, exactly as before M57.
 */
const pushPlatforms: ReadonlySet<string> = new Set(['slack'])

/**
 * The settings the route reads from `plugins.builtin.chat-bridge.config`: the platform, or the platforms bridged
 * together (M59), which win. Anything unreadable is Discord's default.
 */
const decodePlatform = Schema.decodeUnknownOption(
  Schema.Struct({ platform: Schema.optionalKey(Schema.String), platforms: Schema.optionalKey(Schema.Array(Schema.String)) }),
)

/** The platform named in the path, or undefined when the path is not one (a malformed escape included). */
const platformIn = (path: string) => {
  try {
    const platform = decodeURIComponent(path)
    return /^[a-z][a-z0-9-]{1,31}$/u.test(platform) ? platform : undefined
  } catch {
    return undefined
  }
}

/**
 * `POST <prefix><platform>` (M57, D140 PROPOSED): a chat platform that pushes its events over HTTP (Slack's Events API)
 * delivers them here, and its buttons and slash commands too (M59); the bridge's adapter verifies and answers them.
 * Served only while the bridge is on and one of its platforms pushes events; a bridge that is not loaded answers 404
 * with the repair.
 */
export const httpMount: HttpMount = context => {
  if (context.entry?.enabled !== true) return Effect.succeed(undefined)
  const config = Option.getOrUndefined(decodePlatform(context.entry.config ?? {}))
  const configured = config?.platforms ?? [config?.platform ?? 'discord']
  if (!configured.some(platform => pushPlatforms.has(platform))) return Effect.succeed(undefined)
  return Effect.succeed({
    prefix: context.prefix,
    app: Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (request.method !== 'POST') return HttpServerResponse.text('POST only', { status: 405 })
      const platform = platformIn((request.url.split('?')[0] ?? '').slice(context.prefix.length))
      if (platform === undefined) return HttpServerResponse.text(`POST ${context.prefix}<platform>`, { status: 404 })
      const read = yield* request.text.pipe(Effect.provideService(HttpIncomingMessage.MaxBodySize, maxBody), Effect.result)
      if (read._tag === 'Failure')
        return read.failure.reason._tag === 'RequestParseError' && read.failure.reason.reason === 'BodyTooLarge'
          ? HttpServerResponse.text('the event is too large', { status: 413 })
          : HttpServerResponse.text('the event could not be read', { status: 400 })
      const body = read.success
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[name] = value
      return yield* context.kernel.invoke(chatBridgeEvents, { platform, headers, body }).pipe(
        Effect.map(answer =>
          answer.contentType === 'application/json'
            ? HttpServerResponse.text(answer.body, { status: answer.status, contentType: 'application/json' })
            : HttpServerResponse.text(answer.body, { status: answer.status }),
        ),
        Effect.catch(error =>
          Effect.succeed(
            error._tag === 'ResolutionError'
              ? HttpServerResponse.text('the chat bridge is not loaded; enable plugins.builtin.chat-bridge', { status: 404 })
              : HttpServerResponse.text(`delivery failed: ${error._tag}`, { status: 500 }),
          ),
        ),
        Effect.provideService(CurrentInvocation, eventsInvocation),
        Effect.withSpan('chat-bridge events deliver', { attributes: { platform } }),
      )
    }),
  })
}
