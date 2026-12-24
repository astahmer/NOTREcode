import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Runtime, type RuntimeShape } from '@notrecode/runtime'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { vpsLayer } from '../src/vps.ts'

const token = 'vps-token-4f2a'

type JsonBody = Schema.Json

interface Session {
  readonly url: string
  readonly runtime: RuntimeShape
}

const decodeThread = Schema.decodeUnknownEffect(threadsCreate.output)
const decodeThreads = (json: unknown) =>
  Effect.map(Schema.decodeUnknownEffect(Schema.Struct({ threads: Schema.Array(threadsCreate.output) }))(json), page => page.threads)

const post = (options: { readonly url: string; readonly operation: string; readonly body: JsonBody; readonly token?: string }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(`${options.url}/invoke/${options.operation}`).pipe(
      HttpClientRequest.bodyText(JSON.stringify(options.body), 'application/json'),
    )
    const response = yield* client.execute(
      options.token === undefined ? request : HttpClientRequest.setHeader(request, 'authorization', `Bearer ${options.token}`),
    )

    return { status: response.status, json: yield* response.json }
  })

/** Boots the VPS layer on `home` exactly as the deployed process does, for the duration of `use`. */
const withVps = <A, E, R>(options: { readonly home: string; readonly use: (session: Session) => Effect.Effect<A, E, R> }) =>
  Effect.gen(function* () {
    const runtime = yield* Runtime
    const url = Option.getOrThrow(runtime.server).url
    return yield* options.use({ url, runtime })
  }).pipe(
    Effect.provide(
      vpsLayer().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home, NOTRECODE_SECRET_VPS: token } })))),
    ),
  )

describe('VPS profile: runtime `server` on Node', () => {
  it.layer(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer), { excludeTestServices: true })(it => {
    it.effect('boots on a temp home, serves the transport and keeps threads across a restart', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vps-' })
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({ server: { port: 0, tokens: [{ token: 'secret:VPS', participant: { id: 'alice', kind: 'human' } }] } }),
        )

        const created = yield* withVps({
          home,
          use: ({ url, runtime }) =>
            Effect.gen(function* () {
              const info = yield* runtime.info
              assert.strictEqual(info.profile, 'server')
              assert.strictEqual(info.home, home)
              assert.strictEqual(info.server?.url, url)

              assert.strictEqual((yield* post({ url, operation: 'runtime.info', body: {}, token })).status, 200)
              assert.strictEqual((yield* post({ url, operation: 'threads.list', body: {} })).status, 401, 'no token')

              const first = yield* post({ url, operation: 'threads.create', body: { title: 'Fix login', project: 'p1' }, token })
              assert.strictEqual(first.status, 200)
              assert.deepInclude(first.json, { createdBy: { id: 'alice', kind: 'human', installation: null } })
              return yield* decodeThread(first.json)
            }),
        })

        const afterRestart = yield* withVps({
          home,
          use: ({ url }) => Effect.flatMap(post({ url, operation: 'threads.list', body: { project: 'p1' }, token }), response => decodeThreads(response.json)),
        })
        assert.deepStrictEqual(afterRestart, [created], 'the SQLite database is reopened from the same home')
      }).pipe(Effect.scoped),
    )
  })
})
