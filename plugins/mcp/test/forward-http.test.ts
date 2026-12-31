import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { makeKernel } from '@notrecode/kernel/kernel'
import { layerStaticTokens, makeNodeHttpServer } from '@notrecode/transport'
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Queue, Schema, Scope, Stream } from 'effect'
import { HttpClient, HttpClientRequest, HttpServer, HttpServerRequest } from 'effect/http'
import { forwardHttp, type ForwardHttpOptions } from '../src/forward-http.ts'
import { forwardedCallerHeader } from '../src/forward.ts'
import { makeHttpApp, mcpPlugin } from '../src/index.ts'
import { withHealth } from './fixtures/health.ts'
import { journalPlugin } from './fixtures/journal.ts'
import { services } from './harness.ts'

/**
 * The address a session keeps, in front of real MCP endpoints that stop and come back on another port. Every wait is on
 * a signal: a call "waits for the server" once the forwarder read the home's record again after its connection was refused.
 */

/** Above every pid macOS and Linux give out. */
const deadPid = 2 ** 30

/** What the session's CLI sends to its own address. Servers never see it, and never the owner's token either. */
const pass = 'test-session-pass'
const ownerToken = 'test-token-owner'
const owner = { id: 'owner', kind: 'human' as const }

const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String, Schema.Null])),
  method: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(
    Schema.Struct({
      isError: Schema.optionalKey(Schema.Boolean),
      content: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) }))),
      tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
    }),
  ),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
})
type Message = typeof Message.Type
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Message))
const messagesIn = (text: string): ReadonlyArray<Message> =>
  text.trimStart().startsWith('{')
    ? [decodeMessage(text)]
    : text
        .split('\n')
        .filter(line => line.startsWith('data:') && line.length > 6)
        .map(line => decodeMessage(line.slice(5)))

const textOf = (message: Message | undefined) => message?.result?.content?.map(part => part.text).join('') ?? ''

/** One home, the forwarder in front of it, and servers that come and go. */
const installation = (options: Partial<Omit<ForwardHttpOptions, 'home' | 'pass'>> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'forward-http-' })
    const served = path.join(home, 'servers', 'served.json')
    yield* fs.makeDirectory(path.dirname(served))
    yield* fs.makeDirectory(path.join(home, 'secrets'))
    yield* fs.writeFileString(path.join(home, 'secrets', 'SERVER_OWNER'), ownerToken)

    /** Offered on every read of the home's record: one read per attempt to reach the server. */
    const looked = yield* Queue.sliding<void>(1)
    const watched: FileSystem.FileSystem = {
      ...fs,
      readFileString: (file, encoding) => Effect.andThen(file === served ? Queue.offer(looked, undefined) : Effect.void, fs.readFileString(file, encoding)),
    }
    /** Two more attempts were made, so the one before the last was refused. */
    const waiting = Queue.clear(looked).pipe(Effect.andThen(Queue.take(looked)), Effect.andThen(Queue.take(looked)))

    /** Nothing is held any more: a whole second passed without an attempt. */
    const quiet = Queue.take(looked).pipe(Effect.timeoutOption('1 second'), Effect.repeat({ until: Option.isNone }))

    let started = 0
    /**
     * A server that takes only the password it minted, recorded under this process's pid; `recorded` changes what the
     * record says, as the one of a server that died does. `received` is every credential it was sent, `paths` every path
     * it was asked. `impostor` answers `/health` as any other program would: without a proof.
     */
    const start = (plugin: ReturnType<typeof journalPlugin>, recorded: { readonly pid?: number; readonly password?: string } = {}, impostor = false) =>
      Effect.gen(function* () {
        const scope = yield* Effect.acquireRelease(Scope.make(), each => Scope.close(each, Exit.void))
        const password = `server-password-${++started}`
        const received: Array<string> = []
        const paths: Array<string> = []
        const url = yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false, callerWrites: 'guards' }), plugin])
          const app = yield* makeHttpApp({ kernel, onBehalfOf: owner, path: '/mcp' }).pipe(
            Effect.provide(layerStaticTokens(new Map([[password, { participant: owner, scope: {}, owner: true }]]))),
          )
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1', gracefulShutdownTimeout: '1 millis' })
          yield* server.serve(
            Effect.andThen(
              Effect.map(HttpServerRequest.HttpServerRequest, request => {
                paths.push(request.url.split('?')[0] ?? '')
                if (request.headers.authorization !== undefined) received.push(request.headers.authorization)
              }),
              withHealth(impostor ? 'a guess' : password, app),
            ),
          )

          return HttpServer.formatAddress(server.address)
        }).pipe(Scope.provide(scope))
        const record = (says: { readonly pid?: number; readonly password?: string } = {}) =>
          fs.writeFileString(served, JSON.stringify({ url, pid: host.pid, password, ...says }))
        yield* record(recorded)

        return { password, received, paths, record, stop: Scope.close(scope, Exit.void) }
      })

    /** Another session's forwarder on the same home. */
    const session = Effect.gen(function* () {
      const app = yield* forwardHttp({ home, pass, keptAfter: '1 millis', ...options }).pipe(Effect.provideService(FileSystem.FileSystem, watched))
      const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1', gracefulShutdownTimeout: '1 millis' })
      yield* server.serve(app)
      const url = `${HttpServer.formatAddress(server.address)}/mcp`
      const client = yield* HttpClient.HttpClient

      const send = (id: number, method: string, params: Record<string, Schema.Json> = {}, bearer = pass, claim?: string) =>
        client.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${bearer}`,
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': '2026-07-28',
              'mcp-method': method,
              ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
              ...(claim === undefined ? {} : { [forwardedCallerHeader]: claim }),
            }),
            HttpClientRequest.bodyText(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                method,
                params: {
                  ...params,
                  _meta: {
                    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                    'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '0' },
                    'io.modelcontextprotocol/clientCapabilities': {},
                  },
                },
              }),
              'application/json',
            ),
          ),
        )
      const ask = (id: number, method: string, params: Record<string, Schema.Json> = {}, bearer = pass, claim?: string) =>
        Effect.gen(function* () {
          const response = yield* send(id, method, params, bearer, claim)
          const messages = messagesIn(yield* response.text)

          return { status: response.status, message: messages.find(each => each.method === undefined) }
        })
      return { send, ask, call: (id: number, name: string) => Effect.map(ask(id, 'tools/call', { name, arguments: {} }), each => each.message) }
    })

    return { fs, answers: path.join(home, 'cache', 'mcp-answers.json'), waiting, quiet, start, session }
  })

const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof services>> | HttpClient.HttpClient | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(Layer.merge(services(), NodeHttpClient.layerNodeHttpOptions({ keepAlive: false }))))

const says = (text: string) => journalPlugin({ read: Effect.succeed(text), write: Effect.succeed(text) })

describe('the MCP address a session keeps', () => {
  it.live('a call made while no server runs waits, and the next server runs it once at its new address', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const first = yield* home.start(says('first'))
        assert.strictEqual(textOf(yield* session.call(1, 'journal.read')), '"first"')
        yield* first.stop
        let written = 0
        const pending = yield* Effect.forkChild(session.call(2, 'journal.write'))
        yield* home.waiting
        yield* home.start(journalPlugin({ read: Effect.succeed('second'), write: Effect.sync(() => `write ${++written}`) }))
        assert.strictEqual(textOf(yield* Fiber.join(pending)), '"write 1"')
        assert.strictEqual(written, 1)
      }),
    ),
  )

  it.live('an answer over the 1 MiB request limit arrives whole, not as lost', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const large = 'x'.repeat(4_000_000)
        yield* home.start(says(large))
        assert.strictEqual(textOf(yield* session.call(1, 'journal.write')), JSON.stringify(large))
      }),
    ),
  )

  it.live('an answer over 32 MiB names its next step instead of saying the server stopped', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        yield* home.start(journalPlugin({ read: Effect.sync(() => 'x'.repeat(33 * 1024 * 1024)), write: Effect.succeed('small') }))
        const answer = yield* session.call(1, 'journal.read')
        assert.isTrue(answer?.result?.isError)
        assert.include(textOf(answer), 'larger than 32 MiB')
        assert.include(textOf(answer), 'Narrow the call')
        assert.notInclude(textOf(answer), 'stopped')
        assert.strictEqual(textOf(yield* session.call(2, 'journal.write')), '"small"')
      }),
    ),
  )

  it.live('nothing is sent to a program that listens where a dead server was', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation({ callWait: '1 second' })
        const session = yield* home.session
        let reached = 0
        const heard = Effect.sync(() => `heard ${++reached}`)
        yield* home.start(journalPlugin({ read: heard, write: heard }), { pid: deadPid })
        const answer = yield* session.call(1, 'journal.write')
        assert.include(textOf(answer), 'was never sent')
        assert.strictEqual(reached, 0)
        yield* home.start(says('alive'))
        assert.strictEqual(textOf(yield* session.call(2, 'journal.read')), '"alive"')
      }),
    ),
  )

  it.live('a write whose server stopped under it is never sent again, and says that it may have happened', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        let written = 0
        const running = yield* Deferred.make<void>()
        const write = Effect.suspend(() => {
          written += 1
          return Effect.andThen(Deferred.succeed(running, undefined), Effect.never)
        })
        const first = yield* home.start(journalPlugin({ read: Effect.succeed('first'), write }))
        yield* session.ask(1, 'tools/list')
        const pending = yield* Effect.forkChild(session.call(2, 'journal.write'))
        yield* Deferred.await(running)
        yield* first.stop
        yield* home.start(journalPlugin({ read: Effect.succeed('second'), write: Effect.sync(() => `write ${++written}`) }))
        const answer = yield* Fiber.join(pending)
        assert.isTrue(answer?.result?.isError)
        assert.include(textOf(answer), 'It was not sent again')
        assert.strictEqual(textOf(yield* session.call(3, 'journal.read')), '"second"')
        assert.strictEqual(written, 1)
      }),
    ),
  )

  it.live('a write that waited, was taken and lost its server is not called "never sent"', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const running = yield* Deferred.make<void>()
        const pending = yield* Effect.forkChild(session.call(1, 'journal.write'))
        yield* home.waiting
        const first = yield* home.start(journalPlugin({ read: Effect.succeed(''), write: Effect.andThen(Deferred.succeed(running, undefined), Effect.never) }))
        yield* Deferred.await(running)
        yield* first.stop
        const answer = textOf(yield* Fiber.join(pending))
        assert.include(answer, 'It may or may not have taken effect')
        assert.notInclude(answer, 'never sent')
      }),
    ),
  )

  it.live('a read whose server stopped under it is asked again of the next one', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const running = yield* Deferred.make<void>()
        const read = Effect.andThen(Deferred.succeed(running, undefined), Effect.never)
        const first = yield* home.start(journalPlugin({ read, write: Effect.succeed('') }))
        yield* session.ask(1, 'tools/list')
        const pending = yield* Effect.forkChild(session.call(2, 'journal.read'))
        yield* Deferred.await(running)
        yield* first.stop
        yield* home.start(says('second'))
        assert.strictEqual(textOf(yield* Fiber.join(pending)), '"second"')
      }),
    ),
  )

  it.live('a waiting write its client cancels is dropped: the next server never runs it', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const pending = yield* Effect.forkChild(session.call(1, 'journal.write'))
        yield* home.waiting
        const cancel = yield* Effect.forkChild(session.ask(2, 'notifications/cancelled', { requestId: 1 }))
        yield* home.waiting
        let written = 0
        yield* home.start(journalPlugin({ read: Effect.succeed('second'), write: Effect.sync(() => `write ${++written}`) }))
        const answer = yield* Fiber.join(pending)
        yield* Fiber.join(cancel)
        assert.isUndefined(answer?.result, 'a cancelled call has no result')
        assert.strictEqual(textOf(yield* session.call(3, 'journal.read')), '"second"')
        assert.strictEqual(written, 0)
      }),
    ),
  )

  it.live('a waiting write whose client went away is dropped: the next server never runs it', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const pending = yield* Effect.forkChild(session.call(1, 'journal.write'))
        yield* home.waiting
        yield* Fiber.interrupt(pending)
        // A call still held looks for the server every 250 ms, so this only ends once nothing is held.
        yield* home.quiet
        let written = 0
        yield* home.start(journalPlugin({ read: Effect.succeed('second'), write: Effect.sync(() => `write ${++written}`) }))
        assert.strictEqual(textOf(yield* session.call(2, 'journal.read')), '"second"')
        assert.strictEqual(written, 0)
      }),
    ),
  )

  it.live('a call no server takes in time says that it changed nothing and to call again', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation({ callWait: '300 millis' })
        const session = yield* home.session
        const answer = yield* session.call(1, 'journal.write')
        assert.isTrue(answer?.result?.isError)
        assert.include(textOf(answer), 'never sent and changed nothing')
        assert.include(textOf(answer), 'call it again')
      }),
    ),
  )

  it.live('a call whose record names a server that died says so, and to start one', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation({ callWait: '300 millis' })
        const session = yield* home.session
        const server = yield* home.start(says('gone'), { pid: deadPid })
        yield* server.stop
        const answer = yield* session.call(1, 'journal.write')
        assert.isTrue(answer?.result?.isError)
        assert.include(textOf(answer), `notre serve (pid ${String(deadPid)}) is no longer running`)
        assert.include(textOf(answer), 'never sent and changed nothing')
        assert.include(textOf(answer), 'Start it with `notre serve`')
      }),
    ),
  )

  it.live("a session that starts while no server runs lists the last server's tools", () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation({ wait: '300 millis' })
        const earlier = yield* home.session
        const claim = (thread: string, include?: string) =>
          encodeURIComponent(JSON.stringify({ scope: { thread }, ...(include === undefined ? {} : { include: [include] }) }))
        const first = yield* home.start(says('first'))
        const listed = yield* earlier.ask(1, 'tools/list', {}, pass, claim('one'))
        const names = listed.message?.result?.tools?.map(tool => tool.name) ?? []
        assert.includeMembers([...names], ['journal.read', 'journal.write'])
        yield* first.stop
        const keptFile = yield* home.fs.readFileString(home.answers)
        for (const secret of [pass, ownerToken, first.password]) assert.notInclude(keptFile, secret)

        const born = yield* home.session
        const kept = yield* born.ask(7, 'tools/list', {}, pass, claim('two'))
        assert.strictEqual(kept.message?.id, 7)
        assert.deepStrictEqual(
          kept.message?.result?.tools?.map(tool => tool.name),
          names,
        )
        assert.strictEqual((yield* born.ask(9, 'tools/list', {}, pass, claim('two', 'journal.read'))).status, 503)
      }),
    ),
  )

  it.live("a claim's only lists just that operation, a call to another is not run, and a claim-less list keeps the normal list", () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        let written = 0
        const server = yield* home.start(journalPlugin({ read: Effect.succeed('first'), write: Effect.sync(() => `write ${++written}`) }))
        const only = encodeURIComponent(JSON.stringify({ scope: { thread: 'only' }, only: ['journal.read'] }))

        const listed = yield* session.ask(1, 'tools/list', {}, pass, only)
        assert.deepStrictEqual(
          listed.message?.result?.tools?.map(tool => tool.name),
          ['journal.read'],
        )

        const refused = yield* session.ask(2, 'tools/call', { name: 'journal.write', arguments: {} }, pass, only)
        assert.strictEqual(written, 0, 'a call outside the claim does not run')
        assert.isTrue(refused.message?.error !== undefined || refused.message?.result?.isError === true, JSON.stringify(refused.message))

        const plain = yield* session.ask(3, 'tools/list', {}, pass)
        assert.includeMembers([...(plain.message?.result?.tools?.map(tool => tool.name) ?? [])], ['journal.read', 'journal.write'])
        yield* server.stop
      }),
    ),
  )

  it.live('the notification stream stays open across restarts and says that the tools may have changed', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation({ keepAlive: '50 millis' })
        const session = yield* home.session
        const first = yield* home.start(says('first'))
        const seen = yield* Queue.unbounded<string>()
        const response = yield* session.send(1, 'subscriptions/listen', { notifications: { toolsListChanged: true } })
        yield* response.stream.pipe(
          Stream.decodeText(),
          Stream.runForEach(chunk =>
            Queue.offerAll(
              seen,
              messagesIn(chunk).map(each => each.method ?? 'answer'),
            ),
          ),
          Effect.ensuring(Queue.offer(seen, 'closed')),
          Effect.forkScoped,
        )
        assert.strictEqual(yield* Queue.take(seen), 'notifications/subscriptions/acknowledged')
        yield* first.stop
        const second = yield* home.start(says('second'))
        assert.strictEqual(yield* Queue.take(seen), 'notifications/tools/list_changed')
        yield* second.stop
        yield* home.start(says('third'))
        assert.strictEqual(yield* Queue.take(seen), 'notifications/tools/list_changed')
        assert.strictEqual(yield* Queue.size(seen), 0)
      }),
    ),
  )

  it.live('a server that restarts with another password is reached without the session noticing', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const first = yield* home.start(says('first'))
        assert.strictEqual(textOf(yield* session.call(1, 'journal.read')), '"first"')
        yield* first.stop
        const second = yield* home.start(says('second'))
        assert.strictEqual(textOf(yield* session.call(2, 'journal.read')), '"second"')
        assert.deepStrictEqual(new Set(first.received), new Set([`Bearer ${first.password}`]))
        assert.deepStrictEqual(new Set(second.received), new Set([`Bearer ${second.password}`]))
      }),
    ),
  )

  it.live('a program that answers at the address of a server still recorded as running is sent no password and no call', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation({ callWait: '1 second' })
        const session = yield* home.session
        const other = yield* home.start(says('other program'), {}, true)
        assert.include(textOf(yield* session.call(1, 'journal.write')), 'was never sent')
        assert.deepStrictEqual(other.received, [])
        assert.deepStrictEqual(new Set(other.paths), new Set(['/health']))
        yield* home.start(says('alive'))
        assert.strictEqual(textOf(yield* session.call(2, 'journal.read')), '"alive"')
      }),
    ),
  )

  it.live('a server proves itself once, not before every call', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const server = yield* home.start(says('first'))
        yield* session.call(1, 'journal.read')
        yield* session.call(2, 'journal.read')
        assert.deepStrictEqual(server.paths, ['/health', '/mcp', '/mcp'])
      }),
    ),
  )

  it.live('a write refused by a server whose password is not recorded yet runs once, when it is', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        let written = 0
        const server = yield* home.start(journalPlugin({ read: Effect.succeed(''), write: Effect.sync(() => `write ${++written}`) }), {
          password: 'of-the-server-before',
        })
        const pending = yield* Effect.forkChild(session.call(1, 'journal.write'))
        yield* home.waiting
        assert.strictEqual(written, 0)
        assert.deepStrictEqual(server.received, [], 'the password of the server before is not sent to this one')
        yield* server.record()
        assert.strictEqual(textOf(yield* Fiber.join(pending)), '"write 1"')
        assert.strictEqual(written, 1)
      }),
    ),
  )

  it.live('with two servers on one home, each address gets its own password and never the other one', () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const terminal = yield* home.start(says('terminal'))
        const serve = yield* home.start(says('serve'))
        for (const [server, name] of [
          [serve, 'serve'],
          [terminal, 'terminal'],
          [serve, 'serve'],
        ] as const) {
          yield* server.record()
          assert.strictEqual(textOf(yield* session.call(1, 'journal.read')), `"${name}"`)
        }
        assert.deepStrictEqual(new Set(serve.received), new Set([`Bearer ${serve.password}`]))
        assert.deepStrictEqual(new Set(terminal.received), new Set([`Bearer ${terminal.password}`]))
      }),
    ),
  )

  it.live("only the session's own password opens its address, and nothing else reaches the server", () =>
    run(
      Effect.gen(function* () {
        const home = yield* installation()
        const session = yield* home.session
        const server = yield* home.start(says('first'))
        for (const other of ['test-token-unknown', ownerToken, server.password])
          assert.strictEqual((yield* session.ask(1, 'tools/list', {}, other)).status, 401)
        assert.deepStrictEqual(server.received, [])
      }),
    ),
  )
})
