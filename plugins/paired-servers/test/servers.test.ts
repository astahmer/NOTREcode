import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Path } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { pairedServersPlugin } from '../src/plugin.ts'
import { webOpen, webServers } from '../src/contracts.ts'

/**
 * `web.servers`/`web.open` (QA remote #1): the servers this installation paired, by name, and the login link one of
 * them mints. The token is a `secret:ALIAS` resolved here, on the machine that keeps it: it reaches the paired server
 * and never a printed line, and `web.servers` never answers one.
 */
const token = 'mws_paired_token'
const alias = 'secret:SERVER_WORKER_A'
const minted = { link: 'http://worker-a.tail1234.ts.net:7397/?thread=th_remote#login=abc123', expiresAt: 1_800_000 }

interface Peer {
  readonly url: string
  readonly seen: Array<string>
}

/** The peer: one real socket answering `POST /invoke/web.signIn` like the transport's own HTTP surface does. */
const serving = (answer: { readonly status: number; readonly body: unknown }) =>
  Effect.gen(function* () {
    const seen: Array<string> = []
    const app = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest

      seen.push(`${request.method} ${request.url} ${request.headers['authorization'] ?? ''}`)
      return HttpServerResponse.jsonUnsafe(answer.body, { status: answer.status })
    })
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(app)

    return { url: HttpServer.formatAddress(server.address), seen }
  })

interface Harness {
  readonly kernel: KernelShape
  readonly peer: Peer
}

interface Options {
  readonly status?: number
  readonly body?: unknown
  readonly resolve?: (ref: string) => Effect.Effect<string, { readonly message: string }>
}

const scenario = (title: string, options: Options, body: (harness: Harness) => Effect.Effect<void, unknown>) =>
  it.live(
    title,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-servers.db')
        const peer = yield* serving({ status: options.status ?? 200, body: options.body ?? minted })
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([
            pairedServersPlugin({
              servers: [{ name: 'worker-a', url: peer.url, token: alias }],
              resolveSecret: options.resolve ?? (ref => (ref === alias ? Effect.succeed(token) : Effect.fail({ message: `no secret ${ref}` }))),
            }),
          ])
          yield* body({ kernel, peer })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )

describe('web.servers and web.open: the paired servers and the links they mint', () => {
  scenario('lists every paired server by name and address, never its token', {}, ({ kernel, peer }) =>
    Effect.gen(function* () {
      const listed = yield* kernel.invoke(webServers, {})
      assert.deepStrictEqual(listed, { servers: [{ name: 'worker-a', url: peer.url, status: 'unknown', lastSeenAt: null }] }, 'name, address and link only')
      assert.notInclude(JSON.stringify(listed), token, 'a token never crosses the transport')
      assert.notInclude(JSON.stringify(listed), alias, 'nor the reference it lives under')
    }),
  )

  scenario('names the paired servers when nothing is called that', { resolve: () => Effect.die('unused') }, ({ kernel }) =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(kernel.invoke(webOpen, { server: 'laptop' }))
      assert.include(failed.message, 'no server is named laptop')
      assert.include(failed.hint, 'worker-a', 'the answer lists what this installation does know')
      assert.include(failed.hint, 'notre servers add laptop')
    }),
  )

  scenario('mints the link on the paired server with its stored token, resolved here', {}, ({ kernel, peer }) =>
    Effect.gen(function* () {
      const opened = yield* kernel.invoke(webOpen, { server: 'worker-a' })
      assert.deepStrictEqual(opened, { link: minted.link, expiresAt: minted.expiresAt })
      assert.deepStrictEqual(peer.seen, [`POST /invoke/web.signIn Bearer ${token}`], 'one call, the resolved secret in the header')
    }),
  )

  scenario('a refused token names the pair again instead of the credential', { status: 401, body: { error: 'unauthorized', hint: 'no' } }, ({ kernel }) =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(kernel.invoke(webOpen, { server: 'worker-a' }))
      assert.include(failed.message, 'worker-a refused the token this installation keeps for it')
      assert.include(failed.hint, 'notre web sign-in')
      assert.notInclude(`${failed.message} ${failed.hint}`, token)
    }),
  )

  scenario(
    'a token its alias cannot resolve is a clean refusal naming the server, never the value',
    {
      resolve: () =>
        Effect.fail({
          message: 'no secret store holds SERVER_WORKER_A',
        }),
    },
    ({ kernel, peer }) =>
      Effect.gen(function* () {
        const failed = yield* Effect.flip(kernel.invoke(webOpen, { server: 'worker-a' }))
        assert.include(failed.message, 'the token worker-a was paired with cannot be read')
        assert.include(failed.message, 'no secret store holds SERVER_WORKER_A')
        assert.include(failed.hint, 'notre servers add worker-a')
        assert.deepStrictEqual(peer.seen, [], 'nothing was sent')
      }),
  )
})
