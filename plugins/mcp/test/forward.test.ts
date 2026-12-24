import { assert, describe, it } from '@effect/vitest'
import { failure, LiveServe, Output } from '@notrecode/cli-plugin'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { layerStaticTokens } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Option, Queue, Redacted, Schema, Sink, Stream } from 'effect'
import { FetchHttpClient, HttpClientRequest, HttpClientResponse, HttpEffect } from 'effect/http'
import { TestClock } from 'effect/testing'
import { serve } from '../src/cli/mcp.ts'
import { type ForwardedCaller, forwardedCallerHeader, type ForwardPost, forwardStdio } from '../src/forward.ts'
import { makeHttpApp, mcpPlugin } from '../src/index.ts'
import { extraPlugin, notesPlugin } from './fixtures/notes.ts'
import { services } from './harness.ts'

const ownerToken = 'test-token-owner'
const owner = { id: 'owner', kind: 'human' as const }
const guestToken = 'test-token-guest'
const projectOwnerToken = 'test-token-project-owner'
const restrictedOwnerToken = 'test-token-restricted-owner'
const tokens = layerStaticTokens(
  new Map([
    [ownerToken, { participant: owner, scope: {}, owner: true }],
    [projectOwnerToken, { participant: owner, scope: { project: '/p' }, owner: true }],
    [restrictedOwnerToken, { participant: owner, scope: {}, owner: true, granted: new Set(['notes.list']) }],
    [guestToken, { participant: { id: 'guest', kind: 'human' as const }, scope: {} }],
  ]),
)

const probeTouch = defineOperation({ id: 'probe.touch', kind: 'query', input: Schema.Struct({}), output: Schema.Int })

/** One exposed tool that records the invocation of every call it runs, on whichever kernel runs it. */
const probePlugin = (seen: Array<Invocation>) =>
  definePlugin({
    id: 'probe',
    version: '1.0.0',
    operations: [probeTouch],
    setup: Effect.succeed([
      contribute(probeTouch).impl({
        name: 'record',
        run: () =>
          Effect.gen(function* () {
            seen.push(yield* CurrentInvocation)

            return seen.length
          }),
      }),
      exposeTools({ name: 'probe', entries: [{ _tag: 'Tool', operation: 'probe.touch' }] }),
    ]),
  })

/** The serve's `/mcp` endpoint in process, as a `ForwardPost`: the child's own POSTs, with no socket between them. */
const endpoint = (kernel: KernelShape) =>
  Effect.map(makeHttpApp({ kernel, onBehalfOf: owner, path: '/mcp' }).pipe(Effect.provide(tokens)), (app): ForwardPost => {
    const handler = HttpEffect.toWebHandler(app)
    return request => {
      const url = `${request.connection.url}/mcp`
      return Effect.promise(() =>
        handler(
          new Request(url, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${Redacted.value(request.connection.token)}`,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
              [forwardedCallerHeader]: request.claim,
              ...(request.session === undefined ? {} : { 'mcp-session-id': request.session }),
            },
            body: request.body,
          }),
        ),
      ).pipe(Effect.map(response => HttpClientResponse.fromWeb(HttpClientRequest.post(url), response)))
    }
  })

const Line = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String, Schema.Null])),
  method: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Number, message: Schema.String })),
})
const decodeLine = Schema.decodeUnknownSync(Schema.fromJsonString(Line))
const CallResult = Schema.Struct({
  content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
  isError: Schema.optionalKey(Schema.Boolean),
})

const initializeWith = (capabilities: Record<string, Schema.Json>) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities, clientInfo: { name: 'claude-code', version: '0' } },
  })
const initialize = initializeWith({})
const initialized = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
const call = (id: number, name: string, args: Record<string, Schema.Json> = {}) =>
  JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })

/** One forwarding child: the client writes lines into it and reads every line it writes back, in order. */
const child = (options: {
  readonly post: Effect.Effect<ForwardPost>
  readonly claim: ForwardedCaller
  readonly capabilities?: Record<string, Schema.Json>
  readonly renewed?: string
}) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<string>()
    const output = yield* Queue.unbounded<string>()
    const connection = { url: 'http://notrecode.local', token: Redacted.make(ownerToken) }
    yield* forwardStdio({
      connection,
      reconnect: Effect.succeed(Option.some({ ...connection, token: Redacted.make(options.renewed ?? ownerToken) })),
      wait: '5 seconds',
      claim: options.claim,
      post: request => Effect.flatMap(options.post, post => post(request)),
      input: Stream.fromQueue(input),
      output: Sink.forEach((line: string) => Queue.offer(output, line)),
    }).pipe(Effect.forkScoped)
    const read = Queue.take(output).pipe(Effect.map(line => decodeLine(line.trimEnd())))
    /** Every line up to and including the first one `stop` accepts. */
    const readTo = (stop: (line: typeof Line.Type) => boolean) =>
      Effect.gen(function* () {
        const lines: Array<typeof Line.Type> = []
        let line: typeof Line.Type
        do {
          line = yield* read
          lines.push(line)
        } while (!stop(line))

        return { lines, answer: line }
      })
    /** Every line up to and including the answer to `id`. */
    const readUntil = (id: number) => readTo(line => line.method === undefined && line.id === id)
    const answerTo = (id: number) => Effect.map(readUntil(id), read => read.answer)
    const send = (line: string) => Queue.offer(input, line)
    yield* send(initializeWith(options.capabilities ?? {}))
    yield* answerTo(1)
    yield* send(initialized)

    return { send, readTo, readUntil, answerTo }
  })

const unproven = failure('what answers did not prove that it is the `notre serve`', 'Run `notre serve --restart`.', 'server_unproven')

/** A forwarding child that found no serve it may talk to yet. */
const waitingChild = (options: Pick<Parameters<typeof forwardStdio>[0], 'post' | 'reconnect' | 'wait'>) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<string>()
    const output = yield* Queue.unbounded<string>()
    yield* forwardStdio({
      ...options,
      connection: undefined,
      claim: { scope: { project: '/p' } },
      input: Stream.fromQueue(input),
      output: Sink.forEach((line: string) => Queue.offer(output, line)),
    }).pipe(Effect.forkScoped)

    return {
      send: (line: string) => Queue.offer(input, line),
      answerTo: (id: number) =>
        Queue.take(output).pipe(
          Effect.map(line => decodeLine(line.trimEnd())),
          Effect.repeat({ until: line => line.id === id }),
        ),
    }
  })

const textOf = (line: typeof Line.Type) => {
  const result = Schema.decodeUnknownSync(CallResult)(line.result)
  assert.isNotTrue(result.isError)
  return result.content.map(part => part.text).join('')
}

describe('notre mcp serve forwarding to the running serve', () => {
  it.live('boots no kernel of its own while a serve holds the home, answering or restarting, and one only when none does', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const prepare = serve.prepare
        assert.isDefined(prepare)
        if (prepare === undefined) return
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin])
        const app = yield* makeHttpApp({ kernel, onBehalfOf: owner, path: '/mcp' }).pipe(Effect.provide(tokens))
        const handler = HttpEffect.toWebHandler(app)
        const input = { args: {}, flags: {}, usage: 'notre mcp serve' }
        const statuses: Array<string | undefined> = []
        const quiet = {
          write: () => Effect.void,
          line: () => Effect.void,
          status: (text?: string) => Effect.sync(() => statuses.push(text)),
          diagnostic: () => Effect.void,
        }
        const recorded = Option.some({ url: 'http://127.0.0.1:1', token: Redacted.make(ownerToken) })
        const prepared = (options: { readonly connection: typeof recorded; readonly held: boolean; readonly fetch: typeof globalThis.fetch }) =>
          prepare(input).pipe(
            Effect.provideService(LiveServe, { connection: Effect.succeed(options.connection), held: Effect.succeed(options.held) }),
            Effect.provideService(Output, quiet),
            Effect.provideService(FetchHttpClient.Fetch, options.fetch),
            Effect.scoped,
          )
        const current: typeof globalThis.fetch = (url, init) => handler(new Request(url, init))
        const older: typeof globalThis.fetch = () => Promise.resolve(new Response('Not Found', { status: 404 }))
        const draining: typeof globalThis.fetch = () => Promise.resolve(new Response('Service Unavailable', { status: 503 }))

        const live = yield* prepared({ connection: recorded, held: true, fetch: current })
        assert.strictEqual(live.boot, 'none')
        // A serve handing over to its successor (2026-12-18 01:23): its lock is held, its address answers nowhere yet.
        const restarting = yield* prepared({ connection: Option.none(), held: true, fetch: current })
        assert.strictEqual(restarting.boot, 'none')
        assert.propertyVal(restarting.value, 'connection', undefined)
        const unavailable = yield* prepared({ connection: recorded, held: true, fetch: draining })
        assert.strictEqual(unavailable.boot, 'none')
        const predates = yield* Effect.flip(prepared({ connection: recorded, held: true, fetch: older }))
        assert.include(String(predates), 'answers no MCP here')
        const alone = yield* prepared({ connection: Option.none(), held: false, fetch: current })
        assert.notStrictEqual(alone.boot, 'none')
        assert.strictEqual(alone.value, undefined)
        assert.deepStrictEqual(statuses, [])
      }),
    ).pipe(Effect.provide(services())),
  )

  it.effect('starts at once beside a serve too busy to answer, and leaves the wait to each message', () =>
    Effect.gen(function* () {
      const prepare = serve.prepare
      if (prepare === undefined) return assert.fail('the command decides where it runs in prepare')
      const silent = { write: () => Effect.void, line: () => Effect.void, status: () => Effect.void, diagnostic: () => Effect.void }
      const preparing = yield* prepare({ args: {}, flags: {}, usage: 'notre mcp serve' }).pipe(
        Effect.provideService(LiveServe, { connection: Effect.never, held: Effect.succeed(false) }),
        Effect.provideService(Output, silent),
        Effect.scoped,
        Effect.forkChild,
      )
      yield* TestClock.adjust('3 seconds')
      const prepared = yield* Fiber.join(preparing)
      assert.strictEqual(prepared.boot, 'none')
      assert.propertyVal(prepared.value, 'connection', undefined)
    }).pipe(Effect.provide(services())),
  )

  it.effect('starts no kernel beside a serve that did not prove itself: two writers on one home', () =>
    Effect.gen(function* () {
      const prepare = serve.prepare
      if (prepare === undefined) return assert.fail('the command decides where it runs in prepare')
      const silent = { write: () => Effect.void, line: () => Effect.void, status: () => Effect.void, diagnostic: () => Effect.void }
      const prepared = yield* prepare({ args: {}, flags: {}, usage: 'notre mcp serve' }).pipe(
        // `held` is false on purpose: the lock says nothing about a live process the record names.
        Effect.provideService(LiveServe, { connection: Effect.fail(unproven), held: Effect.succeed(false) }),
        Effect.provideService(Output, silent),
        Effect.scoped,
      )
      assert.strictEqual(prepared.boot, 'none')
      assert.propertyVal(prepared.value, 'connection', undefined)
    }).pipe(Effect.provide(services())),
  )

  it.live('a child beside an unproven serve gets its tools once the next one proves itself', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin, extraPlugin])
      const post = yield* endpoint(kernel)
      const connection = { url: 'http://notrecode.local', token: Redacted.make(ownerToken) }
      let unprovenFor = 3
      const client = yield* waitingChild({
        post,
        reconnect: Effect.suspend(() => (unprovenFor-- > 0 ? Effect.fail(unproven) : Effect.succeed(Option.some(connection)))),
        wait: '5 seconds',
      })
      yield* client.send(initializeWith({}))
      assert.isUndefined((yield* client.answerTo(1)).error)
      yield* client.send(initialized)
      yield* client.send(call(2, 'notes.count'))
      assert.strictEqual(textOf(yield* client.answerTo(2)), '0')
      assert.isBelow(unprovenFor, 0)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('a child whose serve never proves itself tells its client why and what to run', () =>
    Effect.gen(function* () {
      const client = yield* waitingChild({
        post: () => Effect.die(new Error('nothing is posted to a serve that did not prove itself')),
        reconnect: Effect.fail(unproven),
        wait: '300 millis',
      })
      yield* client.send(initializeWith({}))
      const { error } = yield* client.answerTo(1)
      assert.include(error?.message, unproven.message)
      assert.include(error?.message, unproven.hint)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('a serve that refuses the token of the one before it is asked again once with its own, and the call runs once', () =>
    Effect.gen(function* () {
      const seen: Array<Invocation> = []
      const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), probePlugin(seen)])
      const post = yield* endpoint(kernel)
      const sent: Array<string> = []
      let restarted = false
      const guarded: ForwardPost = request => {
        const token = Redacted.value(request.connection.token)
        if (!restarted || token === 'password-of-the-next-serve')
          return post({ ...request, connection: { ...request.connection, token: Redacted.make(ownerToken) } })
        sent.push(token)

        return Effect.succeed(HttpClientResponse.fromWeb(HttpClientRequest.post(request.connection.url), new Response('', { status: 401 })))
      }
      const client = yield* child({ post: Effect.succeed(guarded), claim: { scope: {} }, renewed: 'password-of-the-next-serve' })
      restarted = true
      yield* client.send(call(2, 'probe.touch'))
      assert.strictEqual(textOf(yield* client.answerTo(2)), '1')
      assert.deepStrictEqual(sent, [ownerToken], 'the refused token was sent once')
      assert.lengthOf(seen, 1)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('a child older than a restarted serve reopens its session there and runs the call on the new kernel', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin])
        let current = yield* endpoint(before)
        const client = yield* child({ post: Effect.sync(() => current), claim: { scope: { project: '/p' } } })

        // The serve rebuilt and restarted: a new kernel with a new catalog, and a session table that never saw this child.
        const after = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin, extraPlugin])
        current = yield* endpoint(after)

        yield* client.send(call(2, 'notes.count'))
        const { lines, answer } = yield* client.readUntil(2)
        assert.isUndefined(answer.error)
        assert.strictEqual(textOf(answer), '0')
        assert.isTrue(lines.some(line => line.method === 'notifications/tools/list_changed'))
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a child born while the serve restarts waits for it, then runs its handshake and call on the serve kernel', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin, extraPlugin])
        const post = yield* endpoint(kernel)
        const connection = { url: 'http://notrecode.local', token: Redacted.make(ownerToken) }
        let silentFor = 3
        const input = yield* Queue.unbounded<string>()
        const output = yield* Queue.unbounded<string>()
        yield* forwardStdio({
          connection: undefined,
          reconnect: Effect.sync(() => (silentFor-- > 0 ? Option.none() : Option.some(connection))),
          wait: '5 seconds',
          claim: { scope: { project: '/p' } },
          post,
          input: Stream.fromQueue(input),
          output: Sink.forEach((line: string) => Queue.offer(output, line)),
        }).pipe(Effect.forkScoped)
        const answerTo = (id: number) =>
          Queue.take(output).pipe(
            Effect.map(line => decodeLine(line.trimEnd())),
            Effect.repeat({ until: line => line.id === id }),
          )

        yield* Queue.offer(input, initializeWith({}))
        assert.isUndefined((yield* answerTo(1)).error)
        yield* Queue.offer(input, initialized)
        yield* Queue.offer(input, call(2, 'notes.count'))
        const answer = yield* answerTo(2)
        assert.isUndefined(answer.error, JSON.stringify(answer))
        assert.strictEqual(textOf(answer), '0')
        assert.isBelow(silentFor, 0)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a call the client cancels while the serve is away is dropped: the next serve never gets it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin, extraPlugin])
        const post = yield* endpoint(kernel)
        const connection = { url: 'http://notrecode.local', token: Redacted.make(ownerToken) }
        const back = yield* Deferred.make<void>()
        const cancelRefused = yield* Deferred.make<void>()
        const delivered: Array<unknown> = []
        let away = false
        const input = yield* Queue.unbounded<string>()
        const output = yield* Queue.unbounded<string>()
        yield* forwardStdio({
          connection,
          reconnect: Effect.as(Deferred.await(back), Option.some(connection)),
          wait: '5 seconds',
          claim: { scope: { project: '/p' } },
          post: request =>
            Effect.gen(function* () {
              const { id, method } = decodeLine(request.body)
              if (away) {
                if (method === 'notifications/cancelled') yield* Deferred.succeed(cancelRefused, undefined)
                return yield* Effect.fail({ code: 'ECONNREFUSED' })
              }
              delivered.push(id)
              return yield* post(request)
            }),
          input: Stream.fromQueue(input),
          output: Sink.forEach((line: string) => Queue.offer(output, line)),
        }).pipe(Effect.forkScoped)
        const answerTo = (id: number) =>
          Queue.take(output).pipe(
            Effect.map(line => decodeLine(line.trimEnd())),
            Effect.repeat({ until: line => line.id === id }),
          )

        yield* Queue.offer(input, initializeWith({}))
        yield* answerTo(1)
        away = true
        yield* Queue.offer(input, call(2, 'notes.count'))
        yield* Queue.offer(input, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }))
        yield* Deferred.await(cancelRefused)
        away = false
        yield* Deferred.succeed(back, undefined)
        yield* Queue.offer(input, call(3, 'notes.count'))
        assert.strictEqual(textOf(yield* answerTo(3)), '0')
        assert.notInclude(delivered, 2)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('the twin wakes of one mail are one call each, run once on the serve kernel in the claimed thread', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen: Array<Invocation> = []
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), probePlugin(seen)])
        const post = yield* endpoint(kernel)
        const threads = ['67cd6304-5c49-4046-a416-1addeeff7694', '15ab0c2c-0000-4000-8000-000000000000']
        for (const [index, thread] of threads.entries()) {
          const client = yield* child({ post: Effect.succeed(post), claim: { scope: { project: '/p', thread } } })
          yield* client.send(call(10 + index, 'probe.touch'))
          assert.strictEqual(textOf(yield* client.answerTo(10 + index)), String(index + 1))
        }

        assert.deepStrictEqual(
          seen.map(invocation => ({
            participant: invocation.participant.id,
            kind: String(invocation.participant.kind),
            onBehalfOf: invocation.participant.onBehalfOf?.id,
            thread: invocation.scope.thread,
          })),
          threads.map(thread => ({ participant: 'mcp:claude-code', kind: 'mcp', onBehalfOf: 'owner', thread })),
        )
      }),
    ).pipe(Effect.provide(services())),
  )
})

describe('the forwarded caller claim on the serve endpoint', () => {
  /** Initializes a session with `token` and the raw `claim` header, then calls `probe.touch`; the first refusal's status. */
  const touch = (options: { readonly handler: (request: Request) => Promise<Response>; readonly token: string; readonly claim?: string }) =>
    Effect.promise(async () => {
      const post = async (body: string, session?: string) => {
        const response = await options.handler(
          new Request('http://notrecode.local/mcp', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${options.token}`,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
              ...(options.claim === undefined ? {} : { [forwardedCallerHeader]: options.claim }),
              ...(session === undefined ? {} : { 'mcp-session-id': session }),
            },
            body,
          }),
        )
        await response.text()

        return response
      }
      const opened = await post(initialize)
      const session = opened.headers.get('mcp-session-id') ?? undefined
      if (opened.status !== 200 || session === undefined) return opened.status
      await post(initialized, session)

      return (await post(call(2, 'probe.touch'), session)).status
    })

  const claimed = (scope: Record<string, string>) => encodeURIComponent(JSON.stringify({ scope }))

  const setup = Effect.gen(function* () {
    const seen: Array<Invocation> = []
    const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), probePlugin(seen)])
    const app = yield* makeHttpApp({ kernel, onBehalfOf: owner, path: '/mcp' }).pipe(Effect.provide(tokens))

    return { seen, handler: HttpEffect.toWebHandler(app) }
  })

  it.live("the owner's token narrows to a thread inside its own scope", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { seen, handler } = yield* setup
        assert.strictEqual(yield* touch({ handler, token: projectOwnerToken, claim: claimed({ project: '/p', thread: 't1' }) }), 200)
        assert.deepStrictEqual(
          seen.map(invocation => ({ participant: invocation.participant.id, scope: invocation.scope })),
          [{ participant: 'mcp:claude-code', scope: { project: '/p', thread: 't1' } }],
        )
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a request without a claim runs as the token, as before', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { seen, handler } = yield* setup
        assert.strictEqual(yield* touch({ handler, token: projectOwnerToken }), 200)
        assert.deepStrictEqual(
          seen.map(invocation => ({ participant: invocation.participant.id, scope: invocation.scope })),
          [{ participant: 'owner', scope: { project: '/p' } }],
        )
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live("a restricted owner's token that claims a caller keeps its restriction list: a tool outside it never runs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { seen, handler } = yield* setup
        assert.strictEqual(yield* touch({ handler, token: restrictedOwnerToken, claim: claimed({ thread: 't1' }) }), 200)
        assert.strictEqual(yield* touch({ handler, token: restrictedOwnerToken }), 200)
        assert.deepStrictEqual(seen, [], 'probe.touch is outside the key’s grant, claimed or not')
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live("a claim on a token other than the owner's, a malformed claim and a widening claim are refused with 403", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { seen, handler } = yield* setup
        const refused = [
          { token: guestToken, claim: claimed({ thread: 'not-mine' }) },
          { token: ownerToken, claim: 'not-json' },
          { token: ownerToken, claim: encodeURIComponent(JSON.stringify({ scope: { thread: 7 } })) },
          { token: projectOwnerToken, claim: claimed({ project: '/q', thread: 't1' }) },
          { token: projectOwnerToken, claim: claimed({ thread: 't1' }) },
        ]
        const statuses = yield* Effect.forEach(refused, options => touch({ handler, ...options }))
        assert.deepStrictEqual(statuses, [403, 403, 403, 403, 403])
        assert.deepStrictEqual(seen, [])
      }),
    ).pipe(Effect.provide(services())),
  )
})

describe('an Ask verdict on a forwarded call', () => {
  /**
   * A forwarded `notes.add`, which MCP callers need approval for. The serve asks the child's client through the forwarded
   * session; the client answers with `action`, and the serve re-runs the call with the grant it minted itself.
   */
  const addNote = (options: { readonly elicitation: boolean; readonly action?: 'accept' | 'decline' }) =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin], { approvalIssuers: ['mcp'] })
      const post = yield* endpoint(kernel)
      const client = yield* child({
        post: Effect.succeed(post),
        claim: { scope: { project: '/p', thread: 't1' } },
        capabilities: options.elicitation ? { elicitation: {} } : {},
      })
      yield* client.send(call(2, 'notes.add', { text: 'forwarded' }))
      const first = yield* client.readTo(line => line.method === 'elicitation/create' || (line.method === undefined && line.id === 2))
      const asked = first.answer.method === 'elicitation/create'
      if (asked && options.action !== undefined)
        yield* client.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: first.answer.id,
            result: options.action === 'accept' ? { action: 'accept', content: { approve: true } } : { action: 'decline' },
          }),
        )
      const answer = asked ? yield* client.answerTo(2) : first.answer
      yield* client.send(call(3, 'notes.list'))
      const count = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Json)))(textOf(yield* client.answerTo(3))).length

      return { asked, answer, count }
    })

  const resultOf = (line: typeof Line.Type) => Schema.decodeUnknownSync(CallResult)(line.result)

  it.live('the serve asks the client through the forward and, approved, runs the call once', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const added = yield* addNote({ elicitation: true, action: 'accept' })
        assert.isTrue(added.asked)
        assert.isNotTrue(resultOf(added.answer).isError)
        assert.strictEqual(added.count, 1)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a declined approval runs nothing', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const declined = yield* addNote({ elicitation: true, action: 'decline' })
        assert.isTrue(declined.asked)
        assert.isTrue(resultOf(declined.answer).isError)
        assert.strictEqual(declined.count, 0)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a client without elicitation gets the approval hint and runs nothing', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const refused = yield* addNote({ elicitation: false })
        assert.isFalse(refused.asked)
        assert.isTrue(resultOf(refused.answer).isError)
        assert.include(
          resultOf(refused.answer)
            .content.map(part => part.text)
            .join(''),
          'does not support elicitation',
        )
        assert.strictEqual(refused.count, 0)
      }),
    ).pipe(Effect.provide(services())),
  )
})
