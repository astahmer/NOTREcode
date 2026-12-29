import type { CliFailure, ServeConnection } from '@notrecode/cli-plugin'
import type { ScopeChain } from '@notrecode/kernel/invocation'
import { type Duration, Effect, Option, Queue, Redacted, Result, Schedule, Schema, Semaphore, type Sink, Stream } from 'effect'
import { Sse } from 'effect/encoding'
import { HttpClient, HttpClientRequest, type HttpClientResponse } from 'effect/http'
import { decodeRpc, type HeldRequest, HeldRequests, ReadOnlyTools, type RpcMessage, Unanswered } from './resend.ts'

/**
 * What a forwarding `notre mcp serve` says about the client it pipes for: the scope its turn runs in and the tools it was
 * told to serve. The serve's endpoint honours it on the owner's own token only, and it only ever narrows: the calls run as
 * `mcp:<client>` on behalf of that owner, exactly as the same child's own kernel would have run them.
 */
export const ForwardedCaller = Schema.Struct({
  scope: Schema.Record(Schema.String, Schema.String),
  /** The agent whose turn started the client, as `agent:<id>`: the runtime writes it (`NOTRE_AGENT_ID`), never the client. */
  agent: Schema.optionalKey(Schema.String),
  /** The preset that turn runs with (`NOTRE_PRESET_ID`): the runtime writes it, never the client. */
  preset: Schema.optionalKey(Schema.String),
  include: Schema.optionalKey(Schema.Array(Schema.String)),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
  core: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Operation ids the server lists alone (a code-mode gateway lists `codemode.run`). */
  only: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ForwardedCaller = typeof ForwardedCaller.Type

export const forwardedCallerHeader = 'x-notrecode-forwarded-caller'

/** A header value is ASCII: the claim's JSON is URI-encoded, so a project path with any character survives. */
const encodeClaim = (claim: ForwardedCaller) => encodeURIComponent(JSON.stringify(claim))

const decodeClaimJson = Schema.decodeUnknownOption(Schema.fromJsonString(ForwardedCaller))

const uriDecoded = Option.liftThrowable(decodeURIComponent)

/**
 * The claim one request carries, `None` when it carries none. A claim is refused, never ignored, when the token is not
 * the owner's, when it does not decode, or when it widens: every scope level the token is held to must stay the same.
 */
export const forwardedClaimFor = (caller: {
  readonly owner: boolean
  readonly scope: ScopeChain
  readonly header: string | undefined
}): Result.Result<Option.Option<ForwardedCaller>, string> => {
  if (caller.header === undefined) return Result.succeedNone
  if (!caller.owner) return Result.fail("only the owner's token may name a forwarded caller")
  const claim = Option.flatMap(uriDecoded(caller.header), decodeClaimJson)
  if (Option.isNone(claim)) return Result.fail('the forwarded caller does not decode')
  const widened = Object.entries(caller.scope).find(([level, id]) => id !== undefined && claim.value.scope[level] !== id)
  if (widened !== undefined) return Result.fail(`the forwarded caller leaves the token's ${widened[0]} scope`)
  return Result.succeedSome(claim.value)
}

/** One POST to the serve's endpoint: the JSON-RPC body, the session it belongs to, the endpoint and its token. */
export type ForwardPost = (request: {
  readonly connection: ServeConnection
  readonly body: string
  readonly session: string | undefined
  readonly claim: string
}) => Effect.Effect<HttpClientResponse.HttpClientResponse, unknown>

/** The production `ForwardPost`: a Streamable HTTP POST to `<serve>/mcp` with the token the connection holds. */
export const httpPost =
  (client: HttpClient.HttpClient): ForwardPost =>
  request =>
    client.execute(
      HttpClientRequest.post(`${request.connection.url}/mcp`).pipe(
        HttpClientRequest.setHeaders({
          authorization: `Bearer ${Redacted.value(request.connection.token)}`,
          accept: 'application/json, text/event-stream',
          [forwardedCallerHeader]: request.claim,
          ...(request.session === undefined ? {} : { 'mcp-session-id': request.session }),
        }),
        HttpClientRequest.bodyText(request.body, 'application/json'),
      ),
    )

/** The JSON-RPC messages one reply carries: a JSON body, or the `data` of each event of an event stream. */
const messagesOf = (response: HttpClientResponse.HttpClientResponse): Stream.Stream<string, unknown> => {
  const type = response.headers['content-type'] ?? ''
  if (type.startsWith('text/event-stream')) {
    const events: Array<string> = []
    const parser = Sse.makeParser(event => {
      if (event._tag === 'Event' && event.data !== '') events.push(event.data)
    })
    return response.stream.pipe(
      Stream.decodeText(),
      Stream.flatMap(chunk => {
        parser.feed(chunk)
        return Stream.fromIterable(events.splice(0))
      }),
    )
  }
  if (type.startsWith('application/json'))
    return Stream.fromEffect(response.text).pipe(Stream.flatMap(text => Stream.fromIterable(text.split('\n').filter(line => line.trim() !== ''))))
  return Stream.empty
}

/** A request the serve took and never answered, which would change something twice if it were sent again. */
class AnswerLost extends Schema.TaggedError<AnswerLost>()('AnswerLost', { hint: Schema.String }) {}

/** The client cancelled the request before any serve took it: it is not sent, and nobody waits for an answer. */
// audit-justified error-hint: internal to the forwarder, which drops it; the client that cancelled gets no answer
class Withdrawn extends Schema.TaggedError<Withdrawn>()('Withdrawn', {}) {}

/** No serve answered within the wait; `why` is what the last look was refused with, when it was refused. */
class ServeSilent extends Schema.TaggedError<ServeSilent>()('ServeSilent', { why: Schema.optionalKey(Schema.String), hint: Schema.String }) {}

const rpcError = (id: string | number | null, message: string) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } })

/**
 * `notre mcp serve` when this home's `notre serve` answers: no kernel of its own, every MCP message the client writes is
 * POSTed to the serve's Streamable HTTP endpoint and every message it answers is written back as one line. The serve's
 * kernel runs the call — its plugins, its runs, its keepers — so a child left over from an earlier build has nothing of
 * its own to drive and no chunk of its own to load.
 *
 * A serve that restarted forgets the session (404): the client's `initialize` is replayed once, the request retried on the
 * new session and the client told the tool list changed. A serve that moved is found again through `reconnect`.
 *
 * A child born while the serve restarts has no `connection` yet: its first message, and any message whose POST fails,
 * waits up to `wait` for `reconnect` to find the serve, and is refused with the next step when none answers by then. A
 * message the serve took and lost is sent again only when that changes nothing (`resend.ts`): a tool call that may have
 * run answers so instead.
 */
export const forwardStdio = Effect.fn('mcp forward')(function* (options: {
  readonly connection: ServeConnection | undefined
  /** One look for the serve: `None` while none answers, a failure when one is there and cannot be used yet. */
  readonly reconnect: Effect.Effect<Option.Option<ServeConnection>, CliFailure>
  /** How long a message waits for a restarting serve to answer again. */
  readonly wait: Duration.Input
  readonly claim: ForwardedCaller
  readonly post: ForwardPost
  /** The client's messages, one JSON-RPC message per line. */
  readonly input: Stream.Stream<string, unknown>
  /** Where the client reads: each message arrives as one line ending in a newline. */
  readonly output: Sink.Sink<void, string, never, unknown>
}) {
  const claim = encodeClaim(options.claim)
  const out = yield* Queue.unbounded<string>()
  const handshake = yield* Semaphore.make(1)
  let connection = options.connection
  let session: string | undefined
  let initialize: string | undefined
  let initialized: string | undefined
  const readOnly = new ReadOnlyTools()
  const held = new HeldRequests()

  let refused: CliFailure | undefined
  const look = options.reconnect.pipe(
    Effect.tap(() => Effect.sync(() => (refused = undefined))),
    Effect.catch(error =>
      Effect.sync(() => {
        refused = error

        return Option.none<ServeConnection>()
      }),
    ),
  )
  const awaitServe = look.pipe(
    Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced('250 millis') }),
    Effect.timeoutOption(options.wait),
    Effect.map(Option.flatten),
    Effect.flatMap(found => {
      if (Option.isNone(found))
        return Effect.fail(
          refused === undefined ? new ServeSilent({ hint: 'notre serve status' }) : new ServeSilent({ why: refused.message, hint: refused.hint }),
        )
      connection = found.value
      return Effect.succeed(found.value)
    }),
  )
  /** Once a serve answers, unless the client cancelled `request` meanwhile. */
  const postWhenBack = (body: string, using: string | undefined, request: HeldRequest | undefined) =>
    Effect.flatMap(awaitServe, found =>
      request?.withdrawn === true ? Effect.fail(new Withdrawn()) : options.post({ connection: found, body, session: using, claim }),
    )
  const mayResend = (body: string) => Option.exists(decodeRpc(body), message => readOnly.mayResend(message))
  const answerLost = new AnswerLost({ hint: 'Check whether the call took effect before asking again.' })
  /**
   * A connection nobody took (the serve is restarting) is retried against wherever the serve answers next, for as long
   * as `wait` allows; one that broke after the serve took the message is retried once, and only when that is safe.
   */
  const send = (body: string, using: string | undefined, request?: HeldRequest) => {
    const again = postWhenBack(body, using, request)
    return (connection === undefined ? again : options.post({ connection, body, session: using, claim })).pipe(
      Effect.catch(error => {
        if (Schema.is(ServeSilent)(error) || Schema.is(Withdrawn)(error)) return Effect.fail(error)
        return Unanswered.neverArrived(error) || mayResend(body) ? again : Effect.fail(answerLost)
      }),
      Effect.catch(error => (Unanswered.neverArrived(error) ? again : Effect.fail(error))),
      // The token is the one a serve process minted for its own lifetime: a refused one ran nothing, and the serve that
      // replaced it is asked for its own.
      Effect.flatMap(reply => (reply.status === 401 ? Effect.andThen(Effect.ignore(reply.text), again) : Effect.succeed(reply))),
    )
  }
  const where = () => (connection === undefined ? 'notre serve' : `notre serve at ${connection.url}`)

  /** Replays the client's handshake on a new session; a second request that saw the same stale session waits and reuses it. */
  const reopen = (stale: string | undefined) =>
    handshake.withPermit(
      Effect.gen(function* () {
        if (session !== stale || initialize === undefined) return
        const opened = yield* send(initialize, undefined)
        yield* opened.text
        session = opened.headers['mcp-session-id']
        if (initialized !== undefined) yield* send(initialized, session).pipe(Effect.flatMap(reply => reply.text))
        yield* Queue.offer(out, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }))
      }),
    )

  /** `used` is the session this request went out on: a concurrent reopen may replace `session` before the 404 comes back. */
  const sendOnSession = (line: string, used: string | undefined, request: HeldRequest) =>
    send(line, used, request).pipe(
      Effect.flatMap(first =>
        first.status === 404 && used !== undefined
          ? reopen(used).pipe(Effect.andThen(Effect.suspend(() => send(line, session, request))))
          : Effect.succeed(first),
      ),
    )

  const relay = (line: string, request: HeldRequest) =>
    Effect.gen(function* () {
      const message = Option.getOrElse(decodeRpc(line), () => ({ method: undefined, id: undefined }))
      if (message.method === 'initialize') {
        initialize = line
        session = undefined
      }
      if (message.method === 'notifications/initialized') initialized = line
      const reply = yield* sendOnSession(line, session, request)
      if (message.method === 'initialize') session = reply.headers['mcp-session-id']
      if (reply.status >= 400) {
        yield* reply.text
        if (message.id !== undefined) yield* Queue.offer(out, rpcError(message.id, `${where()} answered ${reply.status}; next: notre serve status`))
        return
      }
      let answered = false
      const readReply = (from: HttpClientResponse.HttpClientResponse) =>
        messagesOf(from).pipe(
          Stream.runForEach(text => {
            const each = Option.getOrUndefined(decodeRpc(text))
            if (each !== undefined && each.method === undefined && each.id === message.id) answered = true
            if (each !== undefined) readOnly.learn(each)
            return Queue.offer(out, text)
          }),
          // A serve that stops cuts its open answers: whether this one is missing is read from what arrived.
          // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- the check of `answered` below is the recovery
          Effect.catch(() => Effect.void),
        )
      yield* readReply(reply)
      if (answered || message.id === undefined || message.method === undefined) return
      if (!mayResend(line)) return yield* answerLost
      yield* sendOnSession(line, session, request).pipe(Effect.flatMap(readReply))
      if (!answered) yield* answerLost
    }).pipe(
      Effect.catch(error => {
        if (Schema.is(Withdrawn)(error)) return Effect.void
        return Option.match(decodeRpc(line), {
          onNone: () => Effect.void,
          onSome: message => {
            if (message.id === undefined) return Effect.logWarning('an MCP notification did not reach notre serve', error)
            if (message.method === 'tools/call' && Schema.is(AnswerLost)(error)) return Queue.offer(out, Unanswered.lost(message.id))
            const { why, hint } = Schema.is(ServeSilent)(error) ? error : { why: undefined, hint: 'notre serve status' }
            return Queue.offer(out, rpcError(message.id, `${why ?? `${where()} did not answer`}; next: ${hint}`))
          },
        })
      }),
      Effect.ensuring(Effect.sync(() => held.release(request))),
    )

  yield* Stream.fromQueue(out).pipe(
    Stream.map(line => `${line}\n`),
    Stream.run(options.output),
    Effect.forkScoped,
  )
  // Notifications, answers and the handshake keep the client's order: every later message needs the session. A request
  // other than `initialize` runs on its own, so an elicitation answer reaches the serve while the tool call that asked for
  // it is still open. So does a cancellation: waiting for a serve, it would keep the next one from being read.
  const concurrent = (message: RpcMessage) =>
    message.method === 'notifications/cancelled' || (message.method !== undefined && message.method !== 'initialize' && message.id !== undefined)
  yield* options.input.pipe(
    Stream.filter(line => line.trim() !== ''),
    Stream.runForEach(line => {
      const message = Option.getOrElse(decodeRpc(line), (): RpcMessage => ({}))
      held.heed(message)
      const relayed = relay(line, held.hold(message))
      return concurrent(message) ? Effect.asVoid(Effect.forkScoped(relayed)) : relayed
    }),
  )
})
