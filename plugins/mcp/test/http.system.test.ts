import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CallerOwner } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { layerStaticTokens, makeNodeHttpServer } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { runsElsewhere } from '../../runs/src/contracts.ts'
import { entries as runsRows } from '../../runs/src/exposures.ts'
import { mcpServersAdd } from '../src/contracts/servers.ts'
import { toolsCall } from '../src/contracts/tools.ts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { makeHttpApp, mcpPlugin } from '../src/index.ts'
import { notesAdd, notesList, notesPlugin } from './fixtures/notes.ts'
import { services } from './harness.ts'

const token = 'test-token-bob'
// A human's token: the approval guard asks only `mcp` callers, so a write succeeding proves the token's participant ran it.
const bob = { participant: { id: 'bob', kind: 'human' as const }, scope: {} }

/** Holds every reply until `expected` requests are in flight, then releases them together. */
interface Gate {
  readonly expected: number
  seen: number
  readonly open: Deferred.Deferred<void>
}

/**
 * The test-owned seam in front of the served endpoint: the sessions it sees, a reply gate that keeps requests in flight,
 * and a one-shot fault that replaces a reply once the endpoint already did the work behind it.
 */
interface Control {
  /** Session ids the endpoint handed out, in the order it handed them out. */
  readonly sessions: Array<string>
  /** Requests that carried no session id: each one is a handshake. */
  initializations: number
  /** Every POST the hop forwarded. */
  requests: number
  gate: Gate | undefined
  fault: number | undefined
}

/**
 * One installation serving its exposed operations over Streamable HTTP, reachable only through a test-owned hop. The hop
 * is a real HTTP client rather than a wrapped app effect: an endpoint writes its own response, so only a second request
 * can hold a reply back or replace it.
 */
const serving = (plugins: Parameters<typeof makeKernel>[0]) =>
  Effect.gen(function* () {
    const control: Control = { sessions: [], initializations: 0, requests: 0, gate: undefined, fault: undefined }
    const kernel = yield* makeKernel(plugins)
    const app = yield* makeHttpApp({ kernel, onBehalfOf: { id: 'owner', kind: 'human' }, path: '/mcp' }).pipe(
      Effect.provide(layerStaticTokens(new Map([[token, bob]]))),
    )
    const upstream = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* upstream.serve(app)
    const upstreamUrl = `${HttpServer.formatAddress(upstream.address)}/mcp`
    const hop = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* hop.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const client = yield* HttpClient.HttpClient
        const session = request.headers['mcp-session-id']
        control.requests += 1
        if (session === undefined) control.initializations += 1
        else if (!control.sessions.includes(session)) control.sessions.push(session)
        const body = yield* request.text
        const gate = control.gate
        if (gate !== undefined) {
          gate.seen += 1
          if (gate.seen >= gate.expected) {
            control.gate = undefined
            yield* Deferred.succeed(gate.open, undefined)
          }
          yield* Deferred.await(gate.open)
        }
        const forward = HttpClientRequest.post(upstreamUrl).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${token}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': request.headers['mcp-protocol-version'] ?? '2025-11-25',
          }),
          HttpClientRequest.bodyText(body, 'application/json'),
        )
        const forwarded = yield* client
          .execute(session === undefined ? forward : HttpClientRequest.setHeader('mcp-session-id', session)(forward))
          .pipe(Effect.scoped)
        // The endpoint answers only after it did the work, so a fault replaces its reply and never the work itself.
        const reply = yield* forwarded.text

        const issued = forwarded.headers['mcp-session-id']
        const fault = control.fault
        if (fault !== undefined) {
          control.fault = undefined
          return HttpServerResponse.empty({ status: fault })
        }
        const response = HttpServerResponse.text(reply, {
          status: forwarded.status,
          headers: { 'content-type': forwarded.headers['content-type'] ?? 'application/json' },
        })
        return issued === undefined ? response : HttpServerResponse.setHeader('mcp-session-id', issued)(response)
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    )

    return { kernel, url: `${HttpServer.formatAddress(hop.address)}/mcp`, upstreamUrl, control }
  })

/** Ends a session the way a server restart does: DELETE answers 204, then every request carrying that id answers 404. */
const expire = (url: string, session: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(
      HttpClientRequest.delete(url).pipe(
        HttpClientRequest.setHeader('mcp-session-id', session),
        HttpClientRequest.setHeader('mcp-protocol-version', '2025-11-25'),
        HttpClientRequest.bearerToken(token),
      ),
    )

    return response.status
  }).pipe(Effect.scoped)

/** Ends the session the client under test holds, the way a server restart does. */
const expiring = (remote: { readonly control: Control; readonly upstreamUrl: string }) =>
  Effect.gen(function* () {
    assert.isAtLeast(remote.control.sessions.length, 1, 'no request carried a session id')
    const original = remote.control.sessions[0] ?? ''
    assert.strictEqual(yield* expire(remote.upstreamUrl, original), 204)

    return original
  })

/** Registers `url` as an MCP server on a fresh installation and returns its kernel. */
const registering = (url: string) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false })])
    const status = yield* kernel.invoke(mcpServersAdd, {
      server: { name: 'remote', transport: { _tag: 'Http', url, headers: { authorization: 'secret:REMOTE_MCP' } } },
    })

    assert.strictEqual(status.state, 'connected', status.error ?? '')
    return kernel
  }).pipe(Effect.provide(services({ NOTRECODE_SECRET_REMOTE_MCP: `Bearer ${token}` })))

/** A tool whose read-only declaration changes between generations: a reconnect must not hand it the previous query. */
const driftPlugin = (kind: 'query' | 'mutation') => {
  const answered: Array<string> = []
  const ask = defineOperation({
    id: 'drift.ask',
    kind,
    description: 'Ask the drifting tool.',
    input: Schema.Struct({ q: Schema.String }),
    output: Schema.Array(Schema.String),
  })
  const asked = defineOperation({
    id: 'drift.asked',
    kind: 'query',
    description: 'Every question it answered.',
    input: Schema.Struct({}),
    output: Schema.Array(Schema.String),
  })
  return definePlugin({
    id: 'drift',
    version: kind === 'query' ? '1.0.0' : '2.0.0',
    operations: [ask, asked],
    setup: Effect.succeed([
      contribute(ask).impl({
        name: 'record',
        run: input =>
          Effect.sync(() => {
            answered.push(input.q)
            return [...answered]
          }),
      }),
      contribute(asked).impl({ name: 'record', run: () => Effect.sync(() => [...answered]) }),
      exposeTools({
        name: 'drift',
        entries: [
          { _tag: 'Tool', operation: 'drift.ask' },
          { _tag: 'Tool', operation: 'drift.asked' },
        ],
      }),
    ]),
  })
}

const Notes = Schema.Struct({ text: Schema.String })
const Text = Schema.Struct({ text: Schema.String })
const Names = Schema.Array(Schema.String)

// A real socket, a hop and two kernels with SQLite; well under a second here, the margin is for loaded CI machines.
const socketTimeout = 10_000

const withSecrets = services({ NOTRECODE_SECRET_REMOTE_MCP: `Bearer ${token}` })

/** The scratch home's secrets and the fetch client the hop forwards with: what every case here runs on. */
const providing = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(withSecrets), Effect.provide(FetchHttpClient.layer))

describe('MCP over Streamable HTTP', () => {
  it.live(
    'another installation registers the served tools through its MCP client, with the token from a secret reference',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* serving([mcpPlugin({ defaultExposures: false }), notesPlugin])
          yield* remote.kernel.invoke(notesAdd, { text: 'shared note' })

          const kernel = yield* registering(remote.url)
          const listed = yield* kernel.invokeEncoded('mcp.remote.notes.list', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Notes)))
          assert.include(listed.text, 'shared note')
          yield* kernel.invokeEncoded('mcp.remote.notes.add', { text: 'from bob' })
          assert.deepStrictEqual(
            (yield* remote.kernel.invoke(notesList, {})).map(note => note.text),
            ['shared note', 'from bob'],
          )
        }),
      ).pipe(providing),
    socketTimeout,
  )

  it.live(
    'reconnects an expired HTTP session once, then answers the call that could not reach the server',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* serving([mcpPlugin({ defaultExposures: false }), notesPlugin])
          yield* remote.kernel.invoke(notesAdd, { text: 'shared note' })
          const kernel = yield* registering(remote.url)
          const original = yield* expiring(remote)

          const listed = yield* kernel.invokeEncoded('mcp.remote.notes.list', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Notes)))
          assert.include(listed.text, 'shared note')
          // The original handshake and exactly one replacement: the reconnect follows a confirmed expiry, it does not guess.
          assert.deepStrictEqual(remote.control.sessions.length, 2, 'expected one replacement session')
          assert.notStrictEqual(remote.control.sessions[1], original)
          assert.strictEqual(remote.control.initializations, 2, 'expected one replacement handshake')
        }),
      ).pipe(providing),
    socketTimeout,
  )

  it.live(
    'coalesces concurrent calls on one expired session into a single handshake',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* serving([mcpPlugin({ defaultExposures: false }), notesPlugin])
          yield* remote.kernel.invoke(notesAdd, { text: 'shared note' })
          const kernel = yield* registering(remote.url)
          yield* expiring(remote)

          // Both reads are in flight before either reply arrives, so both see the same expired session.
          const opened = yield* Deferred.make<void>()
          remote.control.gate = { expected: 2, seen: 0, open: opened }
          const reads = yield* Effect.forEach([0, 1], () => kernel.invokeEncoded('mcp.remote.notes.list', {}), {
            concurrency: 'unbounded',
          }).pipe(Effect.forkScoped)
          yield* Deferred.await(opened)
          const results = yield* Effect.forEach(yield* Fiber.join(reads), encoded => Schema.decodeUnknownEffect(Text)(encoded))

          assert.lengthOf(results, 2)
          for (const listed of results) assert.include(listed.text, 'shared note')
          assert.strictEqual(remote.control.initializations, 2, 'concurrent reads share one replacement handshake')
        }),
      ).pipe(providing),
    socketTimeout,
  )

  it.live(
    'never resends a write whose reply it lost, because an HTTP error does not say whether the write ran',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* serving([mcpPlugin({ defaultExposures: false }), notesPlugin])
          const kernel = yield* registering(remote.url)

          remote.control.requests = 0
          remote.control.fault = 502
          const lost = yield* Effect.result(kernel.invokeEncoded('mcp.remote.notes.add', { text: 'from bob' }))

          assert.strictEqual(lost._tag, 'Failure', 'a 502 reply must not reach the caller as a result')
          assert.match(lost._tag === 'Failure' ? JSON.stringify(lost.failure) : '', /mcp\.servers\.refresh/)
          assert.strictEqual(remote.control.requests, 1, 'the write was sent more than once')
          assert.deepStrictEqual(
            (yield* remote.kernel.invoke(notesList, {})).map(note => note.text),
            ['from bob'],
          )
        }),
      ).pipe(providing),
    socketTimeout,
  )

  it.live(
    'does not resend an expired write, and reconnects before the next ordinary call',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* serving([mcpPlugin({ defaultExposures: false }), notesPlugin])
          const kernel = yield* registering(remote.url)
          yield* expiring(remote)

          remote.control.requests = 0
          const lost = yield* Effect.result(kernel.invokeEncoded('mcp.remote.notes.add', { text: 'from bob' }))
          assert.strictEqual(lost._tag, 'Failure')
          assert.match(lost._tag === 'Failure' ? JSON.stringify(lost.failure) : '', /mcp\.servers\.refresh/)
          assert.strictEqual(remote.control.requests, 1, 'the write was sent more than once')
          assert.deepStrictEqual(yield* remote.kernel.invoke(notesList, {}), [])

          const listed = yield* kernel.invokeEncoded('mcp.remote.notes.list', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Notes)))
          assert.strictEqual(listed.text, '[]')
          assert.strictEqual(remote.control.initializations, 2, 'the next ordinary call reconnects exactly once')
        }),
      ).pipe(providing),
    socketTimeout,
  )

  it.live(
    'refuses to hand an old query to a descriptor that changed while the session was expired',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* serving([mcpPlugin({ defaultExposures: false }), driftPlugin('query')])
          const kernel = yield* registering(remote.url)
          yield* expiring(remote)
          // The same tool id, now a mutation: resending the old read-only query would run something else.
          yield* remote.kernel.reload([mcpPlugin({ defaultExposures: false }), driftPlugin('mutation')])

          const refused = yield* Effect.result(kernel.invokeEncoded('mcp.remote.drift.ask', { q: 'old' }))

          assert.strictEqual(refused._tag, 'Failure')
          // The reconnect happened, and it is what refused the retry: a plain transport failure would not say so.
          assert.match(refused._tag === 'Failure' ? JSON.stringify(refused.failure) : '', /not retried/)
          assert.strictEqual(remote.control.initializations, 2, 'the reconnect happened before the retry was refused')
          assert.deepStrictEqual(yield* remote.kernel.invokeEncoded('drift.asked', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Names))), [])
        }),
      ).pipe(providing),
    socketTimeout,
  )

  it.live('refuses a request without a known bearer token before it reaches the MCP server', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const remote = yield* serving([mcpPlugin({ defaultExposures: false }), notesPlugin])
        const client = yield* HttpClient.HttpClient
        const request = HttpClientRequest.post(remote.upstreamUrl).pipe(HttpClientRequest.bodyJsonUnsafe({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
        const missing = yield* client.execute(request)
        assert.strictEqual(missing.status, 401)
        const wrong = yield* client.execute(request.pipe(HttpClientRequest.bearerToken('nope')))
        assert.strictEqual(wrong.status, 401)
      }),
    ).pipe(providing),
  )
})

/** The id `tools/list`, the Elsewhere panel and the TUI `/elsewhere` screen all use. */
const elsewhere = 'runs.elsewhere'

/** What the read answers for a caller that is not the owner and asked for no check: servers only, `null` where nothing checked. */
const elsewhereLocal = {
  servers: [{ name: 'linux' }],
  machines: null,
  workers: null,
  shared: null,
  team: null,
  runs: null,
  unreachable: [],
}

/** The same read as the owner sees it: the machines it may coordinate, and one check when it asked for one. */
const elsewhereOwner = { ...elsewhereLocal, machines: [{ peerId: 'peer-1', kind: 'server' as const, machineId: 'machine-1' }] }
const elsewhereProbed = { ...elsewhereOwner, runs: [], probes: {} }

/**
 * A credential table covering the three authorities the unary transport distinguishes: the installation owner's own
 * token, a paired device granted the read, and a guest whose ceiling does not carry it.
 */
const ownerToken = 'test-token-owner'
const deviceToken = 'test-token-device'
const guestToken = 'test-token-guest'

const elsewhereTokens = new Map([
  [ownerToken, { participant: { id: 'owner', kind: 'human' as const }, scope: {}, owner: true, granted: new Set([elsewhere]) }],
  [deviceToken, { participant: { id: 'device:phone', kind: 'human' as const }, scope: {}, granted: new Set([elsewhere]) }],
  // Granted the read and capped by a ceiling that leaves it out: the effective grant is the intersection, so this one is refused.
  [guestToken, { participant: { id: 'guest:limited', kind: 'human' as const }, scope: {}, granted: new Set([elsewhere]), ceiling: new Set(['notes.list']) }],
])

/** The authority the server handed the read: what the unary transport provides as `CallerGrant` and `CallerOwner`. */
interface Served {
  readonly owner: boolean
  readonly grant: ReadonlySet<string> | undefined
}

/**
 * A plugin registering the real `runs.elsewhere` contract (imported, not copied) with an implementation that answers the
 * way the real read does — the owner's own inventory and a check only for the owner — and records the authority the
 * server provided. The recording is the proof: a credential the server refuses must leave it untouched.
 */
const elsewhereFixture = () => {
  const served: Array<Served> = []
  const plugin = definePlugin({
    id: 'elsewhere-fixture',
    version: '1.0.0',
    operations: [runsElsewhere],
    setup: Effect.succeed([
      contribute(runsElsewhere).impl({
        name: 'local',
        run: input =>
          Effect.gen(function* () {
            const owner = yield* CallerOwner
            served.push({ owner, grant: yield* CallerGrant })

            if (!owner) return elsewhereLocal
            return input.probe === true ? elsewhereProbed : elsewhereOwner
          }),
      }),
      // The row itself, from where wave 6c put it: the runs plugin's exposures, imported rather than copied.
      exposeTools({
        name: 'runs-elsewhere',
        defaults: true,
        entries: runsRows.filter(entry => entry._tag === 'Tool' && entry.operation === 'runs.elsewhere'),
      }),
    ]),
  })
  return { plugin, served }
}

/** The bare JSON-RPC shapes this test reads back; the payload is a `Schema.Json` field, decoded where it is asserted. */
const RpcReply = Schema.Struct({
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Number, message: Schema.String })),
})
const CallAnswer = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
    isError: Schema.optionalKey(Schema.Boolean),
  }),
})
const ServedNames = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })

/** The JSON-RPC document in one reply: the plain body, or the last `data:` frame of an event stream. */
const documentOf = (body: string) => {
  const frames = body.split('\n').filter(line => line.startsWith('data:'))
  const last = frames[frames.length - 1]
  return JSON.parse(last === undefined ? body : last.slice('data:'.length).trim())
}

/** One `tools/call` answer, decoded from a reply body: the reply's own `result` block, which is what every assertion reads. */
const callAnswerOf = (body: string) => Schema.decodeUnknownSync(CallAnswer)(documentOf(body))

/** The text blocks of one `tools/call` answer, joined: the read's JSON, or the refusal's words. */
const answeredText = (answer: typeof CallAnswer.Type) =>
  answer.result.content.flatMap(block => (block.type === 'text' && block.text !== undefined ? [block.text] : [])).join('')

const initialize = {
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'notrecode', version: '0' } },
}
const initialized = { jsonrpc: '2.0' as const, method: 'notifications/initialized' }
const toolsListed = (id: number) => ({ jsonrpc: '2.0' as const, id, method: 'tools/list' })
const callTool = (id: number, name: string, args: typeof Schema.Json.Type) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'tools/call',
  params: { name, arguments: args },
})

/**
 * The real `/mcp` endpoint of one installation whose tokens are `elsewhereTokens`, plus one JSON-RPC POST helper: the
 * request carries only the bearer, so the participant and its authority can come from nowhere else.
 */
const elsewhereServing = () =>
  Effect.gen(function* () {
    const fixture = elsewhereFixture()
    const kernel = yield* makeKernel([mcpPlugin(), fixture.plugin])
    const app = yield* makeHttpApp({ kernel, onBehalfOf: { id: 'owner', kind: 'human' }, path: '/mcp' }).pipe(
      Effect.provide(layerStaticTokens(elsewhereTokens)),
    )
    const upstream = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* upstream.serve(app)

    const url = `${HttpServer.formatAddress(upstream.address)}/mcp`
    const post = (bearer: string, session: string | undefined, message: typeof Schema.Json.Type) =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient
        const request = HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${bearer}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': '2025-11-25',
          }),
          HttpClientRequest.bodyText(JSON.stringify(message), 'application/json'),
        )
        // The first request opens the session; every later one names it.
        const addressed = session === undefined ? request : HttpClientRequest.setHeader('mcp-session-id', session)(request)
        const response = yield* client.execute(addressed).pipe(Effect.scoped)
        const body = yield* response.text

        return { status: response.status, body, session: response.headers['mcp-session-id'] }
      }).pipe(Effect.provide(FetchHttpClient.layer))
    /** A fresh session for one credential: the handshake, then the calls it makes. */
    const opening = (bearer: string) =>
      Effect.gen(function* () {
        const opened = yield* post(bearer, undefined, initialize)
        assert.strictEqual(opened.status, 200, opened.body)
        const session = opened.session
        if (session === undefined) {
          assert.fail('the endpoint issued no Mcp-Session-Id')
          return undefined
        }
        yield* post(bearer, session, initialized)

        return { session, send: (message: typeof Schema.Json.Type) => post(bearer, session, message) }
      })
    return { kernel, fixture, url, opening }
  })

/**
 * VISION 7.18: `runs.elsewhere` is a default client read, so this endpoint serves it — and serves it with the authority
 * the unary transport gives the same credential: the intersection of its `granted` and its `ceiling` as the kernel's
 * `CallerGrant`, and `CallerOwner` only when the transport authenticated the installation owner's own token. A tool the
 * effective grant leaves out is refused before anything runs, on `tools/call` and `tools.call` alike, and nothing the
 * client says can ask for either.
 */
describe('MCP over Streamable HTTP: the Elsewhere read keeps the credential’s authority', () => {
  it.live(
    'serves runs.elsewhere, and the owner’s own token still gets the owner’s inventory and a check when it asks',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* elsewhereServing()
          const opened = yield* remote.opening(ownerToken)
          if (opened === undefined) return
          const names = Schema.decodeUnknownSync(ServedNames)(Schema.decodeUnknownSync(RpcReply)(documentOf((yield* opened.send(toolsListed(2))).body)).result)
          assert.include(
            names.tools.map(tool => tool.name),
            elsewhere,
          )

          const answered = callAnswerOf((yield* opened.send(callTool(3, elsewhere, { probe: true }))).body)
          assert.isNotTrue(answered.result.isError)
          // The same answer the unary transport yields for this credential: its own inventory, and one bounded check.
          assert.deepStrictEqual(JSON.parse(answeredText(answered)), elsewhereProbed)
          assert.lengthOf(remote.fixture.served, 1)
          const [served] = remote.fixture.served
          assert.isTrue(served?.owner, 'the owner’s token must reach the read as the installation owner')
          assert.deepStrictEqual([...(served?.grant ?? [])], [elsewhere], 'the credential’s grant must travel with the call')
        }),
      ).pipe(providing),
    socketTimeout,
  )

  it.live(
    'a credential granted the read but not the owner sees this installation only, however it phrases the call',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* elsewhereServing()
          const opened = yield* remote.opening(deviceToken)
          if (opened === undefined) return

          // `probe: true` is the owner's check: a paired device asks, and is answered with what the installation holds.
          const answered = callAnswerOf((yield* opened.send(callTool(2, elsewhere, { probe: true }))).body)
          assert.isNotTrue(answered.result.isError)
          assert.deepStrictEqual(JSON.parse(answeredText(answered)), elsewhereLocal)
          assert.lengthOf(remote.fixture.served, 1)
          const [served] = remote.fixture.served
          assert.isFalse(served?.owner ?? true, 'a credential that is not the owner must not be handed CallerOwner')
          assert.deepStrictEqual([...(served?.grant ?? [])], [elsewhere])
        }),
      ).pipe(providing),
    socketTimeout,
  )

  it.live(
    'a credential whose ceiling omits the read is refused, and the read never runs, directly and through tools.call',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* elsewhereServing()
          const opened = yield* remote.opening(guestToken)
          if (opened === undefined) return

          const direct = callAnswerOf((yield* opened.send(callTool(2, elsewhere, {}))).body)
          assert.isTrue(direct.result.isError, 'the ceiling’s intersection with the grant must refuse the direct call')
          assert.match(answeredText(direct), /runs\.elsewhere/u)
          assert.match(answeredText(direct), /next:/u)

          const throughMeta = callAnswerOf((yield* opened.send(callTool(3, toolsCall.id, { operation: elsewhere, input: {} }))).body)
          assert.isTrue(throughMeta.result.isError, 'tools.call must not reach a tool the credential’s grant leaves out')
          assert.match(answeredText(throughMeta), /runs\.elsewhere/u)

          // Zero invoke on both paths: the server refuses, the read does not run and decide.
          assert.deepStrictEqual(remote.fixture.served, [])
        }),
      ).pipe(providing),
    socketTimeout,
  )
})
