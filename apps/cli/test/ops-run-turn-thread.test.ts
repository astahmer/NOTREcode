import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Ref, type Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { HealthProof } from '@notrecode/transport/health'

/**
 * Inside an agent turn `notre ops run` fills a query's missing `thread` with `$NOTRE_THREAD_ID`. On 2026-12-25 a
 * `usage.report` meant for every thread held only the caller's own calls and nothing said so (nrwtd7k4). The answer now
 * names the thread it was narrowed to on stderr, and `--all-threads` sends the input as written. The server here records
 * each body it receives, so the test proves what was sent.
 */

const tokenValue = 'turn-thread-token'
const env = { NOTRECODE_SECRET_ME: tokenValue, NOTRE_THREAD_ID: 'turn-thread-1' }
const password = 'turn-thread-password'

const recordingServer = Effect.gen(function* () {
  const bodies = yield* Ref.make<ReadonlyArray<string>>([])
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const url = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        if (request.url.startsWith('/health'))
          return HttpServerResponse.text(JSON.stringify({ status: 'ok', proof: yield* HealthProof.answer(password, request.url) }))
        const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
        // The caller lookup (`agents.ofThread`) names the turn's thread by design; only the report's own input counts.
        if (request.url.startsWith('/invoke/usage.report')) yield* Ref.update(bodies, all => [...all, body])

        return HttpServerResponse.text(JSON.stringify({ rows: [] }), { contentType: 'application/json' })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { url, bodies: Ref.get(bodies) }
})

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)

describe('ops run inside an agent turn', () => {
  live('names the thread a query was narrowed to, and `--all-threads` leaves `thread` out', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const server = yield* recordingServer
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(
        path.join(dirs.home, 'config.json'),
        JSON.stringify({ server: { port: 1, tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
      )
      const call = (extra: ReadonlyArray<string>) =>
        runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'usage.report', '{}', '--remote-url', server.url, ...extra], env })

      const narrowed = yield* call([])
      assert.strictEqual(narrowed.exitCode, 0, narrowed.stderr)
      assert.include(narrowed.stderr, "usage.report: narrowed to this turn's thread turn-thread-1", 'the answer says it was narrowed')
      assert.include(narrowed.stderr, '--all-threads', 'and how to ask every thread')
      assert.deepStrictEqual(JSON.parse(narrowed.stdout), { rows: [] }, 'stdout stays the JSON answer alone')
      const first = yield* server.bodies
      assert.isAbove(first.length, 0, 'the call reached the server')
      for (const body of first) assert.include(body, '"thread":"turn-thread-1"', 'it carried the turn thread')

      const every = yield* call(['--all-threads'])
      assert.strictEqual(every.exitCode, 0, every.stderr)
      assert.notInclude(every.stderr, 'narrowed', 'nothing was narrowed')
      const second = (yield* server.bodies).slice(first.length)
      assert.isAbove(second.length, 0, 'the second call reached the server')
      for (const body of second) assert.notInclude(body, 'thread', '`--all-threads` sent no thread')
    }),
  )
})
