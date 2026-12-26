import { HealthProof } from '@notrecode/transport/health'
import { Effect } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'

/** `app` behind the `/health` a running `notre serve` answers: it proves `password`, the one its record names. */
export const withHealth = <E, R>(password: string, app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.url.split('?')[0] !== '/health') return yield* app
    const proof = yield* HealthProof.answer(password, request.url)

    return HttpServerResponse.jsonUnsafe(proof === undefined ? { status: 'ok' } : { status: 'ok', proof })
  })
