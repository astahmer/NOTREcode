import { Clock, Duration, Effect, Match, Queue, Ref, Semaphore } from 'effect'
import type { RelayHandlers } from './relay.ts'
import { type HubOptions, pullPresenceMs, RelayRoute } from './relay-serve.ts'
import { decodeRelayEvent, encodeRelayEvent, handedOver, placeOfEvent, type RelayEvent, type RelayPlatform, type WatchedPlace } from './relay-wire.ts'
import { Router } from './router.ts'

/**
 * The platform of a place nothing names one for: an event or a watch list from a server built before M70. A Slack
 * channel id is a capital `C`, `G` or `D` then capitals and digits (a thread adds `/<ts>`); a Discord id is digits.
 */
const guessPlatform = (place: string): RelayPlatform => (/^[CGD][A-Z0-9]+(?:\/\d+\.\d+)?$/u.test(place) ? 'slack' : 'discord')

/**
 * The server that hears a chat platform for several NOTREcode servers and routes each event to the one that should
 * answer it: Discord's Gateway holder (multiplayer M60, D146 PROPOSED), the server behind Slack's one Request URL (M66,
 * D158 PROPOSED), or since M70 (D166 PROPOSED, VISION §6 items 24 and 34) one server doing both for an installation
 * that bridges Discord and Slack at once. It routes with the Cloudflare Worker's rules (`router.ts`): a conversation's
 * events to the server that owns it, a new post or a channel command to one available server, an offline server's
 * events held until it pulls again, a conversation moved after the failover window. The others pull over HTTP with the
 * relay protocol (`relay-wire.ts`).
 *
 * One hub, one router and one loop serve every platform it hears: each platform's listener attaches while it listens,
 * the router keys each claim by platform and conversation, and this server's own held events go to the listener of
 * their platform. Before M70 each platform kept its own copy of this loop.
 */

const defaultTickMs = 1_000
/** The Worker's lines (`apps/chat-bridge-worker/src/object.ts`): the same words, so a chat reads the same whichever relays. */
const waitingLine = 'A message is waiting here: the NOTREcode server that holds this conversation is offline. It gets the message as soon as it is back.'
const movedLine =
  'This conversation moved to another NOTREcode server: the one that held it stayed offline. New messages here, and the ones waiting, go to the new one; earlier history stays with the old one.'

/** Why a standby hub answers 503, in the words of what it hears. */
const inactiveLine = {
  discord: 'this server does not hold the bot’s Discord Gateway right now; another one does, or it is reconnecting',
  slack: 'this NOTREcode server is not listening for Slack right now; it is starting or stopping',
  both: 'this NOTREcode server is not listening for Discord or Slack right now; it does not hold the bot’s Discord Gateway, or it is starting or stopping',
}

/** What a platform hands the hub once, when its adapter is made: how to speak in its places, where its history is. */
export interface HubPlatform {
  /** Posts one line in a place: the waiting and moved lines. Never fails: a line that cannot be posted is logged. */
  readonly say: (place: string, line: string) => Effect.Effect<void>
  /** Where a moved conversation's earlier history is, for the server that adopts it. */
  readonly movedUrl: (message: { readonly guild: string; readonly place: string }) => string
  /** Listen in one more Discord server a peer watches in; Slack has one workspace and leaves it out. */
  readonly admit?: (guild: string) => Effect.Effect<void>
}

/** One platform's listener while it listens: its bridge's handlers, for this server's own events, and its own places. */
export interface HubListener {
  readonly handlers: RelayHandlers
  readonly places: Effect.Effect<ReadonlyArray<WatchedPlace>>
}

/** A person's message as the platform's listener decoded it (`ChatInbound`): what the hub routes and the event carries. */
interface HubInbound {
  readonly id: string
  readonly place: string
  readonly guild: string
  readonly authorId: string
  readonly authorName: string
  readonly authorAvatar?: string | undefined
  readonly text: string
}

/** An interaction acknowledged here that another server answers: where its answer goes, while the platform still takes it. */
interface Waiting {
  readonly reply: (text: string, update: boolean) => Effect.Effect<void>
  readonly expiresAt: number
}

/** The id an interaction is answered under: the command's, the press's or the channel command's. */
const idOf = (event: RelayEvent) =>
  Match.valueTags(event, {
    Message: each => each.message.id,
    Command: each => each.command.id,
    Component: each => each.component.id,
    Channel: each => each.channel.id,
  })

export const makeRoutedHub = Effect.fn('chat-bridge hub make')(function* (input: {
  readonly options: HubOptions
  /** The platforms this server hears for the others: one, or Discord and Slack together. */
  readonly platforms: ReadonlyArray<RelayPlatform>
}) {
  const { sql, server } = input.options
  const self = server.id
  const tickMs = input.options.tickMs ?? defaultTickMs
  const store = RelayRoute.store(sql)
  const only = input.platforms.length === 1 ? input.platforms[0] : undefined
  yield* store(() => {
    Router.migrate(sql)
    if (input.platforms.includes('slack')) Router.rekeySlack(sql)
  })
  /** A place's platform: what its event or watch list named, else the one this hub hears, else what its id looks like. */
  const platformOf = (place: string, named: RelayPlatform | undefined): RelayPlatform => named ?? only ?? guessPlatform(place)
  /** A hub hearing both names every event's platform; a Discord-only one sends them as the Worker does. */
  const tagAll = only === undefined
  const tag = (platform: RelayPlatform, event: RelayEvent): RelayEvent => (platform === 'slack' || tagAll ? { ...event, platform } : event)
  /** True while a platform listens here: before that the others are told 503 and retry instead of pulling nothing. */
  const active = yield* Ref.make(false)
  /** Wakes the loop at once when an event was held for this server itself, or its watch list changed. */
  const kick = yield* Queue.sliding<void>(1)
  const rewatchWanted = yield* Ref.make(false)
  const platforms = new Map<RelayPlatform, HubPlatform>()
  const listeners = yield* Ref.make<ReadonlyMap<RelayPlatform, HubListener>>(new Map())
  /** One loop at a time, whichever platform's listener runs it: a second waits and takes over if the first stops. */
  const loop = yield* Semaphore.make(1)
  const waiting = new Map<string, Waiting>()
  const now = Clock.currentTimeMillis
  const online = RelayRoute.onlineAt({ sql, self, presenceMs: input.options.presenceMs ?? pullPresenceMs })

  const say = (platform: RelayPlatform, place: string, line: string) =>
    platforms.get(platform)?.say(place, line) ?? Effect.logWarning(`the chat-bridge router has no ${platform} listener to post in ${place}`)
  const moved = (platform: RelayPlatform, event: RelayEvent) => handedOver(event, platforms.get(platform)?.movedUrl)

  /** This server's own list: every listening platform's mirrors and channels, under the keys the router reads. */
  const watchSelf = Effect.gen(function* () {
    const attached = [...(yield* Ref.get(listeners))]
    const listed = yield* Effect.forEach(attached, ([platform, listener]) => Effect.map(listener.places, places => places.map(each => ({ ...each, platform }))))
    const at = yield* now
    yield* store(() =>
      Router.watch(sql, {
        server: self,
        priority: server.priority,
        places: listed.flat().map(each => ({ place: Router.keyOf(each.platform, each.place), guild: each.guild, kind: each.kind ?? 'mirror' })),
        now: at,
      }),
    )
  }).pipe(Effect.catch(error => Effect.logWarning(`${error.message}; ${error.hint}`)))

  /** The answer to an interaction acknowledged here, from the server that owns its place. */
  const answer = (id: string, text: string, update: boolean) =>
    Effect.gen(function* () {
      const at = yield* now
      for (const [key, each] of waiting) if (each.expiresAt < at) waiting.delete(key)
      const held = waiting.get(id)
      if (held === undefined) return
      waiting.delete(id)
      yield* held.reply(text, update)
    })

  /** One held event of this server's own, handled as a peer handles it, then answered if it was an interaction. */
  const handleOwn = (handlers: RelayHandlers, event: RelayEvent) =>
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
      Channel: each =>
        Effect.flatMap(handlers.channelCommand?.(each.channel) ?? Effect.succeed('This NOTREcode server takes no channel commands.'), text =>
          answer(each.channel.id, text, false),
        ),
    })

  /** Failover, then this server's own held events in order, each to its platform's listener and gone once handled. */
  const tick = Effect.gen(function* () {
    const at = yield* now
    const available = yield* online(at)
    const moves = yield* store(() =>
      Router.failover(sql, { online: available, now: at, afterMs: input.options.failoverMs ?? 0 }).map(move => {
        Router.transfer(sql, {
          place: move.place,
          from: move.from,
          to: move.to,
          rewrite: body => {
            const event = decodeRelayEvent(body)
            if (event._tag === 'None') return undefined
            const platform = platformOf(placeOfEvent(event.value), event.value.platform)
            return Router.keyOf(platform, placeOfEvent(event.value)) === move.place ? encodeRelayEvent(tag(platform, moved(platform, event.value))) : undefined
          },
        })
        return move.place
      }),
    )
    yield* Effect.forEach(moves, key => say(Router.platformOfKey(key), Router.placeOfKey(key), movedLine), { discard: true })
    const attached = yield* Ref.get(listeners)
    const held = yield* store(() => Router.events(sql, { server: self, after: 0 }))
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- held events are handled in seq order
    for (const row of held) {
      const event = decodeRelayEvent(row.body)
      if (event._tag === 'Some') {
        const listener = attached.get(platformOf(placeOfEvent(event.value), event.value.platform))
        // A platform not listening here right now keeps its events until it is back; the others go on.
        if (listener === undefined) continue
        yield* handleOwn(listener.handlers, event.value)
      }
      yield* store(() => Router.done(sql, { server: self, seq: row.seq }))
    }
  })

  const ticking = Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one tick at a time
    while (true) {
      yield* Effect.raceFirst(Effect.sleep(Duration.millis(tickMs)), Queue.take(kick))
      if (yield* Ref.getAndSet(rewatchWanted, false)) yield* watchSelf
      yield* tick.pipe(Effect.catch(error => Effect.logWarning(`${error.message}; ${error.hint}`)))
    }
  })

  const detach = (platform: RelayPlatform) =>
    Effect.flatMap(
      Ref.updateAndGet(listeners, attached => new Map([...attached].filter(([each]) => each !== platform))),
      attached => Ref.set(active, attached.size > 0),
    )
  const attach = (platform: RelayPlatform, listener: HubListener) =>
    Effect.gen(function* () {
      yield* Ref.update(listeners, attached => new Map([...attached, [platform, listener]]))
      yield* Ref.set(active, true)
      yield* watchSelf

      return loop
        .withPermits(1)(ticking)
        .pipe(Effect.ensuring(detach(platform)))
    }).pipe(Effect.onInterrupt(() => detach(platform)))

  return {
    active,
    /** Re-lists this server's own places now: after READY, when its bridge's places may have changed. */
    watchSelf,
    /** A thread opened here: its place is listed at the next tick, which comes at once. */
    rewatch: Ref.set(rewatchWanted, true).pipe(Effect.andThen(Queue.offer(kick, undefined)), Effect.asVoid),

    /** A platform's adapter joins this hub once, when it is made. */
    register: (platform: RelayPlatform, given: HubPlatform) => Effect.sync(() => void platforms.set(platform, given)),

    /**
     * Runs while a platform listens: its places are listed before anything is routed (as a peer's `Watch` is), and the
     * one loop (failover, and this server's own events for every listening platform) runs at each tick or kick. When the
     * listener that ran the loop stops, another still listening takes it over.
     */
    run: (platform: RelayPlatform, listener: HubListener) => Effect.flatMap(attach(platform, listener), running => running),
    /** `run` in two steps: the places are listed when this returns, and the loop runs when what it returns does. */
    attach,

    /**
     * A person's message: handled here when this server owns its place or nobody routed watches it, otherwise held for
     * its server, with the waiting line once per outage when that server is offline.
     */
    message: <Inbound extends HubInbound>(platform: RelayPlatform, inbound: Inbound, local: (inbound: Inbound) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        const at = yield* now
        const available = yield* online(at)
        const place = Router.keyOf(platform, inbound.place)
        const routed = yield* store(() => {
          const route = Router.route(sql, { place, message: Router.keyOf(platform, inbound.id), online: available, now: at })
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
          const body = encodeRelayEvent(tag(platform, Router.moved(sql, place) ? moved(platform, event) : event))
          Router.enqueue(sql, { server: route.server, key: Router.keyOf(platform, inbound.id), body })
          if (route.server === self) return { _tag: 'Own' as const }
          return { _tag: 'Held' as const, waiting: !route.online && Router.waiting(sql, { place, server: route.server, now: at }) }
        })
        if (routed._tag === 'Local') return yield* local(inbound)
        // This server's own place goes through its outbox too, so a message never overtakes the ones failover handed it.
        if (routed._tag === 'Own') return yield* Queue.offer(kick, undefined)
        if (routed.waiting) yield* say(platform, inbound.place, waitingLine)
      }).pipe(Effect.catchTag('HubStoreFailed', error => Effect.andThen(Effect.logWarning(`${error.message}; handled here`), local(inbound)))),

    /**
     * A slash command, a button press or a channel command the platform waits on: handled here unless another server
     * owns its place (or is picked for it, as a new post there would be). Then `acknowledge` tells the platform at once
     * (Discord's placeholder; Slack was answered already), the event is queued for that server, and its answer goes to
     * `reply` when that server sends it back, while the platform still takes one.
     */
    interaction: (interaction: {
      readonly platform: RelayPlatform
      readonly event: RelayEvent
      readonly reply: (text: string, update: boolean) => Effect.Effect<void>
      readonly local: (moved: boolean) => Effect.Effect<void>
      readonly acknowledge?: Effect.Effect<boolean>
      /** How long the platform takes an answer: Discord's fifteen minutes, Slack's `response_url` thirty. */
      readonly lifetimeMs: number
    }) =>
      Effect.gen(function* () {
        const { event, platform } = interaction
        const id = idOf(event)
        const place = Router.keyOf(platform, placeOfEvent(event))
        const at = yield* now
        const available = yield* online(at)
        const route = yield* store(() => ({
          decided: Router.route(sql, { place, message: Router.keyOf(platform, id), online: available, now: at }),
          moved: Router.moved(sql, place),
        }))
        if (route.decided._tag === 'Legacy' || route.decided.server === self) return yield* interaction.local(route.moved)
        const owner = route.decided.server
        if (interaction.acknowledge !== undefined && !(yield* interaction.acknowledge)) return
        waiting.set(id, { reply: interaction.reply, expiresAt: at + interaction.lifetimeMs })
        const body = encodeRelayEvent(tag(platform, route.moved ? moved(platform, event) : event))
        yield* store(() => Router.enqueue(sql, { server: owner, key: Router.keyOf(platform, id), body }))
      }).pipe(Effect.catchTag('HubStoreFailed', error => Effect.andThen(Effect.logWarning(`${error.message}; handled here`), interaction.local(false)))),

    /** One relay request from another server, answered as the Worker answers it (`relay-serve.ts`). */
    serve: RelayRoute.serve({
      options: input.options,
      active,
      inactive: inactiveLine[only ?? 'both'],
      answer,
      admit: guild => platforms.get('discord')?.admit?.(guild) ?? Effect.void,
      platformOf,
      tagAll,
    }),
  }
})

export type RoutedHub = Effect.Success<ReturnType<typeof makeRoutedHub>>
