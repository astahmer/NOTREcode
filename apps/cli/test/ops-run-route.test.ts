import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Ref, type Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { runMainIn, type Scratch, scratch } from './harness.ts'

/**
 * `notre ops run agent.run` booted the whole kernel and drove the turn in that one-shot process (~450 MB per call, one
 * per agent waiting on a turn), while the installation's `notre serve` already holds every runtime the turn needs. The
 * generated commands already send installation-owned work to the live serve; `ops run` now routes the same way, with
 * `--local` as the opt-out. The server here records each request it receives, so the test proves where the call ran.
 */

const tokenValue = 'ops-route-token'
const env = { NOTRECODE_SECRET_ME: tokenValue }

interface Received {
  readonly path: string
  readonly authorization: string | undefined
  readonly body: string
}

/** A real HTTP server that answers `/health`, `agent.run` (queued) and `runs.get` (completed), and records every invoke. */
const recordingServer = Effect.gen(function* () {
  const received = yield* Ref.make<ReadonlyArray<Received>>([])
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const url = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        if (request.url === '/health') return HttpServerResponse.text('ok')
        const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
        yield* Ref.update(received, all => [...all, { path: request.url, authorization: request.headers['authorization'], body }])
        const answer = request.url.endsWith('/runs.get') ? { runId: 'run-1', state: 'completed' } : { runId: 'run-1', started: true, state: 'queued' }

        return HttpServerResponse.text(JSON.stringify(answer), { contentType: 'application/json' })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { url, received: Ref.get(received) }
})

/** A token to send, and this home's `notre serve` recorded at the recording server's address by a live pid. */
const servedHome = (dirs: Scratch, url: string): Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({ server: { port: 1, tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
    )
    yield* fs.makeDirectory(path.join(dirs.home, 'servers'), { recursive: true })
    yield* fs.writeFileString(
      path.join(dirs.home, 'servers', 'served.json'),
      JSON.stringify({ schema: 3, pid: process.pid, url, startedAt: 1_796_000_000_000, safe: false, safeHint: null }),
    )
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)

describe('ops run sends agent.run to the live serve', () => {
  live('a bare `ops run agent.run` reaches the serve with the home token, and `--local` stays in-process', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const server = yield* recordingServer
      yield* servedHome(dirs, server.url)

      const routed = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'agent.run', '{"threadId":"t-1"}'], env })
      assert.strictEqual(routed.exitCode, 0, routed.stderr)
      const reached = yield* server.received
      assert.deepStrictEqual(
        reached.map(each => each.path),
        ['/invoke/agent.run'],
        'the call ran on the serve',
      )
      assert.strictEqual(reached[0]?.authorization, `Bearer ${tokenValue}`, 'with the token this home configures')
      assert.include(routed.stdout, 'run-1', 'and printed what the serve answered')

      const local = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'agent.run', '{"threadId":"t-1"}', '--local'], env })
      assert.notStrictEqual(local.exitCode, 0, 'no thread t-1 exists in this home')
      assert.strictEqual((yield* server.received).length, 1, `--local never reached the serve: ${local.stderr}`)
    }),
  )

  live('`wait: true` returns once the serve reports the run at rest, without holding one request open for the whole turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const server = yield* recordingServer
      yield* servedHome(dirs, server.url)

      const waited = yield* runMainIn({
        home: dirs.home,
        project: dirs.project,
        args: ['ops', 'run', 'agent.run', '{"threadId":"t-1","wait":true}'],
        env,
      })
      assert.strictEqual(waited.exitCode, 0, waited.stderr)
      const reached = yield* server.received
      assert.deepStrictEqual(
        reached.map(each => each.path),
        ['/invoke/agent.run', '/invoke/runs.get'],
        'the run started on the serve, then was read until it rested',
      )
      assert.notInclude(reached[0]?.body ?? '', '"wait"', 'the start itself did not wait')
      assert.include(waited.stdout, '"completed"', 'the answer carries the state the run rested in')
    }),
  )
})
