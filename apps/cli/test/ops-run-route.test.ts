import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { BootTrace } from '@notrecode/kernel/boot-trace'
import { ContentHash } from '@notrecode/kernel/hash'
import { Effect, FileSystem, Layer, Path, Ref, Schema, type Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { HealthProof } from '@notrecode/transport/health'

/**
 * `notre ops run agent.run` booted the whole kernel and drove the turn in that one-shot process (~450 MB per call, one
 * per agent waiting on a turn), while the installation's `notre serve` already holds every runtime the turn needs. The
 * generated commands already send installation-owned work to the live serve; `ops run` now routes the same way, with
 * `--local` as the opt-out. The server here records each request it receives, so the test proves where the call ran.
 */

const tokenValue = 'ops-route-token'
const env = { NOTRECODE_SECRET_ME: tokenValue }
/** What the recorded server proves on `/health` that it holds. */
const password = 'ops-route-password'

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
        if (request.url.startsWith('/health'))
          return HttpServerResponse.text(JSON.stringify({ status: 'ok', proof: yield* HealthProof.answer(password, request.url) }))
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
const servedHome = (dirs: Scratch, url: string, options: { readonly queue?: boolean } = {}): Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({
        server: { port: 1, tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] },
        ...(options.queue === true ? { plugins: { builtin: { 'integration-queue': { enabled: true } } } } : {}),
      }),
    )
    yield* fs.makeDirectory(path.join(dirs.home, 'servers'), { recursive: true })
    yield* fs.writeFileString(
      path.join(dirs.home, 'servers', 'served.json'),
      JSON.stringify({ schema: 3, pid: process.pid, url, startedAt: 1_796_000_000_000, safe: false, safeHint: null, password }),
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

BootTrace.enable()

/** The `plugin resolution` rows so far: one per boot of a profile. */
const resolutions = () =>
  BootTrace.report()
    .split('\n')
    .filter(line => line.trim().startsWith('plugin resolution')).length

/** This project's command table, where `notre` caches it per project path. */
const tableFile = (dirs: Scratch) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    return path.join(dirs.home, 'cache', 'cli-commands', `${ContentHash.short(path.resolve(dirs.project))}.json`)
  })

/** The two fields of a cached table this test rewrites; the operations list is dropped on purpose. */
const TableStamp = Schema.Struct({ format: Schema.Int, generation: Schema.String })

const enqueue = (dirs: Scratch) => runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'integrations.enqueue', '{"thread":"t-1"}'], env })

/**
 * `ops run` reads an operation's declared server route (`cli.server`) from the command table. A table it cannot read
 * falls back to the shipped snapshot, which now lists the queue itself (it ships on by default), so a queue mutation
 * still reaches the live serve without a boot; a table it can read but that is not current (a key that moved) proves
 * nothing about an operation it does not list, so one boot writes the current table and the route is read from that.
 * Either way the call never stays in the one-shot process, where the landing it forks dies with the call.
 */
describe('ops run sends a declared installation route to the live serve', () => {
  live('with no table yet, integrations.enqueue reaches the serve, and the next call reads the written table without a boot', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const server = yield* recordingServer
      yield* servedHome(dirs, server.url, { queue: true })

      const first = yield* enqueue(dirs)
      assert.strictEqual(first.exitCode, 0, first.stderr)
      assert.deepStrictEqual(
        (yield* server.received).map(each => each.path),
        ['/invoke/integrations.enqueue'],
        'the call ran on the serve',
      )

      const before = resolutions()
      const second = yield* enqueue(dirs)
      assert.strictEqual(second.exitCode, 0, second.stderr)
      assert.strictEqual((yield* server.received).length, 2, 'the listed operation reached the serve again')
      assert.strictEqual(resolutions() - before, 0, 'a table that lists the operation boots nothing')
    }),
  )

  live('a table of an older format: integrations.enqueue still reaches the serve, and the shipped snapshot answers it without a boot', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      const server = yield* recordingServer
      yield* servedHome(dirs, server.url, { queue: true })
      const file = yield* tableFile(dirs)
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(file, JSON.stringify({ format: 10, key: 'old', generation: 'g', operations: [] }))

      const before = resolutions()
      const routed = yield* enqueue(dirs)
      assert.strictEqual(routed.exitCode, 0, routed.stderr)
      assert.deepStrictEqual(
        (yield* server.received).map(each => each.path),
        ['/invoke/integrations.enqueue'],
        'the call ran on the serve',
      )
      assert.strictEqual(resolutions() - before, 0, 'the snapshot lists the queue now, so an unreadable table boots nothing')
      assert.include(yield* fs.readFileString(file), '"format":10', 'nothing booted, so the older table is left for the next boot')
    }),
  )

  live('a current table that is not current for this project: the boot writes the current table over it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dirs = yield* scratch
      const server = yield* recordingServer
      yield* servedHome(dirs, server.url, { queue: true })
      const file = yield* tableFile(dirs)
      // A boot writes this project's table (`ops exposed --refresh`); a key that moved and no operations then make it
      // unreadable as this installation's table, which is the case a fallback to the shipped snapshot cannot answer.
      const refreshed = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'exposed', '--refresh'], env })
      assert.strictEqual(refreshed.exitCode, 0, refreshed.stderr)
      const written = Schema.decodeUnknownSync(TableStamp)(JSON.parse(yield* fs.readFileString(file)))
      yield* fs.writeFileString(file, JSON.stringify({ ...written, key: 'old', operations: [], contributors: {} }))

      const served = (yield* server.received).length
      const before = resolutions()
      const routed = yield* enqueue(dirs)
      assert.strictEqual(routed.exitCode, 0, routed.stderr)
      assert.strictEqual((yield* server.received).length, served + 1, 'the call reached the serve, not this process')
      assert.strictEqual(resolutions() - before, 1, 'a table that lists no such operation costs one boot')
      assert.notInclude(yield* fs.readFileString(file), '"key":"old"', 'the boot wrote the current table over the stale key')
    }),
  )
})
