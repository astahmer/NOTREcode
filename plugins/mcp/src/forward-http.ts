import { Host } from '@notrecode/host'
import { withBodyLimit } from '@notrecode/transport/body-limit'
import { HealthProof } from '@notrecode/transport/health'
import { ByteSize, Cause, Clock, Duration, Effect, FileSystem, Option, Path, Queue, Schedule, Schema, Stream } from 'effect'
import { Headers, HttpClient, HttpClientRequest, type HttpClientResponse, HttpMethod, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ForwardedCaller, forwardedCallerHeader, mcpBodyLimit } from './forward.ts'
import { decodeRpc, HeldRequests, ReadOnlyTools, type RpcId, type RpcMessage, Unanswered } from './resend.ts'

/**
 * The address an agent CLI's session holds for its whole life while `notre serve` comes and goes: it passes each request
 * on to the server this home records now, and holds it while none answers. The keeper runs it next to the CLI it owns
 * (`@notrecode/agent-runtimes`), so it lives exactly as long as the session.
 *
 * Claude Code tries an MCP server four times in about seven seconds when it starts and never again (2.1.354), so a session
 * born during a restart had no NOTREcode tools until it ended (2026-12-23).
 *
 * Neither side sends the owner's token. The CLI holds `pass`, which only this address takes, and the server is sent the
 * password its record names, which only that server process takes, once it has proved that it holds it. So a program that
 * takes the port a dead keeper left reads a password that opens nothing, and one on a dead server's port is sent nothing.
 */

/** Set per connection, or recomputed for this one. `accept-encoding` stays out so that the body can be read here. */
const dropped = new Set([
  'accept-encoding',
  'connection',
  'content-encoding',
  'content-length',
  'date',
  'expect',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
const passing = (headers: Headers.Headers): Headers.Headers => Headers.removeMany(headers, dropped)

const decodeServed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ url: Schema.String, pid: Schema.Int, password: Schema.String })))

const decodeProof = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ proof: Schema.String })))

/** What a session asks first, kept for one that starts while no server answers. A page after the first is never kept. */
const kept = new Set(['server/discover', 'tools/list', 'prompts/list', 'resources/list', 'resources/templates/list'])
const keptAnswers = 12

const Answers = Schema.Struct({ answers: Schema.Array(Schema.Struct({ key: Schema.String, result: Schema.Json })) })
const AnswersJson = Schema.fromJsonString(Answers)
const encodeAnswers = Schema.encodeSync(AnswersJson)
const decodeAnswers = Schema.decodeUnknownOption(AnswersJson)

const decodeWishes = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const claimOf = Schema.decodeUnknownOption(Schema.fromJsonString(ForwardedCaller))
const uriDecoded = Option.liftThrowable(decodeURIComponent)

/** The tools a session is served, whatever thread it runs in: sessions of two threads may share an answer. */
const surfaceOf = (header: string | undefined) =>
  Option.match(Option.flatMap(uriDecoded(header ?? ''), claimOf), {
    onNone: () => header ?? '',
    onSome: ({ scope: _scope, ...surface }) => JSON.stringify(surface),
  })

const isEvents = (response: HttpClientResponse.HttpClientResponse) => (response.headers['content-type'] ?? '').startsWith('text/event-stream')
const isOk = (response: HttpClientResponse.HttpClientResponse) => response.status >= 200 && response.status < 300

/** An answer over `mcpBodyLimit`: the server sent it whole, and it is not passed on. */
// audit-justified error-hint: internal to the forwarder, which answers it with `Unanswered.tooLarge` and its next step
class AnswerTooLarge extends Schema.TaggedError<AnswerTooLarge>()('AnswerTooLarge', {}) {}

const answerLimit = ByteSize.format(mcpBodyLimit)

/**
 * A whole answer as text, up to `mcpBodyLimit`. Read from its stream with a limit of its own: the server this app runs in
 * caps what it reads at the request body limit (1 MiB), and the client's `text` takes that cap for the server's answer too.
 */
const answerText = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.suspend(() => {
    let read = 0
    return response.stream.pipe(
      Stream.mapEffect(chunk => {
        read += chunk.length
        return BigInt(read) > mcpBodyLimit ? Effect.fail(new AnswerTooLarge()) : Effect.succeed(chunk)
      }),
      Stream.decodeText(),
      Stream.mkString,
    )
  })

/** An event stream as whole events, each with its closing blank line. The last one, when the stream was cut inside it, is left out. */
const eventsOf = (response: HttpClientResponse.HttpClientResponse) =>
  response.stream.pipe(
    Stream.decodeText(),
    Stream.mapAccum(
      () => '',
      (rest: string, chunk) => {
        const parts = (rest + chunk).split(/(?<=\n\r?\n)/u)
        const last = parts.at(-1) ?? ''
        return /\n\r?\n$/u.test(last) ? (['', parts] as const) : ([last, parts.slice(0, -1)] as const)
      },
    ),
  )

/** The JSON-RPC message one event carries. */
const messageIn = (event: string) =>
  decodeRpc(
    event
      .split(/\r?\n/u)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n'),
  )
const eventOf = (message: string) => `event: message\ndata: ${message}\n\n`

const eventStream = (events: Stream.Stream<string>, headers: Headers.Headers = Headers.empty) =>
  HttpServerResponse.stream(Stream.encodeText(events), {
    headers: { 'cache-control': 'no-cache', ...headers },
    contentType: 'text/event-stream',
  })

/** An answer as the forwarder handles it: a whole body, or the events of a stream that is still open. */
type Answer =
  | { readonly _tag: 'Body'; readonly status: number; readonly headers: Headers.Headers; readonly text: string }
  | { readonly _tag: 'Events'; readonly headers: Headers.Headers; readonly events: Stream.Stream<string> }

const bodyOf = (text: string, status = 200): Answer => ({ _tag: 'Body', status, headers: Headers.empty, text })

const refusal = (id: RpcId | undefined, waited?: { readonly for: string; readonly stopped: number | undefined }) =>
  bodyOf(
    JSON.stringify({
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code: -32603,
        message:
          waited?.stopped === undefined
            ? 'notre serve does not answer. It is probably restarting: try again in a minute, or start it with `notre serve`.'
            : `${Unanswered.noServer(waited.for, waited.stopped)}. ${Unanswered.next(waited.stopped)}`,
      },
    }),
    503,
  )

const respond = (answer: Answer) =>
  answer._tag === 'Events'
    ? eventStream(answer.events, answer.headers)
    : HttpServerResponse.text(answer.text, {
        status: answer.status,
        headers: answer.headers,
        contentType: answer.headers['content-type'] ?? 'application/json',
      })

export interface ForwardHttpOptions {
  /** The installation's home: its `servers/served.json` names the running server and holds that server's password. */
  readonly home: string
  /** The password of this address, made for one session: a request without it is refused and reaches no server. */
  readonly pass: string
  /** How long a tool call waits for a server. Claude Code gives a call up after 60 s, so the answer must come before that. */
  readonly callWait?: Duration.Input
  /** How long anything else waits. Claude Code gives a connection attempt 30 s. */
  readonly wait?: Duration.Input
  /** How long a session that starts waits before it is answered from the last server's answers. */
  readonly keptAfter?: Duration.Input
  /** How often an open notification stream shows its client that it is alive. */
  readonly keepAlive?: Duration.Input
}

/** The forwarder as an HTTP app that serves `/mcp`. It needs a client that dials anew for each request (`keepAlive: false`). */
export const forwardHttp = Effect.fn('mcp forward http')(function* (options: ForwardHttpOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const client = yield* HttpClient.HttpClient
  const callWait = Duration.fromInputUnsafe(options.callWait ?? '45 seconds')
  const wait = Duration.fromInputUnsafe(options.wait ?? '25 seconds')
  const keptAfter = Duration.toMillis(Duration.fromInputUnsafe(options.keptAfter ?? '2 seconds'))
  const servedFile = path.join(options.home, 'servers', 'served.json')
  const answersFile = path.join(options.home, 'cache', 'mcp-answers.json')
  const readOnly = new ReadOnlyTools()
  const held = new HeldRequests()

  /** The pid the home's record named at the last attempt, when that process was no longer running. */
  let stopped: number | undefined
  /**
   * Where the server is now and what it takes, read together for every attempt: a server that came back may have moved,
   * and always has another password. None while the recorded one does not run.
   */
  const address = Effect.gen(function* () {
    const served = yield* fs.readFileString(servedFile).pipe(Effect.map(decodeServed), Effect.orElseSucceed(Option.none))
    const alive = Option.isSome(served) && (yield* host.isAlive(served.value.pid))
    stopped = Option.isSome(served) && !alive ? served.value.pid : undefined
    if (Option.isNone(served) || !URL.canParse(served.value.url) || !alive) return Option.none<{ readonly origin: string; readonly password: string }>()
    const url = new URL(served.value.url)
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = '127.0.0.1'

    return Option.some({ origin: url.origin, password: served.value.password })
  })

  /** The server that proved itself last, by address and password: one that restarts has another password. */
  let proven: string | undefined
  /**
   * The recorded server, once what answers there has shown that it holds the recorded password. Anything else counts as no
   * server: another program on the port, or a successor that has not recorded itself yet.
   */
  const provenAddress = Effect.gen(function* () {
    const server = yield* Effect.fromOption(yield* address)
    const name = `${server.origin} ${server.password}`
    if (proven === name) return server
    const nonce = yield* HealthProof.nonce
    const proof = yield* client.get(`${server.origin}/health?nonce=${nonce}`).pipe(
      Effect.flatMap(response => response.text),
      Effect.timeout('5 seconds'),
      Effect.option,
      Effect.map(Option.flatMap(decodeProof)),
    )
    const holds = Option.isSome(proof) && (yield* HealthProof.holds({ secret: server.password, nonce, proof: proof.value.proof }))
    if (!holds) return yield* Effect.fromOption(Option.none<typeof server>())
    proven = name

    return server
  })

  const readAnswers = fs.readFileString(answersFile).pipe(
    Effect.option,
    Effect.map(text => Option.match(Option.flatMap(text, decodeAnswers), { onNone: () => [], onSome: file => file.answers })),
  )
  // What an earlier session learned about the tools holds until this one lists them itself.
  for (const answer of yield* readAnswers) readOnly.learn({ result: answer.result })

  const keyOf = (request: HttpServerRequest.HttpServerRequest, message: RpcMessage) =>
    message.method !== undefined && kept.has(message.method) && message.params?.cursor === undefined
      ? `${message.method} ${request.headers['mcp-protocol-version'] ?? ''} ${surfaceOf(request.headers[forwardedCallerHeader])}`
      : undefined

  const written = new Map<string, string>()
  const keep = Effect.fn('mcp forward http keep answer')(function* (key: string, result: Schema.Json) {
    const text = JSON.stringify(result)
    if (written.get(key) === text) return
    const before = yield* readAnswers
    if (JSON.stringify(before.find(answer => answer.key === key)?.result) !== text) {
      const answers = [{ key, result }, ...before.filter(answer => answer.key !== key)].slice(0, keptAnswers)
      const staged = `${answersFile}.${globalThis.crypto.randomUUID()}`
      yield* fs.makeDirectory(path.dirname(answersFile), { recursive: true })
      yield* fs.writeFileString(staged, encodeAnswers({ answers }), { mode: 0o600 })
      yield* fs.rename(staged, answersFile)
    }
    written.set(key, text)
  })

  const send = Effect.fn('mcp forward http send')(function* (request: HttpServerRequest.HttpServerRequest, body: string | undefined) {
    const server = yield* provenAddress
    const query = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : ''
    const headers = Headers.set(passing(request.headers), 'authorization', `Bearer ${server.password}`)
    const method = HttpMethod.isHttpMethod(request.method) ? request.method : 'GET'
    const made = HttpClientRequest.make(method)(`${server.origin}/mcp${query}`, { headers })
    const response = yield* client
      .execute(body === undefined ? made : HttpClientRequest.bodyText(made, body, headers['content-type'] ?? 'application/json'))
      .pipe(Effect.tapError(() => Effect.sync(() => (proven = undefined))))
    if (response.status !== 401) return response
    // Another server took the port over since the proof, and has not recorded its password yet: it ran nothing.
    proven = undefined
    yield* Effect.ignore(response.text)
    return yield* Effect.fromOption(Option.none<HttpClientResponse.HttpClientResponse>())
  })

  /**
   * `send`, again every 250 ms while nobody takes the connection, until `refused` gives another answer. It never cuts a
   * request a server took, however long that one runs. `refused` is asked right before each repeat, and a client that
   * went away ends the wait: what it gave up on is never sent afterwards.
   */
  const deliver = <A>(request: HttpServerRequest.HttpServerRequest, body: string | undefined, mayRepeat: boolean, refused: Effect.Effect<Option.Option<A>>) =>
    Effect.gen(function* () {
      while (true) {
        const response = yield* send(request, body).pipe(
          // A server that is stopping refuses with 503 whatever it did before: the next one is asked, when that is safe.
          Effect.flatMap(response =>
            response.status === 503 && mayRepeat ? Effect.as(Effect.ignore(response.text), Option.none()) : Effect.succeedSome(response),
          ),
          Effect.catch(error => (Cause.isNoSuchElementError(error) || Unanswered.neverArrived(error) ? Effect.succeedNone : Effect.fail(error))),
        )
        if (Option.isSome(response)) return { _tag: 'Delivered', response: response.value } as const
        // A request handler cannot be interrupted, except here where no server has the request.
        yield* Effect.interruptible(Effect.sleep('250 millis'))
        const instead = yield* refused
        if (Option.isSome(instead)) return { _tag: 'Refused', instead: instead.value } as const
      }
    })

  /** One request and its answer. A tool call gets an answer the model can read whatever happens. */
  const exchange = Effect.fn('mcp forward http exchange')(function* (request: HttpServerRequest.HttpServerRequest, body: string, message: RpcMessage) {
    const arrived = yield* Clock.currentTimeMillis
    held.heed(message)
    const waiting = held.hold(message)
    const tool = message.method === 'tools/call' && message.id !== undefined ? message.id : undefined
    const limit = tool === undefined ? wait : callWait
    const until = arrived + Duration.toMillis(limit)
    const key = keyOf(request, message)

    const isAnswer = (each: RpcMessage) => each.method === undefined && each.id === message.id
    const seen = (each: RpcMessage) =>
      Effect.suspend(() => {
        if (each.result === undefined) return Effect.void
        readOnly.learn(each)
        return key !== undefined ? Effect.ignore(keep(key, each.result)) : Effect.void
      })

    /** What a request nobody takes gets: the last server's answer when it has one, and after its wait, the retry message. */
    const refused = Effect.gen(function* () {
      if (waiting.withdrawn) return Option.some(refusal(message.id))
      const now = yield* Clock.currentTimeMillis
      if (key !== undefined && message.id !== undefined && now >= arrived + keptAfter) {
        const found = (yield* readAnswers).find(answer => answer.key === key)
        if (found !== undefined) return Option.some(bodyOf(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: found.result })))
      }

      if (now < until) return Option.none<Answer>()
      const waited = Duration.format(limit)
      return Option.some(tool === undefined ? refusal(message.id, { for: waited, stopped }) : bodyOf(Unanswered.neverSent(tool, waited, stopped)))
    })

    const tooLarge =
      tool === undefined
        ? bodyOf(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id ?? null,
              error: { code: -32603, message: `The answer is larger than ${answerLimit}, the most an MCP answer may carry: narrow the request.` },
            }),
          )
        : bodyOf(Unanswered.tooLarge(tool, answerLimit))

    /** `again` is the one repeat a request whose answer was lost gets, when repeating it is safe. */
    const attempt = (again: boolean): Effect.Effect<Answer> => {
      const cut = Effect.suspend(() => {
        if (again && readOnly.mayResend(message)) return attempt(false)
        return Effect.succeed(tool === undefined ? refusal(message.id) : bodyOf(Unanswered.lost(tool)))
      })
      return deliver(request, body, readOnly.mayResend(message), refused).pipe(
        Effect.flatMap(delivered => {
          if (delivered._tag === 'Refused') return Effect.succeed(delivered.instead)
          const response = delivered.response
          if (response.status === 503) return Effect.andThen(Effect.ignore(response.text), cut)
          const headers = passing(response.headers)
          if (!isOk(response) || !isEvents(response) || message.id === undefined)
            return answerText(response).pipe(
              Effect.tap(text => Option.match(decodeRpc(text), { onNone: () => Effect.void, onSome: seen })),
              Effect.map((text): Answer => ({ _tag: 'Body', status: response.status, headers, text })),
              Effect.catchTag('AnswerTooLarge', () => Effect.succeed(tooLarge)),
            )
          let answered = false
          const events = eventsOf(response).pipe(
            Stream.tap(event =>
              Option.match(messageIn(event), {
                onNone: () => Effect.void,
                onSome: each => {
                  if (!isAnswer(each)) return Effect.void
                  answered = true
                  return seen(each)
                },
              }),
            ),
            // A server that stops ends or cuts the stream: either way the answer is missing.
            Stream.catchCause(() => Stream.empty),
            Stream.concat(
              Stream.unwrap(
                Effect.suspend(() =>
                  answered
                    ? Effect.succeed(Stream.empty)
                    : Effect.map(cut, next => (next._tag === 'Events' ? next.events : Stream.make(eventOf(next.text.trim())))),
                ),
              ),
            ),
          )
          return Effect.succeed<Answer>({ _tag: 'Events', headers, events })
        }),
        Effect.catch(() => cut),
      )
    }
    return respond(
      yield* Effect.ensuring(
        attempt(true),
        Effect.sync(() => held.release(waiting)),
      ),
    )
  })

  /**
   * The session's notification stream (`subscriptions/listen`), open for as long as the client keeps it: while no server
   * answers it stays quiet, and each new server is asked for the same notifications. The lists may have changed in
   * between, so the client is told to read them again.
   */
  const listen = Effect.fn('mcp forward http listen')(function* (request: HttpServerRequest.HttpServerRequest, body: string, message: RpcMessage) {
    const first = yield* Effect.option(send(request, body))
    // A server that refuses the subscription says why; only a missing one is stood in for.
    if (Option.isSome(first) && !(isOk(first.value) && isEvents(first.value)))
      return respond({
        _tag: 'Body',
        status: first.value.status,
        headers: passing(first.value.headers),
        text: yield* first.value.text.pipe(Effect.orElseSucceed(() => '')),
      })
    const meta = { 'io.modelcontextprotocol/subscriptionId': message.id ?? null }
    const asked = decodeWishes(message.params?.notifications)
    const wanted = Option.getOrElse(asked, (): Record<string, Schema.Json> => ({}))
    const notify = (method: string, params: Record<string, Schema.Json> = {}) =>
      eventOf(JSON.stringify({ jsonrpc: '2.0', method, params: { _meta: meta, ...params } }))
    const acknowledged = 'notifications/subscriptions/acknowledged'
    const changed = [
      ['toolsListChanged', 'notifications/tools/list_changed'],
      ['promptsListChanged', 'notifications/prompts/list_changed'],
      ['resourcesListChanged', 'notifications/resources/list_changed'],
    ].flatMap(([wish = '', method = '']) => (wanted[wish] === true ? [notify(method)] : []))

    const events = Stream.callback<string>(queue =>
      Effect.gen(function* () {
        let open = false
        let next = first
        while (true) {
          if (Option.isSome(next) && isOk(next.value) && isEvents(next.value)) {
            yield* eventsOf(next.value).pipe(
              Stream.runForEach(event => {
                const each = Option.getOrUndefined(messageIn(event))
                if (each?.method === acknowledged) {
                  if (open) return Effect.void
                  open = true
                }
                // A server that stops ends the subscription; the session's goes on with the next server.
                if (each !== undefined && each.method === undefined && each.id === message.id) return Effect.void
                return Queue.offer(queue, event)
              }),
              Effect.catchCause(() => Effect.void),
            )
          } else if (Option.isSome(next)) yield* Effect.andThen(Effect.ignore(next.value.text), Effect.sleep('5 seconds'))
          if (!open) {
            open = true
            yield* Queue.offer(queue, notify(acknowledged, { notifications: wanted }))
          }
          yield* Effect.sleep('250 millis')
          next = yield* send(request, body).pipe(Effect.retry({ schedule: Schedule.spaced('1 second') }), Effect.option)
          if (Option.isSome(next) && isOk(next.value)) yield* Effect.forEach(changed, event => Queue.offer(queue, event), { discard: true })
        }
      }),
    )
    const alive = Stream.tick(options.keepAlive ?? '15 seconds').pipe(Stream.map(() => ': waiting\n\n'))
    return eventStream(Stream.merge(events, alive, { haltStrategy: 'left' }), Option.isSome(first) ? passing(first.value.headers) : Headers.empty)
  })

  /** A legacy session's own stream (GET) or its end (DELETE): passed on as it is. */
  const pass = Effect.fn('mcp forward http pass')(function* (request: HttpServerRequest.HttpServerRequest) {
    const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait)
    const late = Effect.map(Clock.currentTimeMillis, now => (now < until ? Option.none<Answer>() : Option.some(refusal(undefined))))
    const delivered = yield* Effect.option(deliver(request, undefined, false, late))

    if (Option.isNone(delivered)) return respond(refusal(undefined))
    if (delivered.value._tag === 'Refused') return respond(delivered.value.instead)
    const response = delivered.value.response
    return HttpServerResponse.stream(response.stream.pipe(Stream.catchCause(() => Stream.empty)), {
      status: response.status,
      headers: passing(response.headers),
      contentType: response.headers['content-type'] ?? 'application/json',
    })
  })

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.url.split('?')[0] !== '/mcp') return HttpServerResponse.empty({ status: 404 })
    if (request.headers.authorization !== `Bearer ${options.pass}`) return HttpServerResponse.empty({ status: 401 })
    if (request.method !== 'POST') return yield* pass(request)
    const body = yield* request.text.pipe(withBodyLimit(mcpBodyLimit))
    // A batch or an unreadable body is the server's to refuse, and never sent twice.
    const message = Option.getOrElse(decodeRpc(body), (): RpcMessage => ({}))
    return yield* message.method === 'subscriptions/listen' ? listen(request, body, message) : exchange(request, body, message)
  })
})
