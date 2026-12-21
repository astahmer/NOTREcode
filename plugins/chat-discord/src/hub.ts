import type { ChatCommandName, ChatHandlers, ChatInbound } from '@notrecode/chat-bridge/contracts'
import { Clock, Duration, Effect, Match, Queue, Ref } from 'effect'
import type { DiscordInteraction } from './gateway.ts'
import type { RelayOutgoing } from './relay.ts'
import { type HubOptions, hubStore, onlineAt as onlineWithin, pullPresenceMs, serveRelay } from './relay-serve.ts'
import { decodeRelayEvent, encodeRelayEvent, handedOver, placeOfEvent, type RelayEvent, type WatchedPlace } from './relay-wire.ts'
import type { makeDiscordRest } from './rest.ts'
import { Router } from './router.ts'

export { type HubOptions, type HubSql, HubStoreFailed } from './relay-serve.ts'

/**
 * A server holding the bot's Gateway for several NOTREcode servers (multiplayer M60, D146 PROPOSED, VISION §6 item 34).
 * Discord allows one Gateway connection per bot that reads every message, so one server keeps it (under the
 * single-listener lock, as before) and routes each event with the Cloudflare Worker's own rules (`router.ts`): a
 * thread's messages to the server that owns its conversation, a new channel post to one available server, an offline
 * server's events held until it pulls again, a conversation moved after the failover window. The other servers pull
 * over HTTP with the relay protocol they already speak (`relay-wire.ts`), so they need no change and take no lock.
 */

type DiscordRest = Effect.Success<ReturnType<typeof makeDiscordRest>>

/** The Worker's values (`apps/chat-bridge-worker/src/object.ts`): the same lines, so a chat reads the same whichever relays. */
const interactionLifetimeMs = 15 * 60_000
const defaultTickMs = 1_000
const waitingLine = 'A message is waiting here: the NOTREcode server that holds this conversation is offline. It gets the message as soon as it is back.'
const movedLine =
  'This conversation moved to another NOTREcode server: the one that held it stayed offline. New messages here, and the ones waiting, go to the new one; earlier history stays with the old one.'

/** The interaction another server answers: its token, kept for Discord's 15 minutes and only in this process. */
interface Deferred {
  readonly token: string
  readonly kind: 'command' | 'component'
  readonly expiresAt: number
}

export const makeHub = Effect.fn('chat-bridge hub make')(function* (input: {
  readonly options: HubOptions
  readonly rest: DiscordRest
  readonly applicationId: Ref.Ref<string | undefined>
  /** Admit a Discord server another server listens in, so its messages reach the router. */
  readonly admit: (guild: string) => Effect.Effect<void>
  /** What the adapter queues for a relay: a `Rewatch` re-reads this server's own watch list. */
  readonly outgoing: Queue.Dequeue<RelayOutgoing>
}) {
  const { sql, server } = input.options
  const self = server.id
  const presenceMs = input.options.presenceMs ?? pullPresenceMs
  const tickMs = input.options.tickMs ?? defaultTickMs
  const store = hubStore(sql)
  yield* store(() => Router.migrate(sql))
  /** True while this server holds the lock: a standby server answers 503, so the others retry instead of pulling nothing. */
  const active = yield* Ref.make(false)
  /** Wakes the loop at once when an event was held for this server itself, or its watch list changed. */
  const kick = yield* Queue.sliding<void>(1)
  const deferred = new Map<string, Deferred>()
  const now = Clock.currentTimeMillis
  const onlineAt = onlineWithin({ sql, self, presenceMs })

  /** This server's own list: its mirrors and channels, under the bot it is. */
  const watchSelf = (places: ReadonlyArray<WatchedPlace>) =>
    Effect.flatMap(now, at =>
      store(() =>
        Router.watch(sql, {
          server: self,
          priority: server.priority,
          places: places.map(each => ({ place: each.place, guild: each.guild, kind: each.kind ?? 'mirror' })),
          now: at,
        }),
      ),
    )

  /** The answer to an interaction acknowledged here: a slash command's placeholder edited, a press's reply or rewrite. */
  const answer = (id: string, text: string, update: boolean) =>
    Effect.gen(function* () {
      const at = yield* now
      for (const [key, each] of deferred) if (each.expiresAt < at) deferred.delete(key)
      const held = deferred.get(id)
      const applicationId = yield* Ref.get(input.applicationId)
      if (held === undefined || applicationId === undefined) return
      deferred.delete(id)
      yield* input.rest
        .answerDeferred({ applicationId, token: held.token, kind: held.kind, text, update })
        .pipe(Effect.catchTag('DiscordRequestFailed', error => Effect.logWarning(`an interaction another server answered was not shown: ${error.message}`)))
    })

  const say = (place: string, line: string) =>
    input.rest
      .send({ channelId: place, content: line })
      .pipe(Effect.catchTag('DiscordRequestFailed', error => Effect.logWarning(`the chat-bridge router could not post in ${place}: ${error.message}`)))

  /** One held event of this server's own, handled as the relay client would, then answered if it was an interaction. */
  const handleOwn = (handlers: ChatHandlers, event: RelayEvent) =>
    Match.valueTags(event, {
      Message: each => handlers.message(each.message),
      Command: each =>
        Effect.flatMap(handlers.command(each.command), reply => (reply._tag === 'Reply' ? answer(each.command.id, reply.text, false) : Effect.void)),
      Component: each =>
        Effect.flatMap(
          handlers.press({
            id: each.component.id,
            button: each.component.customId,
            place: each.component.place,
            authorId: each.component.authorId,
            ...(each.component.moved === true ? { moved: true } : {}),
          }),
          reply => answer(each.component.id, reply.text, reply._tag === 'Update'),
        ),
      // Discord's commands are per thread: a channel command is Slack's (M66) and never routed here.
      Channel: () => Effect.void,
    })

  /** Failover, then this server's own held events in order, each acked once handled. */
  const tick = (handlers: ChatHandlers) =>
    Effect.gen(function* () {
      const at = yield* now
      const online = yield* onlineAt(at)
      const moved = yield* store(() =>
        Router.failover(sql, { online, now: at, afterMs: input.options.failoverMs ?? 0 }).map(move => {
          Router.transfer(sql, {
            place: move.place,
            from: move.from,
            to: move.to,
            rewrite: body => {
              const event = decodeRelayEvent(body)
              return event._tag === 'Some' && placeOfEvent(event.value) === move.place ? encodeRelayEvent(handedOver(event.value)) : undefined
            },
          })
          return move.place
        }),
      )
      yield* Effect.forEach(moved, place => say(place, movedLine), { discard: true })
      const held = yield* store(() => Router.events(sql, { server: self, after: 0 }))
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- held events are handled in seq order
      for (const row of held) {
        const event = decodeRelayEvent(row.body)
        if (event._tag === 'Some') yield* handleOwn(handlers, event.value)
        yield* store(() => Router.ack(sql, { server: self, seq: row.seq }))
      }
    })

  return {
    active,
    watchSelf,
    /** Runs beside the Gateway listener: the failover check and this server's own events, at each tick or kick. */
    run: (handlers: ChatHandlers, places: Effect.Effect<ReadonlyArray<WatchedPlace>>) =>
      Effect.gen(function* () {
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one tick at a time
        while (true) {
          yield* Effect.raceFirst(Effect.sleep(Duration.millis(tickMs)), Queue.take(kick))
          const queued = yield* Queue.clear(input.outgoing)
          if (queued.some(item => item._tag === 'Rewatch'))
            yield* Effect.flatMap(places, watchSelf).pipe(Effect.catch(error => Effect.logWarning(error.message)))
          yield* tick(handlers).pipe(Effect.catch(error => Effect.logWarning(`${error.message}; ${error.hint}`)))
        }
      }),
    kick: Queue.offer(kick, undefined).pipe(Effect.asVoid),

    /**
     * A person's message from the Gateway: handled here when this server owns its place or nobody routed watches it,
     * otherwise held for its server, with the waiting line once per outage when that server is offline.
     */
    message: (inbound: ChatInbound, local: (inbound: ChatInbound) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        const at = yield* now
        const online = yield* onlineAt(at)
        const routed = yield* store(() => {
          const route = Router.route(sql, { place: inbound.place, message: inbound.id, online, now: at })
          if (route._tag === 'Legacy') return { _tag: 'Local' as const }
          const message = {
            id: inbound.id,
            place: inbound.place,
            guild: inbound.guild,
            authorId: inbound.authorId,
            authorName: inbound.authorName,
            text: inbound.text,
            ...(inbound.authorAvatar === undefined ? {} : { authorAvatar: inbound.authorAvatar }),
          }
          const event: RelayEvent = { _tag: 'Message', seq: 0, message }
          Router.enqueue(sql, { server: route.server, key: inbound.id, body: encodeRelayEvent(Router.moved(sql, inbound.place) ? handedOver(event) : event) })
          if (route.server === self) return { _tag: 'Own' as const }
          return { _tag: 'Held' as const, waiting: !route.online && Router.waiting(sql, { place: inbound.place, server: route.server, now: at }) }
        })
        if (routed._tag === 'Local') return yield* local(inbound)
        // This server's own place goes through its outbox too, so a message never overtakes the ones failover handed it.
        if (routed._tag === 'Own') return yield* Queue.offer(kick, undefined)
        if (routed.waiting) yield* say(inbound.place, waitingLine)
      }).pipe(Effect.catchTag('HubStoreFailed', error => Effect.andThen(Effect.logWarning(`${error.message}; handled here`), local(inbound)))),

    /**
     * A slash command or a button press: answered here as before unless another server owns its place; then Discord gets
     * a private placeholder at once (it waits three seconds at most) and the owner's answer replaces it when it pulls.
     */
    interaction: (interaction: DiscordInteraction, name: ChatCommandName | undefined, local: (moved: boolean) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        if (interaction.kind === 'suggest') return yield* local(false)
        const at = yield* now
        const online = yield* onlineAt(at)
        const route = yield* store(() => {
          const decided = Router.route(sql, { place: interaction.channelId, message: interaction.id, online, now: at })
          return { decided, moved: Router.moved(sql, interaction.channelId) }
        })
        if (route.decided._tag === 'Legacy' || route.decided.server === self) return yield* local(route.moved)
        const owner = route.decided.server
        const kind = interaction.kind === 'press' ? ('component' as const) : ('command' as const)
        if (kind === 'command' && name === undefined) return
        const acknowledged = yield* input.rest.defer({ id: interaction.id, token: interaction.token, kind }).pipe(
          Effect.as(true),
          Effect.catchTag('DiscordRequestFailed', error =>
            Effect.as(Effect.logWarning(`an interaction for another server was not acknowledged: ${error.message}`), false),
          ),
        )
        if (!acknowledged) return
        deferred.set(interaction.id, { token: interaction.token, kind, expiresAt: at + interactionLifetimeMs })
        const event: RelayEvent =
          name === undefined || kind === 'component'
            ? {
                _tag: 'Component',
                seq: 0,
                component: { id: interaction.id, customId: interaction.name, place: interaction.channelId, authorId: interaction.userId },
              }
            : {
                _tag: 'Command',
                seq: 0,
                command: { id: interaction.id, kind: 'run', name, value: interaction.value, place: interaction.channelId, authorId: interaction.userId },
              }
        yield* store(() => Router.enqueue(sql, { server: owner, key: interaction.id, body: encodeRelayEvent(route.moved ? handedOver(event) : event) }))
      }).pipe(Effect.catchTag('HubStoreFailed', error => Effect.andThen(Effect.logWarning(`${error.message}; handled here`), local(false)))),

    /** One relay request from another server, answered as the Worker answers it (`relay-serve.ts`). */
    serve: serveRelay({
      options: input.options,
      active,
      inactive: 'this server does not hold the bot’s Discord Gateway right now; another one does, or it is reconnecting',
      answer,
      admit: input.admit,
    }),
  }
})

export type ChatHub = Effect.Success<ReturnType<typeof makeHub>>
