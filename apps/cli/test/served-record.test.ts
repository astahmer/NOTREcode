import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { bufferedOutput, Output } from '@notrecode/cli-plugin'
import { Host } from '@notrecode/host'
import { makeNodeHttpServer } from '@notrecode/transport'
import { HealthProof } from '@notrecode/transport/health'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Logger, Option, Path, Ref, Schema, type Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { thinServerTarget } from '../src/remote.ts'
import { lastServe } from '../src/last-serve.ts'
import { ServedAddress, served } from '../src/served.ts'

/**
 * `<home>/servers/served.json` is how everything else finds the running `notre serve`: `notre web sign-in` mints a link from it,
 * `notre serve --restart` waits for the successor to record itself in it, and a second `notre serve` reads it to tell a home it
 * already serves from one an older build holds. A record that is silently not written leaves those commands waiting on a
 * file that never appears (five minutes of `serve restart` on 2026-12-07), and a stop that removes a successor's record
 * leaves a home that serves and claims nobody does.
 */

/** A case over real files and the real host, with the layers a `notre` command runs on. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-record-' })
  const home = path.join(root, 'home')
  yield* fs.makeDirectory(home, { recursive: true })

  return { fs, path, home, recordFile: path.join(home, 'servers', 'served.json') }
})

/** Every warning the effect logs, so a failure the code reports can be asserted instead of only printed. */
const warningsOf = (effect: Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>) =>
  Effect.gen(function* () {
    const warnings: Array<string> = []
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === 'Warn' || logLevel === 'Error' || logLevel === 'Fatal') warnings.push(String(message))
    })
    yield* effect.pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })))

    return [...warnings]
  })

const decode = (text: string) => Schema.decodeUnknownSync(Schema.fromJsonString(ServedAddress))(text)

/**
 * The real file system, holding the move that would put a record back `served.json` until a reader has looked at the path
 * while it was empty. No clock: the gate is the reader itself, so a handover that takes the only record of a serving home
 * away fails on its absence and one that leaves a successor's record where it is never opens the gate at all.
 */
const watchedRecord = (options: {
  readonly recordFile: string
  readonly real: FileSystem.FileSystem
  readonly emptied: Ref.Ref<boolean>
  readonly sawEmpty: Deferred.Deferred<void>
}) =>
  ({
    ...options.real,
    rename: (from, to) =>
      Effect.gen(function* () {
        if ((yield* Ref.get(options.emptied)) && String(to) === options.recordFile) yield* Deferred.await(options.sawEmpty)
        const leaving = String(from) === options.recordFile && String(to) !== options.recordFile
        yield* options.real.rename(from, to)
        if (leaving) yield* Ref.set(options.emptied, true)
      }),
  }) satisfies FileSystem.FileSystem

describe('the address file a `notre serve` records', () => {
  live(
    'a record that cannot be written is reported, not swallowed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // A file where the `servers` directory goes: the write fails the way it would on a home whose disk went read-only.
        yield* dirs.fs.writeFileString(dirs.path.join(dirs.home, 'servers'), '')
        const warnings = yield* warningsOf(served.record({ home: dirs.home, url: 'http://127.0.0.1:7340' }))
        assert.lengthOf(warnings, 1, 'a record that could not be written says so instead of leaving the next command waiting')
        assert.include(warnings[0], dirs.recordFile)
        const written = yield* dirs.fs.readFileString(dirs.recordFile).pipe(Effect.option)
        assert.isTrue(Option.isNone(written), 'nothing claims an address this home does not record')
      }),
    // Under the unit project's budget: two effects and a temp directory.
    10_000,
  )

  live(
    'the record names the pid that serves it and the address it bound, and a stop removes only its own',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const host = yield* Host
        yield* served.record({ home: dirs.home, url: 'http://127.0.0.1:7340/', password: 'server-password' })
        const mine = decode(yield* dirs.fs.readFileString(dirs.recordFile))
        assert.strictEqual(mine.password, 'server-password')
        assert.strictEqual((yield* dirs.fs.stat(dirs.recordFile)).mode & 0o777, 0o600, 'it holds a password: its own user reads it, nobody else')
        assert.strictEqual(mine.pid, host.pid)
        assert.strictEqual(mine.url, 'http://127.0.0.1:7340', 'the recorded address never keeps a trailing slash')

        // A successor that recorded itself while this server drained: a stop must hand that record back, not delete it.
        const successor = { ...mine, pid: host.pid + 1 }
        yield* dirs.fs.writeFileString(dirs.recordFile, JSON.stringify(successor))
        yield* served.forget(dirs.home)
        assert.isTrue(yield* dirs.fs.exists(dirs.recordFile), 'another server’s record survives this one stopping')
        assert.strictEqual(decode(yield* dirs.fs.readFileString(dirs.recordFile)).pid, successor.pid)

        yield* dirs.fs.writeFileString(dirs.recordFile, JSON.stringify(mine))
        yield* served.forget(dirs.home)
        assert.isFalse(yield* dirs.fs.exists(dirs.recordFile), 'this server’s own record goes when it stops')
        assert.isFalse(
          Option.isSome(
            yield* dirs.fs
              .readDirectory(dirs.path.dirname(dirs.recordFile))
              .pipe(Effect.map(names => Option.fromNullishOr(names.find(name => name.includes('stopping'))))),
          ),
          'the stop leaves no `served.json.<pid>.stopping` behind',
        )
      }),
    10_000,
  )

  live(
    'a server that serves notes how to start it again, which a stop keeps and marks and the next server clears',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const start = { project: '/work/my project', profile: 'mine', pinned: true }
        const url = 'http://127.0.0.1:7340'
        const noted = Effect.map(lastServe.read(dirs.home), Option.getOrThrow)
        yield* served.record({ home: dirs.home, url, password: 'server-password', explicitHost: '127.0.0.1', start })
        const { program, ...first } = yield* noted
        assert.deepStrictEqual(first, { schema: 1, project: '/work/my project', host: '127.0.0.1', port: 7340, profile: 'mine', pinned: true, safe: false })
        assert.include(program, (yield* Host).execPath)
        const file = yield* lastServe.fileOf(dirs.home)
        assert.strictEqual((yield* dirs.fs.stat(file)).mode & 0o777, 0o600)
        assert.notInclude(yield* dirs.fs.readFileString(file), 'server-password')

        yield* served.forget(dirs.home)
        yield* lastServe.markStopped({ home: dirs.home, by: 'notre serve stop' })
        assert.strictEqual((yield* noted).stopped?.by, 'notre serve stop')

        yield* served.record({ home: dirs.home, url, start: { ...start, profile: undefined } })
        const next = yield* noted
        assert.isUndefined(next.stopped, 'a server that serves ends the stop')
        assert.isUndefined(next.profile)
        assert.isUndefined(next.host, 'no --host was given, so the config names the address again')
      }),
    10_000,
  )

  live(
    'the record says which terminals the server takes, and nothing about them when it takes none',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const address = { home: dirs.home, url: 'http://127.0.0.1:7340' }
        const terminals = { project: '/p', envKey: '0123456789abcdef', protocol: { min: 1, max: 2 } }
        yield* served.record({ ...address, terminals })
        assert.deepStrictEqual(decode(yield* dirs.fs.readFileString(dirs.recordFile)).terminals, terminals)
        yield* served.record(address)
        assert.notProperty(decode(yield* dirs.fs.readFileString(dirs.recordFile)), 'terminals')
      }),
    10_000,
  )

  live(
    'a handover never leaves the path without a record a reader can find',
    () =>
      Effect.gen(function* () {
        const real = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        const host = yield* Host
        const started = yield* Deferred.make<void>()
        const sawEmpty = yield* Deferred.make<void>()
        const emptied = yield* Ref.make(false)
        const shared = { real, emptied, sawEmpty, recordFile: dirs.recordFile }
        yield* Effect.gen(function* () {
          yield* served.record({ home: dirs.home, url: 'http://127.0.0.1:7340' })
          const mine = decode(yield* dirs.fs.readFileString(dirs.recordFile))
          // The successor's write, the way `record` makes it: a neighbour renamed over the path, so the old one's record
          // stays readable until the new one is in place.
          const successor = { ...mine, pid: host.pid + 1 }
          const neighbour = `${dirs.recordFile}.${String(successor.pid)}.tmp`
          yield* dirs.fs.writeFileString(neighbour, JSON.stringify(successor))
          const reads = yield* Ref.make(0)
          const absent = yield* Ref.make(0)
          const stop = yield* Ref.make(false)
          const reader = Effect.gen(function* () {
            while (!(yield* Ref.get(stop))) {
              const text = yield* dirs.fs.readFileString(dirs.recordFile).pipe(Effect.option)
              yield* Ref.update(reads, count => count + 1)
              if (Option.isNone(text)) {
                yield* Ref.update(absent, count => count + 1)
                yield* Deferred.succeed(sawEmpty, undefined).pipe(Effect.ignore)
              } else yield* Deferred.succeed(started, undefined).pipe(Effect.ignore)
              yield* Effect.yieldNow
            }
          })
          const fiber = yield* Effect.forkScoped(reader)
          // The reader is on the path before anything moves it.
          yield* Deferred.await(started)
          // The successor records itself while the old one still serves, then the old one stops: the handover the HMR
          // breaker read in.
          yield* dirs.fs.rename(neighbour, dirs.recordFile)
          yield* served.forget(dirs.home)
          yield* Ref.set(stop, true)
          yield* Fiber.join(fiber)
          assert.isAbove(yield* Ref.get(reads), 1, 'the reader ran while the old server stopped')
          assert.strictEqual(
            yield* Ref.get(absent),
            0,
            'a reader during the handover always finds a record: no home that serves looks serverless, not even for the length of a rename',
          )
          assert.strictEqual(
            decode(yield* dirs.fs.readFileString(dirs.recordFile)).pid,
            successor.pid,
            'the record on the path is still the successor\u2019s when the old server is done stopping',
          )
        }).pipe(Effect.provideService(FileSystem.FileSystem, watchedRecord(shared)))
      }),
    10_000,
  )
})

/** A listener nobody reads from: the kernel accepts, as it does for a server whose main thread is held. */
const silentServer = Effect.gen(function* () {
  const { address } = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
  if (address._tag !== 'InetAddressV4') return yield* Effect.die(new Error(`expected an IPv4 bound address, got ${address._tag}`))

  return `http://127.0.0.1:${String(address.port)}`
})

/** A home whose commands wait `busyWaitMs` for a busy server, with the environment and the output one of them runs on. */
const impatientHome = Effect.fn(function* (busyWaitMs: number) {
  const { fs, path, home } = yield* scratch
  const project = path.join(home, '..', 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* fs.makeDirectory(path.join(home, 'secrets'), { recursive: true })
  yield* fs.writeFileString(path.join(home, 'secrets', 'SERVER_OWNER'), 'owner-token\n', { mode: 0o600 })
  const tokens = [{ token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } }]
  yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ server: { busyWaitMs, tokens } }))
  const env = { HOME: home, NOTRECODE_HOME: home, NOTRECODE_PROJECT: project }

  return { home, environment: ConfigProvider.layer(ConfigProvider.fromEnv({ env })) }
})

describe('how long a command waits for a busy `notre serve`', () => {
  live(
    'it says on stderr that it waits, then stops with the next step instead of doing the work itself',
    () =>
      Effect.gen(function* () {
        const { home, environment } = yield* impatientHome(1_000)
        const output = yield* bufferedOutput
        const url = yield* silentServer
        yield* served.record({ home, url })
        // The read every command that would otherwise boot its own program makes.
        const stopped = yield* thinServerTarget({}).pipe(Effect.provide(Layer.merge(environment, output.layer)), Effect.flip)
        assert.strictEqual(stopped.code, 'timeout')
        assert.include(stopped.message, url)
        assert.include(stopped.hint, 'Retry, or run `notre serve --restart`')
        assert.strictEqual(yield* output.stdout, '', 'a `--json` reader sees nothing of the wait')
        assert.lengthOf((yield* output.stderr).trim().split('\n'), 1)
        assert.include(yield* output.stderr, `${url} is busy`)
      }),
    // One second for the first `/health`, one for the connection at most, then the limit.
    10_000,
  )

  live(
    'it goes on as soon as the server answers',
    () =>
      Effect.gen(function* () {
        const { home, environment } = yield* impatientHome(8_000)
        const output = yield* bufferedOutput
        const free = yield* Deferred.make<void>()
        const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
        yield* server.serve(Effect.as(Deferred.await(free), HttpServerResponse.empty({ status: 200 })))
        const url = HttpServer.formatAddress(server.address)
        yield* served.record({ home, url })
        // The server frees up once the command has said that it waits.
        const said = Layer.effect(
          Output,
          Effect.map(Output, out => ({ ...out, status: (text?: string) => Effect.andThen(out.status(text), Deferred.succeed(free, undefined)) })),
        ).pipe(Layer.provide(output.layer))
        assert.deepStrictEqual(yield* served.liveOrigin(home).pipe(Effect.provide(Layer.merge(environment, said))), Option.some(url))
        assert.include(yield* output.stderr, 'is busy')
      }),
    // The line comes at half the limit, four seconds in.
    15_000,
  )
})

describe('whether the recorded `notre serve` is alive', () => {
  live(
    'a server that accepts the connection but does not answer in time is alive, and not yet serving',
    () =>
      Effect.gen(function* () {
        const { home } = yield* scratch
        const url = yield* silentServer
        yield* served.record({ home, url })
        const found = yield* served.liveServer(home)
        assert.isTrue(Option.isSome(found), 'a busy server is still this home’s server')
        assert.isFalse(Option.getOrThrow(found).answered)
        assert.isTrue(Option.isNone(yield* served.servingServer(home)), 'a restart keeps waiting until the next server answers')
      }),
    // Two reads, each waiting out the one second `/health` gets.
    10_000,
  )

  live(
    'a closed port is no server, even while the recorded pid lives',
    () =>
      Effect.gen(function* () {
        const { home } = yield* scratch
        const url = yield* Effect.scoped(silentServer)
        yield* served.record({ home, url })
        assert.isTrue(Option.isNone(yield* served.liveServer(home)))
      }),
    10_000,
  )

  live(
    'a dead pid is no server, even when something listens on its port',
    () =>
      Effect.gen(function* () {
        const { fs, home, recordFile } = yield* scratch
        yield* served.record({ home, url: yield* silentServer })
        const mine = decode(yield* fs.readFileString(recordFile))
        // Above the highest pid Linux and macOS hand out, so no process has it.
        yield* fs.writeFileString(recordFile, JSON.stringify({ ...mine, pid: 2_147_483_646 }))
        assert.isTrue(Option.isNone(yield* served.liveServer(home)))
      }),
    10_000,
  )
})

/** The password the server that died recorded, and the owner's lasting token `impatientHome` keeps. */
const minted = 'password-of-the-recorded-server'
const ownerToken = 'owner-token'

/**
 * A program on the recorded address that keeps every byte it is sent. `proof` is what it answers `/health` with beside a
 * 200: nothing, something made up, or the real answer.
 */
const listener = Effect.fn(function* (proof: (requestUrl: string) => Effect.Effect<string | undefined>) {
  const received = yield* Ref.make<ReadonlyArray<string>>([])
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
      yield* Ref.update(received, all => [...all, `${request.method} ${request.url} ${JSON.stringify(request.headers)} ${body}`])
      const answer = yield* proof(request.url)

      return HttpServerResponse.text(JSON.stringify(answer === undefined ? { status: 'ok' } : { status: 'ok', proof: answer }))
    }),
  )

  return { url: HttpServer.formatAddress(server.address), received: Ref.get(received) }
})

/** The listener was asked, and nothing it was sent holds a secret of this home. */
const heardNoSecret = (received: ReadonlyArray<string>) => {
  assert.isNotEmpty(received, 'the command did ask who listens')
  for (const secret of [minted, ownerToken, 'authorization']) assert.notInclude(received.join('\n'), secret)
}

describe('a command sends a secret only to a server that proved who it is', () => {
  live(
    'another program on the recorded port, with the recorded pid alive, receives nothing it can use',
    () =>
      Effect.gen(function* () {
        const { home, environment } = yield* impatientHome(1_000)
        const fake = yield* listener(() => Effect.succeed(undefined))
        for (const password of [minted, undefined]) {
          yield* served.record({ home, url: fake.url, ...(password === undefined ? {} : { password }) })
          // Without an address, and with the recorded one named by hand: naming it does not make it trusted.
          for (const target of [{}, { url: fake.url }]) {
            const refused = yield* thinServerTarget(target).pipe(Effect.provide(environment), Effect.flip)
            assert.strictEqual(refused.code, 'server_unproven')
            assert.include(refused.message, 'did not prove')
            assert.include(refused.hint, 'notre serve --restart')
          }
        }
        heardNoSecret(yield* fake.received)
      }),
    10_000,
  )

  live(
    'a made-up proof is refused too, once the wait for a server that is starting ends',
    () =>
      Effect.gen(function* () {
        const { home, environment } = yield* impatientHome(1_000)
        const output = yield* bufferedOutput
        const fake = yield* listener(() => Effect.succeed('0'.repeat(64)))
        yield* served.record({ home, url: fake.url, password: minted })
        const refused = yield* thinServerTarget({}).pipe(Effect.provide(Layer.merge(environment, output.layer)), Effect.flip)
        assert.strictEqual(refused.code, 'timeout')
        heardNoSecret(yield* fake.received)
      }),
    10_000,
  )

  live(
    'the server that recorded itself is believed, and gets its own password, never the owner token',
    () =>
      Effect.gen(function* () {
        const { home, environment } = yield* impatientHome(1_000)
        const server = yield* listener(url => HealthProof.answer(minted, url))
        yield* served.record({ home, url: server.url, password: minted })
        const target = Option.getOrThrow(yield* thinServerTarget({}).pipe(Effect.provide(environment)))
        assert.strictEqual(target.url, server.url)
        assert.strictEqual(target.token, minted)
        const again = target.provenToken ?? Effect.die(new Error('a stream of this home proves its server again'))
        assert.deepStrictEqual(yield* again, Option.some(minted))
        // Another program at the same address, and this home's server at another one: neither gets a token there.
        const fake = yield* listener(() => Effect.succeed(undefined))
        yield* served.record({ home, url: fake.url, password: minted })
        assert.deepStrictEqual(yield* again, Option.none())
        const moved = yield* listener(url => HealthProof.answer(minted, url))
        yield* served.record({ home, url: moved.url, password: minted })
        assert.deepStrictEqual(yield* again, Option.none())
        heardNoSecret(yield* fake.received)
        heardNoSecret(yield* server.received)
      }),
    10_000,
  )

  live(
    'a successor that answers before it recorded itself is waited for, not refused',
    () =>
      Effect.gen(function* () {
        const { home, environment } = yield* impatientHome(5_000)
        const output = yield* bufferedOutput
        const asked = yield* Deferred.make<void>()
        const successor = yield* listener(url => Effect.andThen(Deferred.succeed(asked, undefined), HealthProof.answer('password-of-the-successor', url)))
        yield* served.record({ home, url: successor.url, password: minted })
        const waiting = yield* Effect.forkChild(thinServerTarget({}).pipe(Effect.provide(Layer.merge(environment, output.layer))))
        yield* Deferred.await(asked)
        yield* served.record({ home, url: successor.url, password: 'password-of-the-successor' })
        assert.strictEqual(Option.getOrThrow(yield* Fiber.join(waiting)).token, 'password-of-the-successor')
      }),
    10_000,
  )
})

live(
  'web login points from a stale default home to the sibling that answers health checks',
  () =>
    Effect.gen(function* () {
      const { home, fs, path } = yield* scratch
      const { url, received } = yield* listener(() => Effect.succeed(undefined))
      const sibling = path.join(home, '.notrecode-serve')
      const current = path.join(home, '.notrecode', 'servers')
      yield* fs.makeDirectory(current, { recursive: true })
      const stale = { schema: 3, pid: 2147483647, url, startedAt: 0, safe: false, safeHint: null }
      yield* fs.writeFileString(path.join(current, 'served.json'), JSON.stringify(stale))
      yield* served.record({ home: sibling, url })
      const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } }))
      const failure = yield* served.requireOrigin.pipe(Effect.provide(environment), Effect.flip)
      assert.include(failure.hint, `NOTRECODE_HOME=${sibling} notre web sign-in`)
      assert.lengthOf(yield* received, 1)
    }),
  10_000,
)
