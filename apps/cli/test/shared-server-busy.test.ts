import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { bufferedOutput, Output } from '@notrecode/cli-plugin'
import { Host } from '@notrecode/host'
import { scratch } from '@notrecode/cli-testing/scratch'
import { makeNodeHttpServer } from '@notrecode/transport'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Ref, type Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { sharedServer } from '../src/shared-server/attach.ts'
import { buildKey } from '../src/shared-server/build-id.ts'
import { envKey } from '../src/shared-server/environment.ts'
import { queryRoute } from '../src/shared-server/query-target.ts'
import { makeSharedServerRouter } from '../src/shared-server/router.ts'
import { homeKey, slotPaths } from '../src/shared-server/slot.ts'

/**
 * A terminal beside a daemon whose main thread is held: it waits, because a process of its own makes the machine busier.
 * A one-shot query does the same. And the program at a recorded address: it gets the slot token only after it proved that it holds it.
 */

const slotToken = 'ab'.repeat(32)
/** Above the highest pid Linux and macOS hand out, so no process has it. */
const deadPid = 2_147_483_646

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A home whose commands wait `busyWaitMs` for a busy server, and a terminal in it that may attach but never starts a daemon. */
const terminal = Effect.fn(function* (busyWaitMs: number) {
  const fs = yield* FileSystem.FileSystem
  const { home, project, writeFile } = yield* scratch
  yield* writeFile(`${home}/config.json`, JSON.stringify({ server: { busyWaitMs } }))
  const env = { HOME: home, NOTRECODE_HOME: home, NOTRECODE_PROJECT: project }
  const output = yield* bufferedOutput
  const build = yield* buildKey
  const secrets = yield* envKey({ key: yield* homeKey(home), env })
  const paths = yield* slotPaths({ home, build, envKey: secrets })
  const machine = yield* Host
  const said = (layer: Layer.Layer<Output>) => Layer.merge(layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env })))

  return {
    paths,
    output,
    /** The daemon's slot, as a daemon of this build writes it. */
    record: Effect.fn(function* (slot: { readonly url: string; readonly pid?: number }) {
      yield* fs.makeDirectory(paths.directory, { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(paths.token, slotToken, { mode: 0o600 })
      const server = {
        schema: 2,
        pid: slot.pid ?? globalThis.process?.pid ?? 1,
        url: slot.url,
        build,
        builtAt: null,
        envKey: secrets,
        startedAt: 1_798_000_000_000,
      }
      yield* fs.writeFileString(paths.serverFile, JSON.stringify(server), { mode: 0o600 })
    }),
    attach: (layer: Layer.Layer<Output> = output.layer) => sharedServer({ project, mode: 'attach', env }).pipe(Effect.provide(said(layer))),
    /** Where a one-shot query of this terminal runs. */
    query: queryRoute.pipe(Effect.provideService(Host, { ...machine, env: Effect.succeed(env) }), Effect.provide(said(output.layer))),
  }
})

/** A listener nobody reads from: the kernel accepts, as it does for a daemon whose main thread is held. */
const silentDaemon = Effect.gen(function* () {
  const { address } = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
  if (address._tag !== 'InetAddressV4') return yield* Effect.die(new Error(`expected an IPv4 bound address, got ${address._tag}`))

  return `http://127.0.0.1:${String(address.port)}`
})

/** Another program on the recorded port: it keeps all it is sent and answers 200 with `body`. */
const impostor = Effect.fn(function* (body: string) {
  const received = yield* Ref.make<ReadonlyArray<string>>([])
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const sent = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
      yield* Ref.update(received, all => [...all, `${request.method} ${request.url} ${JSON.stringify(request.headers)} ${sent}`])

      return HttpServerResponse.text(body)
    }),
  )

  return { url: HttpServer.formatAddress(server.address), received: Ref.get(received) }
})

const heardNoToken = (received: ReadonlyArray<string>) => {
  assert.isNotEmpty(received, 'the terminal did ask who listens')
  for (const secret of [slotToken, 'authorization']) assert.notInclude(received.join('\n'), secret)
}

/** The daemon's own routes, held until `free` opens. A request for a project would need a runtime, which none of these cases asks for. */
const realDaemon = Effect.fn(function* (free: Effect.Effect<void>) {
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  const noProject = Effect.die(new Error('no case here asks for a project'))
  const info = { pid: 4242, build: 'test-build', sessions: 0, projects: [], draining: false }
  const router = makeSharedServerRouter({
    runtimes: {
      acquire: () => noProject,
      release: () => Effect.void,
      list: Effect.succeed([]),
      hosted: Effect.succeed([]),
      loaded: Effect.succeed([]),
      unload: () => noProject,
      reload: () => noProject,
      unloadIdle: Effect.void,
    },
    token: slotToken,
    daemon: { info: Effect.succeed(info), drain: Effect.void, handOver: () => Effect.die(new Error('no case here hands runs over')) },
  })
  yield* server.serve(Effect.andThen(free, router))

  return HttpServer.formatAddress(server.address)
})

describe('a terminal beside a busy shared server', () => {
  live(
    'says that it waits, then stops with the next step instead of running in its own process',
    () =>
      Effect.gen(function* () {
        const { attach, output, paths, record } = yield* terminal(1_000)
        const url = yield* silentDaemon
        yield* record({ url })
        const stopped = yield* Effect.flip(attach())
        assert.strictEqual(stopped.code, 'timeout')
        assert.include(stopped.message, url)
        assert.include(stopped.hint, 'notre server restart')
        assert.include(yield* output.stderr, `${url} is busy`)
        assert.notInclude(yield* output.stderr, 'in-process')
        const fs = yield* FileSystem.FileSystem
        assert.isTrue(yield* fs.exists(paths.serverFile), 'a busy daemon keeps its slot')
      }),
    // One second for the first `/health`, one for the connection at most, then the limit.
    10_000,
  )

  live(
    'attaches as soon as the daemon answers',
    () =>
      Effect.gen(function* () {
        const { attach, output, record } = yield* terminal(8_000)
        const free = yield* Deferred.make<void>()
        const url = yield* realDaemon(Deferred.await(free))
        yield* record({ url })
        // The daemon frees up once the terminal has said that it waits.
        const said = Layer.effect(
          Output,
          Effect.map(Output, out => ({ ...out, status: (text?: string) => Effect.andThen(out.status(text), Deferred.succeed(free, undefined)) })),
        ).pipe(Layer.provide(output.layer))
        const attached = Option.getOrUndefined(yield* attach(said))
        assert.strictEqual(attached?.server.url, url)
        assert.strictEqual(attached?.token, slotToken)
        assert.include(yield* output.stderr, 'is busy')
      }),
    // The line comes at half the limit, four seconds in.
    15_000,
  )
})

describe('a terminal sends the slot token only to the daemon that proved it holds it', () => {
  live(
    'a program that shows no proof receives nothing it can use, and the terminal does not run beside it',
    () =>
      Effect.gen(function* () {
        const { attach, output, record } = yield* terminal(1_000)
        const fake = yield* impostor(JSON.stringify({ status: 'ok' }))
        yield* record({ url: fake.url })
        const refused = yield* Effect.flip(attach())
        assert.strictEqual(refused.code, 'server_unproven')
        assert.include(refused.hint, 'notre server restart')
        assert.notInclude(yield* output.stderr, 'in-process')
        heardNoToken(yield* fake.received)
      }),
    10_000,
  )

  live(
    'a made-up proof receives nothing either',
    () =>
      Effect.gen(function* () {
        const { attach, record } = yield* terminal(1_000)
        const fake = yield* impostor(JSON.stringify({ status: 'ok', proof: '0'.repeat(64) }))
        yield* record({ url: fake.url })
        assert.strictEqual((yield* Effect.flip(attach())).code, 'timeout')
        heardNoToken(yield* fake.received)
      }),
    10_000,
  )

  live(
    'the address of a daemon that died is not asked at all',
    () =>
      Effect.gen(function* () {
        const { attach, paths, record } = yield* terminal(1_000)
        const fake = yield* impostor(JSON.stringify({ status: 'ok' }))
        yield* record({ url: fake.url, pid: deadPid })
        assert.isTrue(Option.isNone(yield* attach()))
        assert.isEmpty(yield* fake.received)
        const fs = yield* FileSystem.FileSystem
        assert.isFalse(yield* fs.exists(paths.directory), 'the slot of a dead daemon is removed')
      }),
    10_000,
  )
})

describe('a one-shot query beside the shared server', () => {
  live(
    'reads through the daemon that proved itself, with nothing configured for it',
    () =>
      Effect.gen(function* () {
        const { query, record } = yield* terminal(1_000)
        const url = yield* realDaemon(Effect.void)
        yield* record({ url })
        const route = yield* query
        assert.strictEqual(route._tag, 'Daemon', 'cli.queriesViaDaemon is on by default (owner, 2026-12-06)')
        if (route._tag !== 'Daemon') return
        assert.strictEqual(route.token, slotToken)
        assert.isTrue(route.url.startsWith(`${url}?project=`))
      }),
    10_000,
  )

  live(
    'waits for a busy one, then stops with the next step instead of booting a process of its own',
    () =>
      Effect.gen(function* () {
        const { output, query, record } = yield* terminal(1_000)
        const url = yield* silentDaemon
        yield* record({ url })
        assert.strictEqual((yield* Effect.flip(query)).code, 'timeout')
        assert.include(yield* output.stderr, `${url} is busy`)
      }),
    10_000,
  )

  live(
    'sends nothing it can use to a program without proof, and does not run beside it',
    () =>
      Effect.gen(function* () {
        const { query, record } = yield* terminal(1_000)
        const fake = yield* impostor(JSON.stringify({ status: 'ok' }))
        yield* record({ url: fake.url })
        assert.strictEqual((yield* Effect.flip(query)).code, 'server_unproven')
        heardNoToken(yield* fake.received)
      }),
    10_000,
  )

  live(
    'runs in its own process when the daemon died, and does not ask its old address',
    () =>
      Effect.gen(function* () {
        const { query, record } = yield* terminal(1_000)
        const fake = yield* impostor(JSON.stringify({ status: 'ok' }))
        yield* record({ url: fake.url, pid: deadPid })
        assert.deepStrictEqual(yield* query, { _tag: 'InProcess', reason: 'no-daemon' })
        assert.isEmpty(yield* fake.received)
      }),
    10_000,
  )
})
