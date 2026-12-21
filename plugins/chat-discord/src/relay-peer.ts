import { Deferred, Duration, Effect, Option, Queue, type Redacted, Ref, Semaphore } from 'effect'
import type { Socket } from 'effect/socket'
import { RelayClient, type RelayDropped, type RelayHandlers, type RelayOutgoing, type RoutedIdentity } from './relay.ts'
import type { RelayEvent, RelayPlatform, WatchedPlace } from './relay-wire.ts'

/**
 * A peer of a hub routing Discord and Slack at once (multiplayer M70, D166 PROPOSED, VISION §6 items 24 and 34): this
 * server bridges both platforms and neither reaches it directly, so it pulls the hub's relay in one loop, sends one
 * watch list naming both platforms' places, and hands each event to its own platform's listener. Two loops would each
 * replace the other's watch list at the hub and double the pulls.
 */

/** What one platform's listener gives the shared loop while it listens. */
export interface PeerPort {
  readonly platform: RelayPlatform
  readonly handlers: RelayHandlers
  /** The bot's user id on this platform: the `Watch` names Discord's, whose own messages the Worker skips. */
  readonly bot: Effect.Effect<string, RelayDropped>
  readonly places: Effect.Effect<ReadonlyArray<WatchedPlace>>
  /** What each slash command's autocomplete offers (Discord's); Slack offers none. */
  readonly choices: Effect.Effect<ReadonlyArray<{ readonly name: string; readonly choices: ReadonlyArray<string> }>>
  /** The session is accepted: `moved` are the conversations failover took from this server while it was away. */
  readonly connected: (via: 'socket' | 'pull', moved: ReadonlyArray<string>) => Effect.Effect<void>
  /** The hub refused the relay token, or the address is plain http to another machine: no retry helps. */
  readonly refused: (error: { readonly message: string; readonly hint: string }) => Effect.Effect<void>
}

/** How long an event waits for its platform's listener to join at start, before it is dropped as nobody's. */
const joinWait = Duration.seconds(10)

const relayDefaults = { pullIntervalMs: 2_000, socketRetryMs: 5 * 60_000 }

export const makeRelayPeer = Effect.fn('chat-bridge relay peer make')(function* (input: {
  /** The hub's relay route, `https://<hub>/chat-bridge/relay` (plain http only to this machine). */
  readonly url: string
  readonly token: Redacted.Redacted<string>
  readonly routed: RoutedIdentity
  /** The platforms that will join: an event of another one is nobody's here. */
  readonly platforms: ReadonlyArray<RelayPlatform>
  readonly pullIntervalMs?: number | undefined
  readonly socketRetryMs?: number | undefined
  /** Defaults to the hub's socket address, which answers 426, so the loop pulls over HTTP; a test hands in its own. */
  readonly socket?: Socket.Socket | undefined
}) {
  /** What the listeners ask the session to send: a fresh watch list after a thread opened, a touch after a post. */
  const outgoing = yield* Queue.sliding<RelayOutgoing>(64)
  const state = yield* Ref.make<{
    readonly ports: ReadonlyMap<RelayPlatform, PeerPort>
    readonly session: Option.Option<{ readonly via: 'socket' | 'pull'; readonly moved: ReadonlyArray<string> }>
  }>({ ports: new Map(), session: Option.none() })
  const joined = new Map(yield* Effect.forEach(input.platforms, platform => Effect.map(Deferred.make<void>(), done => [platform, done] as const)))
  const refusedWith = yield* Ref.make<Option.Option<{ readonly message: string; readonly hint: string }>>(Option.none())
  /** One loop at a time, whichever listener runs it: a second waits and takes over if the first stops. */
  const loop = yield* Semaphore.make(1)
  const ports = Effect.map(Ref.get(state), current => [...current.ports.values()])

  const watch = Effect.gen(function* () {
    const listening = yield* ports
    const first = listening.find(port => port.platform === 'discord') ?? listening[0]
    const bot = first === undefined ? '' : yield* first.bot
    const places = yield* Effect.forEach(listening, port => Effect.map(port.places, each => each.map(place => ({ ...place, platform: port.platform }))))

    return { _tag: 'Watch' as const, bot, places: places.flat(), server: input.routed.id, priority: input.routed.priority }
  })
  const choices = Effect.map(
    Effect.flatMap(ports, listening => Effect.forEach(listening, port => port.choices)),
    each => each.flat(),
  )

  /** An event's listener: an event that names no platform is Discord's, as the Worker and a Discord-only hub send it. */
  const handlersOf = (event: RelayEvent) =>
    Effect.gen(function* () {
      const platform = event.platform ?? 'discord'
      const waited = joined.get(platform)
      if (waited === undefined) {
        yield* Effect.logWarning(`the relay sent a ${platform} event, which this server does not bridge; it is dropped`)
        return undefined
      }
      const current = (yield* Ref.get(state)).ports.get(platform)
      if (current !== undefined) return current.handlers
      yield* Deferred.await(waited).pipe(Effect.timeoutOption(joinWait))
      const late = (yield* Ref.get(state)).ports.get(platform)
      if (late === undefined) yield* Effect.logWarning(`a ${platform} event arrived while no ${platform} listener runs here; it is dropped`)

      return late?.handlers
    })

  const connected = (via: 'socket' | 'pull', moved: ReadonlyArray<string>) =>
    Effect.flatMap(
      Ref.modify(state, current => [[...current.ports.values()], { ...current, session: Option.some({ via, moved }) }]),
      listening => Effect.forEach(listening, port => port.connected(via, moved), { discard: true }),
    )

  const session = (port: PeerPort) =>
    Effect.gen(function* () {
      const refused = yield* Ref.get(refusedWith)
      if (refused._tag === 'Some') return yield* port.refused(refused.value)
      yield* RelayClient.run({
        url: input.url,
        token: input.token,
        // The hub answers its socket 426, so the session pulls over HTTP, as a single platform's peer does.
        socket: input.socket ?? (yield* RelayClient.socket(input.url)),
        watch,
        choices,
        outgoing,
        handlers: handlersOf,
        connected,
        pullIntervalMs: input.pullIntervalMs ?? relayDefaults.pullIntervalMs,
        socketRetryMs: input.socketRetryMs ?? relayDefaults.socketRetryMs,
        server: input.routed,
      }).pipe(
        // Only this listener is told here: every other one is waiting for the loop and reads the refusal when it gets it,
        // so each platform says it stopped once.
        Effect.catchTag('RelayRefused', error =>
          Effect.andThen(Ref.set(refusedWith, Option.some({ message: error.message, hint: error.hint })), port.refused(error)),
        ),
      )
    }).pipe(Effect.ensuring(Ref.update(state, current => ({ ...current, session: Option.none() }))))

  return {
    /** Where the listeners queue what the session sends besides acks and answers. */
    outgoing,
    /**
     * Runs while one platform listens: it joins the loop (a running session re-sends the watch list with its places and
     * tells it it is connected), and the first to join runs the loop for all of them until it stops.
     */
    run: (port: PeerPort) =>
      Effect.gen(function* () {
        const running = yield* Ref.modify(state, current => [current.session, { ...current, ports: new Map([...current.ports, [port.platform, port]]) }])
        const done = joined.get(port.platform)
        if (done !== undefined) yield* Deferred.succeed(done, undefined)
        yield* Queue.offer(outgoing, { _tag: 'Rewatch' })
        if (running._tag === 'Some') yield* port.connected(running.value.via, running.value.moved)
        yield* loop.withPermits(1)(session(port))
      }).pipe(Effect.ensuring(Ref.update(state, current => ({ ...current, ports: new Map([...current.ports].filter(([each]) => each !== port.platform)) })))),
  }
})

export type RelayPeer = Effect.Success<ReturnType<typeof makeRelayPeer>>
