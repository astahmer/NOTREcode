import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, type FileSystem, Path, Ref, Schema, Scope } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { eventually } from './shared-server.ts'

/**
 * `notre tui --url <address>` drives only a server this installation may send a credential to: this machine's own
 * (a loopback address on the port this installation serves) or one `notre servers add` paired (owner, ask 8bay432s,
 * 2026-12-22). Any other address is refused before a connection carrying a credential is opened, in one message that
 * names the address, says it is not paired and gives the command that pairs it; no token is printed or sent.
 *
 * Every case below is a real command on a scratch home, and the listener is a real socket: the proof that nothing
 * arrived is a connection count, not a log line.
 */

/** One case, on the platform a listening socket needs. */
const live = (name: string, test: () => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * A listener on an ephemeral loopback address, and how many connections reached it: what a refusal must leave at zero. A
 * raw socket, so even the TCP connect a WebSocket client makes is one arrival.
 *
 * Its close is started and never awaited: the platform's server only closes the connections it kept for itself, so a
 * `close()` behind the one this test opens waits instead of returning. That is the server's business, not the case's.
 */
const listener = Effect.gen(function* () {
  const scope = yield* Scope.make()
  const connections = yield* Ref.make(0)
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.provideService(Scope.Scope, scope))
  yield* server
    .run(() =>
      Effect.andThen(
        Ref.update(connections, count => count + 1),
        Effect.never,
      ),
    )
    .pipe(Effect.provideService(Scope.Scope, scope), Effect.forkIn(scope))
  // Started when the case ends and never awaited: a detached fiber closes the socket, and the case is not its hostage.
  yield* Effect.addFinalizer(() => Effect.forkDetach(Scope.close(scope, Exit.void)).pipe(Effect.asVoid))
  const address = server.address
  if (address._tag !== 'InetAddressV4') return yield* Effect.die(new Error(`expected an IPv4 bound address, got ${address._tag}`))

  return { url: `http://127.0.0.1:${String(address.port)}`, connections: Ref.get(connections) }
})

/** A port nothing listens on: bound at 0 and released, so an address naming it is this machine's own and refuses at once. */
const freePort = Effect.scoped(
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
    const address = server.address
    if (address._tag !== 'InetAddressV4') return yield* Effect.die(new Error(`expected an IPv4 bound address, got ${address._tag}`))

    return address.port
  }),
)

/**
 * One connection of this test's own, which `listener` answers nothing: it settles by its own bound, and the connection it
 * opened is what proves a count of zero above was no arrival, not a listener that counts nothing.
 */
const knock = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    yield* client.execute(HttpClientRequest.get(`${url}/health`)).pipe(Effect.timeoutOption('1 second'), Effect.ignore)
  }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp))

/** The settings `notre` reads before it boots: the one file a scratch home holds. */
const settings = (dirs: Scratch, config: Schema.Json) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    return yield* dirs.writeFile(path.join(dirs.home, 'config.json'), JSON.stringify(config, null, 2))
  })

describe('notre tui --url drives only a server this installation is paired with, or its own', () => {
  live(
    'an address this installation never paired is refused, and nothing arrives there',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const remote = yield* listener
        const credential = 'a-token-this-installation-holds'
        const refused = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['tui', '--url', remote.url],
          env: { NOTRECODE_TOKEN: credential },
        })

        assert.isFalse(refused.success, 'an unpaired address is not driven, even with a token exported')
        assert.strictEqual(refused.exitCode, 2, 'the command exits non-zero')
        const message = refused.failure?.message ?? ''
        const hint = refused.failure?.hint ?? ''
        assert.include(message, remote.url, 'the message names the address')
        assert.include(message, 'not a server this installation is paired with', 'and that it is not paired')
        assert.include(hint, `notre servers add <name> ${remote.url} --code <code>`, 'the exact command to copy, with the address in it')
        assert.include(hint, 'notre web sign-in', 'and where its code comes from')
        assert.notInclude(refused.output, credential, 'no credential is printed for an address that is not paired')
        assert.strictEqual(yield* remote.connections, 0, 'nothing reached the address')

        yield* knock(remote.url)
        assert.strictEqual(
          yield* eventually(
            Effect.map(remote.connections, count => (count > 0 ? count : undefined)),
            'the listener counted no connection at all, so it cannot prove the refusal opened none',
          ),
          1,
          'only this test connected',
        )
      }),
    // One in-process `notre tui` that reads the pairing store, and one socket of this test's own.
    60_000,
  )

  live(
    'this machine’s own server is still reached on the port this installation serves',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const port = yield* freePort
        yield* settings(dirs, { server: { port } })
        const url = `http://127.0.0.1:${String(port)}`
        const reached = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['tui', '--url', url],
          env: { NOTRECODE_TOKEN: 'own-server-token' },
        })

        assert.isFalse(reached.success, 'nothing listens on that port anymore')
        assert.notInclude(reached.failure?.message ?? '', 'paired', 'its own server is never asked for a pairing')
        assert.include(reached.failure?.message ?? '', url, 'the address that did not answer')
        assert.include(reached.failure?.message ?? '', 'did not answer', 'the command called it, which is what pairing allows')
        assert.strictEqual(reached.failure?.code, 'server_unreachable')
      }),
    // One thin probe of a dead port, then one in-process `notre tui` that boots the installation's runtime.
    60_000,
  )

  live(
    'a paired server keeps working as now, however its address was pasted',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // What `notre servers add` stored for a `notre serve` that answered that port once; nothing listens there now, so the
        // command reaches the connection and stops there instead of drawing a session.
        yield* settings(dirs, {
          plugins: {
            builtin: { 'paired-servers': { enabled: true, config: { servers: [{ name: 'vps', url: 'http://LOCALHOST:1/', token: 'secret:SERVER_VPS' }] } } },
          },
        })
        const driven = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['tui', '--url', 'http://localhost:1'],
          env: { NOTRECODE_SECRET_SERVER_VPS: 'paired-session-token' },
        })

        assert.notInclude(driven.output, 'not a server this installation is paired with', 'the pairing answered for that address')
        assert.include(driven.failure?.message ?? '', 'did not answer', 'the command called it, which is what a pairing allows')
        assert.strictEqual(driven.failure?.code, 'server_unreachable')
        assert.notInclude(driven.output, 'paired-session-token', 'the pairing’s token is never printed')
      }),
    // One thin probe of a dead port, then one in-process `notre tui` that boots the installation's runtime.
    60_000,
  )

  live(
    'an address that is not a URL gets its own message, with an example',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const refused = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tui', '--url', '127.0.0.1:7340'] })

        assert.isFalse(refused.success)
        assert.strictEqual(refused.exitCode, 2)
        assert.include(refused.failure?.message ?? '', '127.0.0.1:7340', 'the value it was given')
        assert.include(refused.failure?.message ?? '', 'is not an address', 'and what is wrong with it')
        assert.include(refused.failure?.message ?? '', 'http://127.0.0.1:7340', 'an example of the address it takes')
      }),
    // One in-process `notre` command that refuses in its own words, with an example.
    30_000,
  )
})
