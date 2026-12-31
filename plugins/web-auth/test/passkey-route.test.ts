import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpServer } from 'effect/http'
import { webSignIn } from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'
import { webAuthRoute } from '../src/route.ts'
import { makeSoftwarePasskey } from './software-passkey.ts'

const alice = human('alice')

interface Served {
  readonly kernel: KernelShape
  readonly url: string
  readonly client: HttpClient.HttpClient
}

const answer = (client: HttpClient.HttpClient, request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* client.execute(request)
    const body = yield* response.text

    return { status: response.status, headers: response.headers, body }
  })

const Redeemed = Schema.Struct({ token: Schema.String, sessionId: Schema.String, participant: Schema.Struct({ id: Schema.String }), expiresAt: Schema.Int })
const Refusal = Schema.Struct({ error: Schema.String, hint: Schema.String })
const SaveChallenge = Schema.Struct({ challenge: Schema.String, userId: Schema.String })
const RecoverChallenge = Schema.Struct({ challenge: Schema.String, rpId: Schema.String })
const decode = <A>(schema: Schema.Codec<A, unknown>) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))

const post = (options: { readonly url: string; readonly path: string; readonly origin: string; readonly body?: unknown; readonly token?: string }) => {
  const request = HttpClientRequest.post(`${options.url}${options.path}`).pipe(
    HttpClientRequest.bodyJsonUnsafe(options.body ?? {}),
    HttpClientRequest.setHeader('origin', options.origin),
  )
  return options.token === undefined ? request : request.pipe(HttpClientRequest.setHeader('authorization', `Bearer ${options.token}`))
}

const codeOf = (link: string): string => link.slice(link.indexOf('#login=') + '#login='.length)

/** A paired phone on this server's own origin, with the passkey it saved through the routes. */
const pairAndSave = ({ client, url, kernel }: Served) =>
  Effect.gen(function* () {
    const phone = yield* makeSoftwarePasskey({ rpId: new URL(url).hostname, origin: url })
    const minted = yield* kernel.invoke(webSignIn, { origin: url, device: true }).pipe(withInvocation(alice))
    const redeemed = yield* answer(client, post({ url, path: '/web/login', origin: url, body: { code: codeOf(minted.link) } }))
    const paired = yield* decode(Redeemed)(redeemed.body)
    const asked = yield* answer(client, post({ url, path: '/web/passkey/challenge', origin: url, token: paired.token }))
    assert.strictEqual(asked.status, 200, asked.body)
    const challenge = yield* decode(SaveChallenge)(asked.body)
    const credential = yield* phone.create({ challenge: challenge.challenge, userId: challenge.userId })
    const saved = yield* answer(client, post({ url, path: '/web/passkey/save', origin: url, token: paired.token, body: { credential } }))
    assert.strictEqual(saved.status, 200, saved.body)

    return { phone, paired }
  })

const scenario = (title: string, body: (served: Served) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const database = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([webAuthPlugin()])
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* server.serve(webAuthRoute({ kernel }))
          const client = yield* HttpClient.HttpClient
          yield* body({ kernel, url: HttpServer.formatAddress(server.address), client })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
      }),
    ).pipe(Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp])),
  )

describe('passkey routes', () => {
  scenario('a phone recovers over the routes and gets its session in the HttpOnly cookie too', served =>
    Effect.gen(function* () {
      const { phone } = yield* pairAndSave(served)
      const asked = yield* answer(served.client, post({ url: served.url, path: '/web/passkey/recover/challenge', origin: served.url }))
      const challenge = yield* decode(RecoverChallenge)(asked.body)
      assert.strictEqual(challenge.rpId, '127.0.0.1', 'the RP ID is the host name, without its port')
      const credential = yield* phone.get({ challenge: challenge.challenge })
      const recovered = yield* answer(served.client, post({ url: served.url, path: '/web/passkey/recover', origin: served.url, body: { credential } }))
      assert.strictEqual(recovered.status, 200, recovered.body)
      const session = yield* decode(Redeemed)(recovered.body)
      assert.strictEqual(session.participant.id, 'alice')
      assert.match(recovered.headers['set-cookie'] ?? '', /^__Host-notrecode-session=mws_/)
    }),
  )

  scenario('a cross-site page reaches none of the four passkey steps', served =>
    Effect.gen(function* () {
      const { paired } = yield* pairAndSave(served)
      for (const path of ['/web/passkey/challenge', '/web/passkey/save', '/web/passkey/recover/challenge', '/web/passkey/recover']) {
        const refused = yield* answer(served.client, post({ url: served.url, path, origin: 'https://evil.example', token: paired.token }))
        assert.strictEqual(refused.status, 403, path)
      }
    }),
  )

  scenario('a refused recovery is a 401 with no cookie, and a malformed answer is a 400', served =>
    Effect.gen(function* () {
      yield* pairAndSave(served)
      const stranger = yield* makeSoftwarePasskey({ rpId: '127.0.0.1', origin: served.url })
      const asked = yield* answer(served.client, post({ url: served.url, path: '/web/passkey/recover/challenge', origin: served.url }))
      const challenge = yield* decode(RecoverChallenge)(asked.body)
      const credential = yield* stranger.get({ challenge: challenge.challenge, userHandle: 'AAAA' })
      const refused = yield* answer(served.client, post({ url: served.url, path: '/web/passkey/recover', origin: served.url, body: { credential } }))
      assert.strictEqual(refused.status, 401)
      assert.strictEqual((yield* decode(Refusal)(refused.body)).error, 'this passkey does not sign in here')
      assert.isUndefined(refused.headers['set-cookie'])

      const malformed = yield* answer(served.client, post({ url: served.url, path: '/web/passkey/recover', origin: served.url, body: { credential: 'x' } }))
      assert.strictEqual(malformed.status, 400)
    }),
  )

  scenario('saving needs a signed-in session', ({ client, url }) =>
    Effect.gen(function* () {
      const bare = yield* answer(client, post({ url, path: '/web/passkey/challenge', origin: url }))
      assert.strictEqual(bare.status, 401)
    }),
  )
})
