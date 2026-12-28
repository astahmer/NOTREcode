import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { Context, Effect, Layer, Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/**
 * A fake ChatGPT plan route on 127.0.0.1 for the turn and the model list: `GET /v1/models` and `POST /v1/responses`.
 * It records every request it receives (method, path, headers, raw body) and answers with what `reply` says for that
 * request. Nothing here talks to a real OpenAI address. Each call builds its own server on its own random port, closed
 * with the scope: two fakes in one test never share a handler (`startTokenServer` in `vault.ts` does the same).
 */

export interface FakeTurn {
  /** The position of the request in the recording, from 0. */
  readonly index: number
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  /** The raw body as it arrived: a test reads exactly what the fake received, not what the provider meant to send. */
  readonly bodyText: string
}

export interface FakeReply {
  readonly status?: number
  readonly contentType?: string
  /** Extra response headers, e.g. `location` for a redirect. */
  readonly headers?: Readonly<Record<string, string>>
  readonly body: string
}

/** Server-sent events in the shape the Responses API streams them: an `event:` line and a JSON `data:` line per event. */
export const sseOf = <E extends { readonly type: string }>(events: ReadonlyArray<E>): string =>
  events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

export interface FakeResponses {
  readonly base: string
  readonly recorded: Array<FakeTurn>
}

export const startFakeResponses = (reply: (turn: FakeTurn) => FakeReply): Effect.Effect<FakeResponses, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    const recorded: Array<FakeTurn> = []
    const scope = yield* Effect.scope
    const server = Context.get(yield* Layer.buildWithScope(scope)(NodeHttpServer.layerTest), HttpServer.HttpServer)
    const base = HttpServer.formatAddress(server.address)

    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, base)
        const bodyText = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
        const turn: FakeTurn = {
          index: recorded.length,
          method: request.method,
          path: url.pathname,
          headers: { ...request.headers },
          bodyText,
        }
        recorded.push(turn)
        const answer = reply(turn)

        return HttpServerResponse.text(answer.body, {
          status: answer.status ?? 200,
          contentType: answer.contentType ?? 'text/event-stream',
          headers: answer.headers,
        })
      }),
    )

    return { base, recorded }
  })
