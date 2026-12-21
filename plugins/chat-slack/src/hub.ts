import type { ChatHandlers, ChatInbound } from '@notrecode/chat-bridge/contracts'
import {
  decodeRelayEvent,
  encodeRelayEvent,
  handedOver,
  type HubOptions,
  hubStore,
  onlineAt,
  placeOfEvent,
  pullPresenceMs,
  type RelayEvent,
  Router,
  serveRelay,
  type WatchedPlace,
} from '@notrecode/chat-discord/contracts'
import { Clock, Duration, Effect, Match, Queue, Ref } from 'effect'

/**
 * The server behind a Slack app's one Request URL, routing for several NOTREcode servers (multiplayer M66, D158
 * PROPOSED, VISION §6 item 34). Slack signs every event to that one address, so this server checks the signature and
 * routes the event with the router Discord's Gateway holder uses (M60): a thread's messages to the server that owns its
 * conversation, a new post or a channel command to one available server, an offline server's events held until it
 * pulls. The others pull with the relay protocol (`@notrecode/chat-discord/contracts`) and post to Slack themselves.
 */

/** Slack's `response_url` takes answers for thirty minutes; an answer later than that has nowhere to go. */
const responseLifetimeMs = 30 * 60_000
const defaultTickMs = 1_000
const waitingLine = 'A message is waiting here: the NOTREcode server that holds this conversation is offline. It gets the message as soon as it is back.'
const movedLine =
  'This conversation moved to another NOTREcode server: the one that held it stayed offline. New messages here, and the ones waiting, go to the new one; earlier history stays with the old one.'

/** Where a moved conversation's earlier history is: Slack's link to the channel, as the hub knows no message link. */
const channelUrl = (message: { readonly place: string }) => `https://slack.com/app_redirect?channel=${message.place.split('/')[0] ?? ''}`

/** An interaction acknowledged here that another server answers: where its answer goes, while Slack still takes it. */
interface Waiting {
  readonly reply: (text: string, update: boolean) => Effect.Effect<void>
  readonly expiresAt: number
}

export const makeSlackHub = Effect.fn('chat-bridge slack hub make')(function* (input: {
  readonly options: HubOptions
  /** Posts one line in a place (a thread `C/ts`, or a channel): the waiting and moved lines. */
  readonly say: (place: string, line: string) => Effect.Effect<void>
}) {
  const { sql, server } = input.options
  const self = server.id
  const tickMs = input.options.tickMs ?? defaultTickMs
  const store = hubStore(sql)
  yield* store(() => Router.migrate(sql))
  /** True while this server listens: before that the others are told 503 and retry, as from a Discord standby. */
  const active = yield* Ref.make(false)
  const kick = yield* Queue.sliding<void>(1)
  const waiting = new Map<string, Waiting>()
  const now = Clock.currentTimeMillis
  const online = onlineAt({ sql, self, presenceMs: input.options.presenceMs ?? pullPresenceMs })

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

  const answer = (id: string, text: string, update: boolean) =>
    Effect.gen(function* () {
      const at = yield* now
      for (const [key, each] of waiting) if (each.expiresAt < at) waiting.delete(key)
      const held = waiting.get(id)
      if (held === undefined) return
      waiting.delete(id)
      yield* held.reply(text, update)
    })

  /** One held event of this server's own, as a peer handles it; an interaction failover handed here is answered too. */
  const handleOwn = (handlers: ChatHandlers, event: RelayEvent) =>
    Match.valueTags(event, {
      Message: each => handlers.message(each.message),
      // A Slack thread command travels as its message, so no routed `Command` is ever queued here.
      Command: () => Effect.void,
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
      Channel: each =>
        Effect.flatMap(handlers.channelCommand?.(each.channel) ?? Effect.succeed('This NOTREcode server takes no channel commands.'), text =>
          answer(each.channel.id, text, false),
        ),
    })

  /** Failover, then this server's own held events in order, each acked once handled. */
  const tick = (handlers: ChatHandlers) =>
    Effect.gen(function* () {
      const at = yield* now
      const available = yield* online(at)
      const moved = yield* store(() =>
        Router.failover(sql, { online: available, now: at, afterMs: input.options.failoverMs ?? 0 }).map(move => {
          Router.transfer(sql, {
            place: move.place,
            from: move.from,
            to: move.to,
            rewrite: body => {
              const event = decodeRelayEvent(body)
              return event._tag === 'Some' && placeOfEvent(event.value) === move.place ? encodeRelayEvent(handedOver(event.value, channelUrl)) : undefined
            },
          })
          return move.place
        }),
      )
      yield* Effect.forEach(moved, place => input.say(place, movedLine), { discard: true })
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
    kick: Queue.offer(kick, undefined).pipe(Effect.asVoid),
    /** Beside the Slack listener: failover and this server's own events, at each tick or kick; `rewatch` re-lists its places. */
    run: (handlers: ChatHandlers, rewatch: Effect.Effect<void>) =>
      Effect.gen(function* () {
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one tick at a time
        while (true) {
          yield* Effect.raceFirst(Effect.sleep(Duration.millis(tickMs)), Queue.take(kick))
          yield* rewatch
          yield* tick(handlers).pipe(Effect.catch(error => Effect.logWarning(`${error.message}; ${error.hint}`)))
        }
      }),

    /**
     * A person's message: handled here when this server owns its place or nobody routed watches it, otherwise held for
     * its server, with the waiting line once per outage when that server is offline.
     */
    message: (inbound: ChatInbound, local: (inbound: ChatInbound) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        const at = yield* now
        const available = yield* online(at)
        const routed = yield* store(() => {
          const route = Router.route(sql, { place: inbound.place, message: inbound.id, online: available, now: at })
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
          const body = encodeRelayEvent(Router.moved(sql, inbound.place) ? handedOver(event, channelUrl) : event)
          Router.enqueue(sql, { server: route.server, key: inbound.id, body })
          if (route.server === self) return { _tag: 'Own' as const }
          return { _tag: 'Held' as const, waiting: !route.online && Router.waiting(sql, { place: inbound.place, server: route.server, now: at }) }
        })
        if (routed._tag === 'Local') return yield* local(inbound)
        // This server's own place goes through its outbox too, so a message never overtakes the ones failover handed it.
        if (routed._tag === 'Own') return yield* Queue.offer(kick, undefined)
        if (routed.waiting) yield* input.say(inbound.place, waitingLine)
      }).pipe(Effect.catchTag('HubStoreFailed', error => Effect.andThen(Effect.logWarning(`${error.message}; handled here`), local(inbound)))),

    /**
     * A press or a channel command Slack waits on: handled here unless another server owns its place (a press) or is
     * picked for it (a command, routed as a new post there would be); then it is queued for that server, and its answer
     * goes to `reply` when that server sends it back.
     */
    interaction: (interaction: {
      readonly event: RelayEvent
      readonly reply: (text: string, update: boolean) => Effect.Effect<void>
      readonly local: (moved: boolean) => Effect.Effect<void>
    }) =>
      Effect.gen(function* () {
        const { event } = interaction
        const id = event._tag === 'Component' ? event.component.id : event._tag === 'Channel' ? event.channel.id : ''
        const place = placeOfEvent(event)
        const at = yield* now
        const available = yield* online(at)
        const route = yield* store(() => ({
          decided: Router.route(sql, { place, message: id, online: available, now: at }),
          moved: Router.moved(sql, place),
        }))
        if (route.decided._tag === 'Legacy' || route.decided.server === self) return yield* interaction.local(route.moved)
        const owner = route.decided.server
        waiting.set(id, { reply: interaction.reply, expiresAt: at + responseLifetimeMs })
        yield* store(() => Router.enqueue(sql, { server: owner, key: id, body: encodeRelayEvent(route.moved ? handedOver(event, channelUrl) : event) }))
      }).pipe(Effect.catchTag('HubStoreFailed', error => Effect.andThen(Effect.logWarning(`${error.message}; handled here`), interaction.local(false)))),

    /** One relay request from another server, answered as the Worker answers it. */
    serve: serveRelay({
      options: input.options,
      active,
      inactive: 'this NOTREcode server is not listening for Slack right now; it is starting or stopping',
      answer,
      // One workspace per Slack app: there is no other one to start listening in.
      admit: () => Effect.void,
    }),
  }
})

export type SlackHub = Effect.Success<ReturnType<typeof makeSlackHub>>
