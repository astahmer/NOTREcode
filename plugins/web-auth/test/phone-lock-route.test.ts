import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpServer } from 'effect/http'
import { TestClock } from 'effect/testing'
import { PhonePinStatus, webSignIn } from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'
import { webAuthRoute } from '../src/route.ts'

const Redeemed = Schema.Struct({ token: Schema.String })
const decode = <A>(schema: Schema.Codec<A, unknown>) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))

describe('phone lock routes', () => {
  it.effect('a phone sets, locks and unlocks over the routes; a stranger, another origin and a bad PIN are refused', () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_900_000_000_000)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([webAuthPlugin()])
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* server.serve(webAuthRoute({ kernel }))
          const client = yield* HttpClient.HttpClient
          const url = HttpServer.formatAddress(server.address)
          const post = (step: string, body: Schema.Json, options: { readonly token?: string; readonly origin?: string } = {}) =>
            Effect.gen(function* () {
              const base = HttpClientRequest.post(`${url}${step}`).pipe(
                HttpClientRequest.bodyJsonUnsafe(body),
                HttpClientRequest.setHeader('origin', options.origin ?? url),
                HttpClientRequest.setHeader('user-agent', 'Mozilla/5.0 (Linux; Android 16; Pixel 10) Chrome/150.0 Mobile Safari/537.36'),
              )
              const response = yield* client.execute(
                options.token === undefined ? base : base.pipe(HttpClientRequest.setHeader('authorization', `Bearer ${options.token}`)),
              )

              return { status: response.status, body: yield* response.text }
            })
          const minted = yield* kernel.invoke(webSignIn, { origin: url, device: true }).pipe(withInvocation(human('alice')))
          const signedIn = yield* post('/web/login', { code: minted.link.slice(minted.link.indexOf('#login=') + '#login='.length) })
          const { token } = yield* decode(Redeemed)(signedIn.body)

          const bad = yield* post('/web/pin/save', { pin: '98765' }, { token })
          assert.strictEqual(bad.status, 400)
          assert.notInclude(bad.body, '98765', 'a refused PIN is not echoed')
          const set = yield* post('/web/pin/save', { pin: '4071', afterMinutes: 5 }, { token })
          assert.strictEqual(set.status, 200, set.body)
          const locked = yield* decode(PhonePinStatus)((yield* post('/web/pin/activity', { lock: true }, { token })).body)
          assert.isTrue(locked.locked)

          for (const step of ['status', 'save', 'clear', 'unlock', 'activity']) {
            assert.strictEqual((yield* post(`/web/pin/${step}`, {}, { token, origin: 'https://evil.example' })).status, 403, step)
            assert.strictEqual((yield* post(`/web/pin/${step}`, { pin: '4071' })).status, 401, `${step} without a session`)
          }
          const wrong = yield* Effect.forEach(['0', '1', '2', '3', '4'], digit => post('/web/pin/unlock', { pin: `000${digit}` }, { token }))
          assert.deepStrictEqual(
            wrong.map(answer => answer.status),
            [403, 403, 403, 403, 429],
          )
          assert.strictEqual((yield* post('/web/pin/unlock', { pin: '4071' }, { token })).status, 429, 'the right PIN waits too')
          assert.strictEqual((yield* post('/web/pin/other', {}, { token })).status, 404)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      }),
    ).pipe(Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp])),
  )
})
