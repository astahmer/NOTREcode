import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, Redacted } from 'effect'
import { HttpClient } from 'effect/http'
import { makeWorkService } from '../src/client.ts'

/**
 * The client on its own: a connection that holds nothing has an end, and the token it holds is never in what it says.
 * The service behind it is the system test's; here there is no service at all.
 */

/** A client that never answers, as a connection that hangs does. */
const silent = HttpClient.make(() => Effect.never)

const invented = 'https://work.example.com/workspaces/invented'

describe('the work service client', () => {
  it.live(
    'gives up on a connection that holds nothing, so a caller is never left waiting',
    () =>
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis
        const failed = yield* makeWorkService({ url: invented, timeout: '50 millis' }).pipe(
          Effect.flatMap(service => service.list()),
          Effect.flip,
        )
        const took = (yield* Clock.currentTimeMillis) - started

        assert.strictEqual(failed.status, undefined, 'no answer came, so the command may or may not have run')
        assert.isBelow(took, 10_000, 'it ended on its own timeout, not when the test did')
      }).pipe(Effect.provideService(HttpClient.HttpClient, silent)),
    20_000,
  )

  it.live(
    'says nothing of the token it holds, in its own shape or in what it says on a failure',
    () =>
      Effect.gen(function* () {
        const token = 'synth-token-9f5a2c'
        const service = yield* makeWorkService({ url: invented, token: Redacted.make(token), timeout: '50 millis' })
        const failed = yield* service.list().pipe(Effect.flip)

        assert.isFalse(JSON.stringify(service).includes(token), 'the service object carries the token closed')
        assert.isFalse(`${failed.message} ${failed.hint}`.includes(token), 'and a failure says nothing of it')
        assert.isTrue(failed.message.includes(invented), 'it names where it failed instead')
      }).pipe(Effect.provideService(HttpClient.HttpClient, silent)),
    20_000,
  )

  it.effect('talks to https addresses only, and to plain http on this computer', () =>
    Effect.gen(function* () {
      const asked: string[] = []
      const counting = HttpClient.make(request =>
        Effect.andThen(
          Effect.sync(() => asked.push(request.url)),
          Effect.die('asked'),
        ),
      )
      const opened = (url: string) =>
        makeWorkService({ url, token: Redacted.make('synth-token-9f5a2c') }).pipe(
          Effect.match({ onSuccess: () => 'opened', onFailure: failed => failed.message }),
          Effect.provideService(HttpClient.HttpClient, counting),
        )
      const refusal = 'The address of a work service starts with https://.'
      for (const url of [
        'http://work.example.com/workspaces/invented',
        'http://localhost.example.com/workspaces/invented',
        'http://localhost@work.example.com/workspaces/invented',
        'ftp://localhost/workspaces/invented',
        'work.example.com/workspaces/invented',
      ])
        assert.strictEqual(yield* opened(url), refusal, url)
      for (const url of [
        invented,
        'http://localhost:8787/workspaces/invented',
        'http://127.0.0.1:8787/workspaces/invented',
        'http://[::1]:8787/workspaces/invented',
      ])
        assert.strictEqual(yield* opened(url), 'opened', url)
      assert.deepStrictEqual(asked, [], 'an address is judged before anything is sent')
    }),
  )
})
