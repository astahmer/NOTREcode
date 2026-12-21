import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { HttpMount } from '@notrecode/transport/http-mount'
import { Effect } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { chatBridgeEvents } from './contracts.ts'

/**
 * A platform's event deliveries are anonymous on the wire: the platform's own signature, checked by the adapter behind
 * `chatBridge.events`, is what authenticates them, so the route acts as a webhook, never as the installation.
 */
const eventsInvocation = { participant: { id: 'chat-bridge-events', kind: 'webhook' as const }, scope: {}, correlationId: 'chat-bridge-events' }

/** Slack caps an event payload well below this; one delivery is read whole because the signature covers the exact bytes. */
const maxBodyBytes = 1_048_576

/**
 * `POST <prefix><platform>` (M57, D140 PROPOSED): a chat platform that pushes its events over HTTP (Slack's Events API)
 * delivers them here; the bridge's adapter verifies and answers them. Off with the bridge: the entry disabled, or the
 * bridge not loaded, answers 404 with the repair.
 */
export const httpMount: HttpMount = context => {
  if (context.entry?.enabled !== true) return Effect.succeed(undefined)
  return Effect.succeed({
    prefix: context.prefix,
    app: Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (request.method !== 'POST') return HttpServerResponse.text('POST only', { status: 405 })
      const platform = decodeURIComponent((request.url.split('?')[0] ?? '').slice(context.prefix.length))
      if (!/^[a-z][a-z0-9-]{1,31}$/u.test(platform)) return HttpServerResponse.text(`POST ${context.prefix}<platform>`, { status: 404 })
      const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
      if (body.length > maxBodyBytes) return HttpServerResponse.text('the event is too large', { status: 413 })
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
