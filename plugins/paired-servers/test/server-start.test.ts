import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { pairedServersPlugin } from '../src/plugin.ts'
import { webServerInvoke, webServerStart } from '../src/contracts.ts'

/**
 * `web.serverInvoke`/`web.serverStart`: the new-thread page's start bar on a paired server. The token is resolved here
 * and only ever sent in the header; the page names an allowlisted operation, and a thread started there comes back as
 * the link that opens it, signed in.
 */
const token = 'mws_paired_token'
const alias = 'secret:SERVER_WORKER_B'

interface Seen {
  readonly path: string
  readonly authorization: string
  readonly body: unknown
}

/** The paired server: one real socket answering `POST /invoke/<operation>` per route, as the transport's HTTP surface does. */
const serving = (routes: Readonly<Record<string, Schema.Json>>) =>
  Effect.gen(function* () {
    const seen: Array<Seen> = []
    const app = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const body = yield* request.json.pipe(Effect.orElseSucceed(() => null))

      const path = request.url.replace(/^\/invoke\//u, '')
      seen.push({ path, authorization: request.headers['authorization'] ?? '', body })
      const answer = routes[path]
      return answer === undefined
        ? HttpServerResponse.jsonUnsafe({ error: 'OperationNotFound', message: `no operation ${path}`, hint: 'notre ops list' }, { status: 404 })
        : HttpServerResponse.jsonUnsafe(answer)
    })
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(app)

    return { url: HttpServer.formatAddress(server.address), seen }
  })

const routes = {
  'fs.mentions': { paths: ['README.md'], total: 1, truncated: false },
  'workspaces.startOptions': {
    project: '/srv/app',
    vcs: 'git',
    bases: [{ base: 'main', name: 'main', remote: null, date: 1_700_000_000_000, author: 'Ada', description: 'base' }],
    workspaces: [],
    base: 'main',
    checkout: 'main',
    mode: 'workspace',
  },
  'threads.create': { id: 'th_plain' },
  'workspaces.startThread': { thread: { id: 'th_isolated', title: 'Fix it' }, workspace: { path: '/srv/app-threads/thread-th_isolated' } },
  'messages.send': { id: 'msg_1' },
  'agent.run': { runId: 'run_1' },
  'web.signIn': { link: 'http://worker-b.tail1234.ts.net:7397/#login=abc123', expiresAt: 1_800_000 },
}

const scenario = (title: string, body: (harness: { readonly kernel: KernelShape; readonly seen: ReadonlyArray<Seen> }) => Effect.Effect<void, unknown>) =>
  it.live(
    title,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-server-start.db')
        const peer = yield* serving(routes)
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([
            pairedServersPlugin({
              servers: [{ name: 'worker-b', url: peer.url, token: alias }],
              resolveSecret: ref => (ref === alias ? Effect.succeed(token) : Effect.fail({ message: `no secret ${ref}` })),
            }),
          ])
          yield* body({ kernel, seen: peer.seen })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )

describe('web.serverInvoke and web.serverStart: a new thread on a paired server', () => {
  scenario('asks the paired server what a folder there can start from, with the kept token', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const answer = yield* kernel.invoke(webServerInvoke, { server: 'worker-b', operation: 'workspaces.startOptions', input: { project: '/srv/app' } })
      assert.deepStrictEqual(answer, routes['workspaces.startOptions'])
      assert.deepStrictEqual(seen, [{ path: 'workspaces.startOptions', authorization: `Bearer ${token}`, body: { project: '/srv/app' } }])
    }),
  )

  scenario('asks only the chosen machine for names and forwards no draft or thread', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const operation = 'fs.mentions'
      const server = 'worker-b'
      const input = { project: '/srv/app', query: 'draft words', thread: 'other' }
      const names = yield* kernel.invoke(webServerInvoke, { server, operation, input })
      assert.deepStrictEqual(names, routes[operation])
      assert.deepStrictEqual(
        seen.map(call => call.body),
        [{ project: '/srv/app', limit: 20000 }],
      )
      yield* Effect.flip(kernel.invoke(webServerInvoke, { server: 'unknown', operation, input }))
      assert.strictEqual(seen.length, 1)
    }),
  )

  scenario('refuses an operation outside the start bar before anything is sent', ({ seen }) =>
    Effect.sync(() => {
      const decode = Schema.decodeUnknownExit(webServerInvoke.input)
      assert.strictEqual(decode({ server: 'worker-b', operation: 'fs.mentions', input: { project: '/srv/app' } })._tag, 'Success')
      assert.isTrue(decode({ server: 'worker-b', operation: 'threads.delete', input: {} })._tag === 'Failure', 'the contract names the allowed operations')
      assert.deepStrictEqual(seen, [])
    }),
  )

  scenario("a paired server's refusal keeps its own words and next step", ({ kernel }) =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(kernel.invoke(webServerInvoke, { server: 'worker-b', operation: 'projects.browse', input: {} }))
      assert.include(failed.message, 'worker-b refused projects.browse: no operation projects.browse')
      assert.strictEqual(failed.hint, 'notre ops list')
      assert.notInclude(`${failed.message} ${failed.hint}`, token)
    }),
  )

  scenario('starts a thread in a new workspace there, runs it and links to it signed in', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* kernel.invoke(webServerStart, {
        server: 'worker-b',
        title: 'Fix it',
        text: 'Fix the login',
        project: '/srv/app',
        workspace: { base: 'main' },
      })
      assert.deepStrictEqual(started, { thread: 'th_isolated', link: 'http://worker-b.tail1234.ts.net:7397/?thread=th_isolated#login=abc123' })
      assert.deepStrictEqual(
        seen.map(entry => [entry.path, entry.body]),
        [
          ['workspaces.startThread', { title: 'Fix it', project: '/srv/app', base: 'main' }],
          ['messages.send', { thread: 'th_isolated', parts: [{ _tag: 'Text', text: 'Fix the login' }] }],
          ['agent.run', { threadId: 'th_isolated' }],
          ['web.signIn', {}],
        ],
      )
      assert.isTrue(
        seen.every(entry => entry.authorization === `Bearer ${token}`),
        'every call carries the kept token',
      )
    }),
  )

  scenario('without a workspace it creates a plain thread in the folder', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* kernel.invoke(webServerStart, { server: 'worker-b', title: 'Look', text: 'Look around' })
      assert.strictEqual(started.thread, 'th_plain')
      assert.deepStrictEqual(seen[0], { path: 'threads.create', authorization: `Bearer ${token}`, body: { title: 'Look' } })
    }),
  )
})
