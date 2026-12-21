import { Clock, Duration, Effect, Match, Queue, Redacted, Schedule, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { Socket } from 'effect/socket'
import { plainHttpRelayProblem } from './relay-url.ts'
import {
  decodeRelayEvents,
  decodeRelayFrame,
  encodeRelayRequest,
  type RelayChannelCommand,
  type RelayCommand,
  type RelayEvent,
  type RelayEvents,
  type RelayInbound,
  type RelayRequest,
} from './relay-wire.ts'

/** The relay socket or HTTP pull broke after it worked; the next session reconnects and the object replays what was not acked. */
// audit-justified error-hint: a reconnect signal runRelay retries on; it never reaches a person, RelayRefused does
export class RelayDropped extends Schema.TaggedError<RelayDropped>()('RelayDropped', { message: Schema.String }) {}

/** The socket never got through (no WebSocket on this network, a proxy refusing the upgrade): pull over HTTP instead. */
// audit-justified error-hint: runRelay catches it and pulls over HTTP instead; it never reaches a person
class RelayUnreachable extends Schema.TaggedError<RelayUnreachable>()('RelayUnreachable', { message: Schema.String }) {}

/** The object refused the relay token: no reconnect can help until the token matches. */
class RelayRefused extends Schema.TaggedError<RelayRefused>()('RelayRefused', { message: Schema.String, hint: Schema.String }) {}

const refusedToken = new RelayRefused({
  message: 'the Cloudflare relay refused the relay token',
  hint: 'Store the Worker’s RELAY_TOKEN value with `notre secrets set CHAT_BRIDGE_RELAY_TOKEN`, then restart `notre serve`.',
})

/**
 * A relay address over plain http to another machine (M66): the token would cross the network readable, so it is never
 * sent there. Undefined for https, or http to this machine itself.
 */
const plainHttp = (url: string) => {
  const problem = plainHttpRelayProblem(url)
  return problem === undefined
    ? undefined
    : new RelayRefused({
        message: `the relay token was not sent: ${problem}`,
        hint: 'Set `chat-bridge.relayUrl` to the relay’s https:// address with `notre config set`, then restart `notre serve`.',
      })
}

/** The object's close code for a socket whose first frame was not a `Hello` with the right token. */
const closeRefused = 4401

/** What the listener asks the live session to send besides acks and answers. */
export type RelayOutgoing = { readonly _tag: 'Rewatch' } | { readonly _tag: 'Touch'; readonly place: string }

interface RelayListenerOptions {
  /** The Worker's address, e.g. `https://notrecode-chat-bridge.<account>.workers.dev`. */
  readonly url: string
  /** The Worker's `RELAY_TOKEN`: the socket's first frame, the HTTP pull's bearer. */
  readonly token: Redacted.Redacted<string>
  /** The relay socket, dialed once per session. */
  readonly socket: Socket.Socket
  /** The watch list, read again for each `Watch` (a session start, a new mirror, a new channel). */
  readonly watch: Effect.Effect<Extract<RelayRequest, { readonly _tag: 'Watch' }>, RelayDropped>
  /** What each command's autocomplete offers, published at each session start. */
  readonly choices: Effect.Effect<ReadonlyArray<{ readonly name: string; readonly choices: ReadonlyArray<string> }>>
  readonly outgoing: Queue.Dequeue<RelayOutgoing>
  /**
   * Who handles an event: one platform's bridge, or (M70, a peer pulling Discord and Slack in one loop) the bridge of
   * the event's platform, none when that platform does not listen here (the event is acked and dropped).
   */
  readonly handlers: RelayHandlers | ((event: RelayEvent) => Effect.Effect<RelayHandlers | undefined>)
  /**
   * The session is accepted (socket welcomed, or the first HTTP pull answered) and watching; `moved` are the
   * conversations failover handed to another server while this one was away (M50), empty from an older relay.
   */
  readonly connected: (via: 'socket' | 'pull', moved: ReadonlyArray<string>) => Effect.Effect<void>
  /** How long an empty HTTP pull waits before the next one. */
  readonly pullIntervalMs: number
  /** How long the HTTP pull runs before the socket is tried again. */
  readonly socketRetryMs: number
  /**
   * A routed server (M45, D117 PROPOSED): it names itself, the object sends it only the events of conversations it owns
   * and the new posts it is picked for, and no lock is held. Absent, the single-listener path is unchanged.
   */
  readonly server?: RoutedIdentity
}

/**
 * What a relay listener hands its events to: the bridge's handlers for one platform (`message`, `command`, `press` and
 * `channelCommand` of `ChatHandlers` in `@notrecode/chat-bridge/contracts`), as the wire carries them, so a library
 * needs no plugin to name them.
 */
export interface RelayHandlers {
  readonly message: (message: RelayInbound) => Effect.Effect<void>
  readonly command: (
    command: RelayCommand,
  ) => Effect.Effect<{ readonly _tag: 'Reply'; readonly text: string } | { readonly _tag: 'Choices'; readonly choices: ReadonlyArray<string> }>
  readonly press: (press: RelayPress) => Effect.Effect<{ readonly _tag: 'Reply' | 'Update'; readonly text: string }>
  readonly channelCommand?: (command: RelayChannelCommand) => Effect.Effect<string>
}

/** A button press as a handler reads it (`ChatPress`): the pressed button's id, who pressed it and where. */
interface RelayPress {
  readonly id: string
  readonly button: string
  readonly place: string
  readonly authorId: string
  readonly moved?: boolean
}

/** The relay as `chatBridge.status` reports it (`ChatRelayStatus`): its servers, places and pending events, or the problem reading it. */
interface RelayStatus {
  readonly url: string
  readonly servers: number
  readonly places: number
  readonly pending: number
  readonly problem: string | null
  readonly hint: string | null
}

/** Who a routed server is to the relay: a stable id and its priority for new posts, higher first. */
export interface RoutedIdentity {
  readonly id: string
  readonly priority: number
}

/** Why a socket read failed: a refused token, a socket that never got through, or a drop after it worked. */
const closed = (reason: Socket.SocketErrorReason, welcomed: boolean): RelayRefused | RelayUnreachable | RelayDropped => {
  if (reason._tag === 'SocketCloseError' && reason.code === closeRefused) return refusedToken
  if (!welcomed) return new RelayUnreachable({ message: `the relay socket closed before it was accepted (${reason._tag})` })
  return new RelayDropped({ message: `the relay socket closed (${reason._tag})` })
}

const refusedOrDropped = (status: number): RelayRefused | RelayDropped =>
  status === 401 ? refusedToken : new RelayDropped({ message: `the relay answered ${status}` })

const textOf = (chunk: string | Uint8Array) => (typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))

/** One event to its handler, then its answer (commands, buttons: privately, or the button's message rewritten) through `send`; the caller acks after. */
const handleEvent = Effect.fn('chat-bridge relay event handle')(function* <E>(
  options: RelayListenerOptions,
  event: RelayEvent,
  send: (request: RelayRequest) => Effect.Effect<void, E>,
) {
  const handlers = typeof options.handlers === 'function' ? yield* options.handlers(event) : options.handlers
  if (handlers === undefined) return
  return yield* Match.valueTags(event, {
    Message: event => handlers.message(event.message),
    Command: event =>
      Effect.flatMap(handlers.command(event.command), answer =>
        answer._tag === 'Reply' ? send({ _tag: 'Answer', id: event.command.id, text: answer.text }) : Effect.void,
      ),
    Component: event =>
      Effect.flatMap(
        handlers.press({
          id: event.component.id,
          button: event.component.customId,
          place: event.component.place,
          authorId: event.component.authorId,
          ...(event.component.moved === true ? { moved: true } : {}),
        }),
        answer => send({ _tag: answer._tag === 'Update' ? 'Update' : 'Answer', id: event.component.id, text: answer.text }),
      ),
    // A channel command a routed Slack server was picked for (M66): its line goes back to the server Slack is waiting on.
    Channel: event =>
      Effect.flatMap(
        handlers.channelCommand === undefined ? Effect.succeed('This NOTREcode server takes no channel commands.') : handlers.channelCommand(event.channel),
        text => send({ _tag: 'Answer', id: event.channel.id, text }),
      ),
  })
})

/** Sends what the listener queued: a fresh watch list after a new mirror or channel, a touch after the bot posted. */
const sendOutgoing = <E>(options: RelayListenerOptions, item: RelayOutgoing, send: (request: RelayRequest) => Effect.Effect<void, E>) =>
  item._tag === 'Touch' ? send(item) : Effect.flatMap(options.watch, send)

const publish = Effect.fn('chat-bridge relay watch publish')(function* <E>(
  options: RelayListenerOptions,
  send: (request: RelayRequest) => Effect.Effect<void, E>,
) {
  yield* send(yield* options.watch)
  yield* Effect.forEach(yield* options.choices, choice => send({ _tag: 'Choices', name: choice.name, choices: choice.choices }), { discard: true })
})

/**
 * One socket session: `Hello` with the token, and after the object's `Welcome` the watch list and autocomplete choices;
 * then each event goes to the same handlers the Gateway listener feeds and is acked only after its handler returned,
 * one at a time in seq order, so an ack never covers an event still running.
 */
const socketSession = (options: RelayListenerOptions) =>
  Effect.scoped(
    Effect.gen(function* () {
      let welcomed = false
      const reader = yield* options.socket.reader.pipe(
        Effect.mapError(error => new RelayUnreachable({ message: `the relay socket did not open (${error.reason._tag})` })),
      )
      const writer = yield* options.socket.writer
      const send = (request: RelayRequest) =>
        writer
          .write(encodeRelayRequest(request))
          .pipe(Effect.mapError(error => new RelayDropped({ message: `the relay socket failed (${error.reason._tag})` })))
      const hello = { _tag: 'Hello' as const, token: Redacted.value(options.token) }
      yield* send(options.server === undefined ? hello : { ...hello, server: options.server.id, priority: options.server.priority })
      const handle = (raw: string) =>
        Effect.gen(function* () {
          const decoded = decodeRelayFrame(raw)
          if (decoded._tag === 'None') return
          const frame = decoded.value
          if (frame._tag === 'Welcome') {
            welcomed = true
            yield* publish(options, send)
            yield* Queue.take(options.outgoing).pipe(
              Effect.flatMap(item => sendOutgoing(options, item, send)),
              Effect.forever,
              Effect.ignore,
              Effect.forkScoped,
            )
            return yield* options.connected('socket', frame.moved ?? [])
          }
          yield* handleEvent(options, frame, send)
          yield* send({ _tag: 'Ack', seq: frame.seq })
        })
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- relay events are handled in seq order
      while (true) {
        const chunks = yield* reader.pull.pipe(Effect.mapError(error => closed(error.reason, welcomed)))
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- relay events are handled in seq order
        for (const chunk of chunks) yield* handle(textOf(chunk))
      }
    }),
  ).pipe(Effect.withSpan('chat-bridge relay socket session'))

/**
 * The HTTP pull, for a host whose network cannot hold the socket: `POST /relay` for the watch list, then
 * `GET /relay/events` until it returns nothing, each event handled and acked in order, and a pause between empty pulls.
 * It ends after `socketRetryMs` so the socket is tried again.
 */
const pullSession = Effect.fn('chat-bridge relay pull')(function* (options: RelayListenerOptions) {
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(options.url.replace(/\/$/u, ''))),
    HttpClient.mapRequest(HttpClientRequest.bearerToken(options.token)),
  )
  const call = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.mapError(error => new RelayDropped({ message: `the relay could not be reached (${error._tag})` })),
      Effect.flatMap(response => (response.status >= 200 && response.status < 300 ? Effect.succeed(response) : Effect.fail(refusedOrDropped(response.status)))),
    )
  const send = (request: RelayRequest) =>
    call(HttpClientRequest.post('/relay').pipe(HttpClientRequest.bodyText(encodeRelayRequest(request), 'application/json')))
  const server = options.server?.id
  const events = HttpClientRequest.get('/relay/events').pipe(HttpClientRequest.setUrlParam('after', '0'))
  const pull = call(server === undefined ? events : events.pipe(HttpClientRequest.setUrlParam('server', server))).pipe(
    Effect.flatMap(response => response.json),
    Effect.flatMap(decodeRelayEvents),
    Effect.catchTags({
      HttpClientError: () => Effect.fail(new RelayDropped({ message: 'the relay events could not be read' })),
      SchemaError: () => Effect.fail(new RelayDropped({ message: 'the relay sent events this server cannot read' })),
    }),
  )
  yield* publish(options, send)
  // The first page is read before the session counts as connected: it says which conversations moved away (M50), and
  // the bridge lets those go before `connected` recovers the rest from Discord history.
  let page: typeof RelayEvents.Type | undefined = yield* pull
  yield* options.connected('pull', page.moved ?? [])
  const until = (yield* Clock.currentTimeMillis) + options.socketRetryMs
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one pull at a time, events in seq order
  while ((yield* Clock.currentTimeMillis) < until) {
    yield* Effect.forEach(yield* Queue.clear(options.outgoing), item => sendOutgoing(options, item, send), { discard: true })
    page = page ?? (yield* pull)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- relay events are handled in seq order
    for (const event of page.events) {
      yield* handleEvent(options, event, send)
      yield* send(server === undefined ? { _tag: 'Ack', seq: event.seq } : { _tag: 'Ack', seq: event.seq, server })
    }
    if (page.events.length === 0) yield* Effect.sleep(Duration.millis(options.pullIntervalMs))
    page = undefined
  }
  return yield* new RelayDropped({ message: 'trying the relay socket again' })
})

/**
 * A resident relay listener: the socket, or the HTTP pull while the socket cannot get through; a session that never got
 * through reconnects after a backoff capped at a minute. It ends only with `RelayRefused`, whose hint names the repair.
 *
 * A session that did get through starts the backoff over: the HTTP pull ends on purpose every `socketRetryMs`, and a
 * peer of a routed hub (M60) pulls for good, so a backoff kept across sessions would grow to a minute offline every
 * few minutes, longer than the hub's presence window, and its conversations would wait or fail over for nothing.
 */
const runRelay = (options: RelayListenerOptions) =>
  Effect.suspend(() => {
    const refused = plainHttp(options.url)
    if (refused !== undefined) return Effect.fail(refused)
    let through = false
    const session = {
      ...options,
      connected: (via: 'socket' | 'pull', moved: ReadonlyArray<string>) =>
        Effect.andThen(
          Effect.sync(() => (through = true)),
          options.connected(via, moved),
        ),
    }
    return socketSession(session).pipe(
      Effect.catchTag('RelayUnreachable', error =>
        Effect.logWarning(`the chat-bridge relay socket did not get through (${error.message}); pulling over HTTP`).pipe(Effect.andThen(pullSession(session))),
      ),
      Effect.retry({
        while: error => error._tag === 'RelayDropped' && !through,
        schedule: Schedule.min([Schedule.exponential(Duration.seconds(1)), Schedule.spaced(Duration.minutes(1))]),
      }),
    )
  }).pipe(Effect.retry({ while: error => error._tag === 'RelayDropped', schedule: Schedule.spaced(Duration.seconds(1)) }))

/** The relay socket on this host's global WebSocket (Node 22+): `wss://<worker>/relay/socket`. */
const relaySocket = (url: string) =>
  Socket.makeWebSocket(`${url.replace(/^http/u, 'ws').replace(/\/$/u, '')}/relay/socket`).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal))

const decodeRelayStatus = Schema.decodeUnknownEffect(
  Schema.Struct({ servers: Schema.Int, pending: Schema.Int, places: Schema.Array(Schema.Struct({ place: Schema.String })) }),
)

/** `GET /relay/status`, as the object answers it to the relay token: never fails, a problem carries its repair. */
const relayStatus = Effect.fn('chat-bridge relay status read')(function* (options: { readonly url: string; readonly token: Redacted.Redacted<string> }) {
  const url = options.url.replace(/\/$/u, '')
  const unread = (problem: string, hint: string): RelayStatus => ({ url, servers: 0, places: 0, pending: 0, problem, hint })
  const refused = plainHttp(url)
  if (refused !== undefined) return unread(refused.message, refused.hint)
  const response = yield* (yield* HttpClient.HttpClient)
    .execute(HttpClientRequest.get(`${url}/relay/status`).pipe(HttpClientRequest.bearerToken(options.token)))
    .pipe(Effect.option)
  if (response._tag === 'None')
    return unread(
      'the relay could not be reached',
      `Check \`chat-bridge.relayUrl\` (${url}) and this server's network, then run \`notre chat-bridge status\` again.`,
    )
  if (response.value.status === 401) return unread(refusedToken.message, refusedToken.hint)
  if (response.value.status < 200 || response.value.status >= 300)
    return unread(
      `the relay answered ${response.value.status}`,
      'Redeploy the chat-bridge Worker (apps/chat-bridge-worker/README.md), then run `notre chat-bridge status` again.',
    )
  const read = yield* response.value.json.pipe(Effect.flatMap(decodeRelayStatus), Effect.option)

  if (read._tag === 'None')
    return unread(
      'the relay sent a status this server cannot read',
      'Redeploy the chat-bridge Worker from this checkout, then run `notre chat-bridge status` again.',
    )
  return {
    url,
    servers: read.value.servers,
    places: read.value.places.length,
    pending: read.value.pending,
    problem: null,
    hint: null,
  } satisfies RelayStatus
})

/** The owner's server side of the Cloudflare relay: the resident listener, the socket it dials, and what the object reports. */
export class RelayClient {
  static readonly run = runRelay
  static readonly socket = relaySocket
  static readonly status = relayStatus
}
