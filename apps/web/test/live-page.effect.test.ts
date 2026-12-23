import { assert, describe, it } from '@effect/vitest'
import { makeNodeHttpServer } from '@notrecode/transport'
import { desktop, press, seeText } from '@notrecode/web-testing'
import { Effect } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { LiveSession, LiveSessionLayer } from './fixtures/live-app.ts'

/** The app itself in the harness: the server `dev.ts` boots and the page `entry.ts` mounts, on one real connection. */
describe('web: the page drawn in the test process', () => {
  it.layer(LiveSessionLayer({ script: JSON.stringify([{ text: ['Hello from the script.'] }]) }), { excludeTestServices: true, timeout: '60 seconds' })(it => {
    it.effect(
      'sends a draft to the scripted agent and reads its answer',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* LiveSession
          const page = yield* open(desktop)
          yield* Effect.promise(() => page.locator('#message-draft').fill('Say hello'))
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hello from the script.')
          yield* seeText(page, '#threads', 'Say hello')
          assert.include(page.url(), 'thread=')
          yield* Effect.promise(() => page.reload())
          yield* seeText(page, '#messages', 'Hello from the script.')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      30_000,
    )

    // The server under test runs in the page's process: through the page's `fetch` its requests to another server lost
    // `Origin`, and each refusal became an error of the page.
    it.effect(
      'leaves the requests of the server it boots to Node',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* LiveSession
          yield* open(desktop)
          const other = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* other.serve(
            Effect.map(HttpServerRequest.HttpServerRequest, ({ headers }) => HttpServerResponse.text(headers.origin ?? 'none', { status: 403 })),
          )
          const asked = HttpServer.formatAddress(other.address)
          const answer = yield* Effect.promise(() => fetch(asked, { headers: { origin: asked }, signal: new AbortController().signal }))
          assert.strictEqual(yield* Effect.promise(() => answer.text()), asked)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
