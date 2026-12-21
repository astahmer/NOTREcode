import { type ChatAdapter, ChatAdapterFailed, chatCommandNames, type ChatConnection, type ChatHandlers } from '@notrecode/chat-bridge/contracts'
import { Duration, Effect, Option, Queue, type Redacted, Ref, Stream, SubscriptionRef } from 'effect'
import { HttpClient } from 'effect/http'
import type { Socket } from 'effect/socket'
import { DiscordGateway } from './gateway.ts'
import { DiscordAuthor } from '@notrecode/chat-relay/discord-message'
import { type BridgeInstance, describeHolder, type GuardVerdict, type LockHolder, makeGuard } from './guard.ts'
import { RelayClient, RelayDropped, type RelayOutgoing, type RoutedIdentity } from '@notrecode/chat-relay/relay'
import type { RelayPeer } from '@notrecode/chat-relay/relay-peer'
import type { HubOptions } from '@notrecode/chat-relay/relay-serve'
import { makeRoutedHub, type RoutedHub } from '@notrecode/chat-relay/routed-hub'
import type { RelayEvent, WatchedPlace } from '@notrecode/chat-relay/relay-wire'
import { makeDiscordRest, type SlashCommand } from './rest.ts'

/** `chat-bridge.transport: relay`: Discord reaches this server through the Cloudflare object instead of a Gateway socket. */
export interface RelayTransport {
  /** The Worker's address, e.g. `https://notrecode-chat-bridge.<account>.workers.dev`. */
  readonly url: string
  /** The Worker's `RELAY_TOKEN`, resolved server-side from `secret:CHAT_BRIDGE_RELAY_TOKEN`. */
  readonly token: Redacted.Redacted<string>
  /** Defaults to `wss://<url>/relay/socket` on the host's WebSocket; a test hands in its own. */
  readonly socket?: Socket.Socket | undefined
  /** How long an empty HTTP pull waits (when the socket cannot get through); defaults to 2 s, the object's active read rate. */
  readonly pullIntervalMs?: number
  /** How long the HTTP pull runs before the socket is tried again; defaults to 5 minutes. */
  readonly socketRetryMs?: number
  /**
   * `chat-bridge.routing: routed` (M45, D117 PROPOSED): this server names itself to the relay, which sends it only its
   * own conversations and the new posts it is picked for, so several servers share one bot without the lock. Unset,
   * the single-listener lock decides who listens, as before.
   */
  readonly routed?: RoutedIdentity | undefined
}

export interface DiscordAdapterOptions {
  readonly token: Redacted.Redacted<string>
  /** The server mirrors live in; messages from any other server are dropped. */
  readonly guildId: string
  /** The text channel each mirror opens its public thread in. */
  readonly channelId: string
  /** Defaults to the Discord Gateway over the host's WebSocket; a test hands in its own. Unused with `relay`. */
  readonly socket?: Socket.Socket
  /** The Gateway's address when `socket` is not handed in: Discord's, unless a fake Gateway stands in for it (M60). */
  readonly gatewayUrl?: string | undefined
  /**
   * Route for several servers on this bot while holding its Gateway (M60, D146 PROPOSED): the others pull this server's
   * relay at `/chat-bridge/relay`. Unset, the Gateway's events all go to this server's bridge, as before.
   */
  readonly hub?: HubOptions | undefined
  /**
   * The hub this installation shares with its Slack bridge (M70, D166 PROPOSED): one router and one loop for both
   * platforms. Unset with `hub`, Discord gets a hub of its own, as before.
   */
  readonly routedHub?: RoutedHub | undefined
  /** Listen through the Cloudflare relay instead of the Gateway; posting still goes to Discord's REST API from here. */
  readonly relay?: RelayTransport | undefined
  /**
   * The pull loop this installation shares with its Slack bridge when one hub routes both (M70): `relay` names the
   * hub, and this peer runs the one session for both platforms. Unset, Discord runs its own session, as before.
   */
  readonly relayPeer?: RelayPeer | undefined
  /** Defaults to Discord's REST root. */
  readonly baseUrl?: string | undefined
  /** Where avatars are fetched from (M57); defaults to Discord's CDN, a test hands in its fake. */
  readonly cdn?: string | undefined
  /** The channel the single-listener lock lives in; defaults to `channelId`. */
  readonly lockChannelId?: string | undefined
  /** This NOTREcode server, as the single-listener lock names it. */
  readonly instance: BridgeInstance
  /** The lock's lease and how often its holder renews it (and a standby server looks again). */
  readonly lease?: { readonly ttlMs: number; readonly renewMs: number }
}

/** A crashed holder frees the bot after 90 s; a holder renews every 30 s, so two missed renewals still hold. */
const defaultLease = { ttlMs: 90_000, renewMs: 30_000 }

const standbyHint = 'Stop that server, or run `notre chat-bridge takeover` on this one (a person runs it) to listen from here.'

const relayDefaults = { pullIntervalMs: 2_000, socketRetryMs: 5 * 60_000 }

const discordCdn = 'https://cdn.discordapp.com'

/** The largest picture read: a 64-pixel PNG is a few KiB, so anything past this is not one. */
const maxAvatarBytes = 262_144

/**
 * Discord as a chat-bridge platform: a mirror is a public thread in the configured channel, a post is one message with
 * mentions off, and the listener is a resident Gateway connection that reconnects on drops and reports a refused token
 * or a withheld intent through `chatBridge.status` with the repair.
 */
/** The thread's route, one slash command per part, each with suggestions while it is typed. */
const slashCommands: ReadonlyArray<SlashCommand> = [
  { name: 'model', description: 'The model the next turns in this thread run on' },
  { name: 'effort', description: 'The reasoning effort of the next turns in this thread' },
  { name: 'profile', description: 'The agent profile the next turns in this thread run as' },
].map(command => ({
  name: command.name,
  description: command.description,
  type: 1,
  options: [{ name: command.name, description: command.description, type: 3, required: true, autocomplete: true }],
}))

export interface DiscordChatAdapter extends ChatAdapter {
  /** Every connection state from now on, starting with the current one. */
  readonly connectionChanges: Stream.Stream<ChatConnection>
}

export const discordAdapter = Effect.fn('discord adapter make')(function* (
  options: DiscordAdapterOptions,
): Effect.fn.Return<DiscordChatAdapter, never, HttpClient.HttpClient> {
  const socket = options.socket ?? (yield* DiscordGateway.socketAt(options.gatewayUrl))
  const http = yield* HttpClient.HttpClient
  const rest = yield* makeDiscordRest({ token: options.token, baseUrl: options.baseUrl })
  const connection = yield* SubscriptionRef.make<ChatConnection>({
    platform: 'discord',
    state: 'connecting',
    bot: null,
    guild: options.guildId,
    channel: options.channelId,
    problem: null,
    hint: null,
  })
  // Who `owner` means: the application's owner or team, read from Discord and kept once a read succeeds. A failed read
  // means nobody for now and is asked again next time: kept, one bad moment at connect left the bridge ownerless for good.
  const known = yield* Ref.make<Option.Option<Effect.Success<typeof rest.application>>>(Option.none())
  const application = Effect.flatMap(Ref.get(known), cached =>
    Option.match(cached, {
      onSome: Effect.succeed,
      onNone: () =>
        rest.application.pipe(
          Effect.tap(read => Ref.set(known, Option.some(read))),
          Effect.tapError(error => Effect.logWarning(`the bot's application could not be read: ${error.message}; ${error.hint}`)),
        ),
    }),
  )
  const owners = application.pipe(
    Effect.map(each => each.owners),
    Effect.orElseSucceed(() => []),
  )
  /** The servers mirrors live in: the configured one, the bound ones the listener is told, and every one a thread opens in. */
  const guilds = yield* Ref.make<ReadonlySet<string>>(new Set([options.guildId]))
  /** The application id (from READY, or read over REST by the relay listener); commands can be registered once it is known. */
  const applicationId = yield* Ref.make<string | undefined>(undefined)
  const register = (guildId: string) =>
    Effect.flatMap(Ref.get(applicationId), applicationId =>
      applicationId === undefined
        ? Effect.void
        : rest
            .registerCommands({ applicationId, guildId, commands: slashCommands })
            .pipe(
              Effect.catchTag('DiscordRequestFailed', error =>
                Effect.logWarning(
                  `the slash commands were not registered on server ${guildId}: ${error.message}; reinvite the bot with the applications.commands scope, then restart notre serve`,
                ),
              ),
            ),
    )
  /** What the relay listener sends besides acks: a fresh watch list, a touch after a post; the oldest goes when it overflows. */
  const outgoing = options.relayPeer?.outgoing ?? (yield* Queue.sliding<RelayOutgoing>(64))
  /** A hub re-lists its own places at once; a relay listener sends the item at its next turn. */
  const toRelay = (item: RelayOutgoing) =>
    hub !== undefined
      ? item._tag === 'Rewatch'
        ? hub.rewatch
        : Effect.void
      : options.relay === undefined
        ? Effect.void
        : Queue.offer(outgoing, item).pipe(Effect.asVoid)
  /** Threads this server opened since it started: watched before the bridge has stored their binding. */
  const opened = yield* Ref.make<ReadonlyArray<WatchedPlace>>([])
  /** Admit a server, registering the commands there when it is new and the bot is connected. */
  const admit = (guildId: string) =>
    Effect.flatMap(
      Ref.modify(guilds, known => (known.has(guildId) ? [false, known] : [true, new Set([...known, guildId])])),
      added => (added ? register(guildId) : Effect.void),
    )
  const failed = (error: { readonly message: string; readonly hint: string }) => new ChatAdapterFailed({ message: error.message, hint: error.hint })
  const lease = options.lease ?? defaultLease
  const guard = yield* makeGuard({ rest, channelId: options.lockChannelId ?? options.channelId, instance: options.instance, ttlMs: lease.ttlMs })
  /** A takeover wakes a server waiting in standby at once instead of at its next look. */
  const wake = yield* Queue.sliding<void>(1)
  /** The router for several servers, when this one holds the Gateway for them; a router it cannot open leaves the lock path. */
  const hub: RoutedHub | undefined =
    options.routedHub ??
    (options.hub === undefined
      ? undefined
      : yield* makeRoutedHub({ options: options.hub, platforms: ['discord'] }).pipe(
          Effect.catchTag('HubStoreFailed', error =>
            Effect.as(Effect.logWarning(`the chat-bridge router did not start, so this server listens alone: ${error.message}; ${error.hint}`), undefined),
          ),
        ))
  if (hub !== undefined)
    yield* hub.register('discord', {
      say: (place, line) =>
        rest.send({ channelId: place, content: line }).pipe(
          Effect.asVoid,
          Effect.catchTag('DiscordRequestFailed', error => Effect.logWarning(`the chat-bridge router could not post in ${place}: ${error.message}`)),
        ),
      movedUrl: message => `https://discord.com/channels/${message.guild}/${message.place}`,
      admit,
    })

  const pause = Effect.raceFirst(Effect.sleep(Duration.millis(lease.renewMs)), Queue.take(wake))
  const standby = (holder: LockHolder) =>
    SubscriptionRef.update(connection, current => ({
      ...current,
      state: 'standby' as const,
      bot: null,
      problem: `another NOTREcode server listens to this bot: ${describeHolder(holder)}`,
      hint: standbyHint,
    }))
  /** The holder's renewals while it listens; ends with the server that took the lease over. */
  const keepLease = (held: Ref.Ref<string>) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one renewal per period, in order
      while (true) {
        yield* Effect.sleep(Duration.millis(lease.renewMs))
        const verdict = yield* guard
          .renew(yield* Ref.get(held))
          .pipe(
            Effect.catchTag('DiscordRequestFailed', error => Effect.as(Effect.logWarning(`the chat-bridge lock was not renewed: ${error.message}`), undefined)),
          )
        if (verdict === undefined) continue
        if (verdict._tag === 'Standby') return verdict.holder
        yield* Ref.set(held, verdict.messageId)
      }
    })
  /**
   * Listen only while this server holds the lock: wait in standby while another live server holds it, stop listening
   * when a takeover moves it, and drop the lock on a clean stop so the next server need not wait out the lease.
   */
  const guarded = <E>(gateway: Effect.Effect<void, E>) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one lock decision at a time
      while (true) {
        const verdict: GuardVerdict | undefined = yield* guard.acquire(false).pipe(
          Effect.catchTag('DiscordRequestFailed', error =>
            Effect.as(
              SubscriptionRef.update(connection, current => ({
                ...current,
                state: 'connecting' as const,
                problem: `the chat-bridge lock in channel ${options.lockChannelId ?? options.channelId} could not be read: ${error.message}`,
                hint: `${error.hint} The bot also needs Read Message History there: it is how two servers on one bot agree which one listens.`,
              })),
              undefined,
            ),
          ),
        )
        if (verdict === undefined) {
          yield* pause
          continue
        }
        if (verdict._tag === 'Standby') {
          yield* standby(verdict.holder)
          yield* pause
          continue
        }
        yield* SubscriptionRef.update(connection, current => ({ ...current, state: 'connecting' as const, problem: null, hint: null }))
        const held = yield* Ref.make(verdict.messageId)
        const listening = gateway.pipe(
          Effect.catch(error => Effect.logWarning(`the Discord listener stopped: ${String(error)}`)),
          Effect.as(undefined),
        )
        const outcome = yield* Effect.raceFirst(listening, keepLease(held)).pipe(Effect.onInterrupt(() => Effect.flatMap(Ref.get(held), guard.release)))
        // The gateway ended for good (a refused token or intent): its state says why; the lock goes with it.
        if (outcome === undefined) return yield* Effect.flatMap(Ref.get(held), guard.release)
        yield* standby(outcome)
      }
    })
  /**
   * The places this server wants to hear: the configured channel, the bridge's places and every thread opened here
   * since. A routed server says which place is its own conversation and which takes new posts for anyone: every channel
   * the bridge lists (not only the configured one) is a channel, or the first server to list a shared channel would own
   * all its new posts, even while it is offline and another is up. Read for a relay's `Watch` and for a hub's own list.
   */
  const watchedPlaces = (handlers: ChatHandlers, routed: boolean) =>
    Effect.gen(function* () {
      const wanted = [{ place: options.channelId, guild: options.guildId }, ...(yield* handlers.places), ...(yield* Ref.get(opened))]

      const places = new Map<string, WatchedPlace>()
      const kindOf = (each: (typeof wanted)[number]) =>
        !routed
          ? {}
          : { kind: each.place === options.channelId ? ('channel' as const) : 'kind' in each && each.kind !== undefined ? each.kind : ('mirror' as const) }
      for (const each of wanted)
        if (!places.has(each.place))
          places.set(
            each.place,
            each.after === undefined
              ? { place: each.place, guild: each.guild, ...kindOf(each) }
              : { place: each.place, guild: each.guild, after: each.after, ...kindOf(each) },
          )
      return [...places.values()]
    })
  const refused = (error: { readonly message: string; readonly hint: string }) =>
    Effect.andThen(
      SubscriptionRef.update(connection, current => ({ ...current, state: 'refused' as const, problem: error.message, hint: error.hint })),
      Effect.logWarning(`the Discord bridge stopped: ${error.message}; ${error.hint}`),
    )
  const gatewayListener = (handlers: ChatHandlers) =>
    DiscordGateway.run({
      socket,
      token: options.token,
      admitsGuild: guildId => Effect.map(Ref.get(guilds), known => known.has(guildId)),
      onReady: bot =>
        Effect.gen(function* () {
          yield* SubscriptionRef.update(connection, current => ({ ...current, state: 'ready' as const, bot: bot.name, problem: null, hint: null }))
          yield* Ref.set(applicationId, bot.applicationId)
          yield* handlers.ready()
          yield* Effect.forEach(yield* Ref.get(guilds), register, { discard: true, concurrency: 'unbounded' })
          // A hub lists its own places in the router before routing anything, as a relay server's `Watch` does.
          if (hub !== undefined) yield* hub.watchSelf
        }),
      onInteraction: interaction => {
        // A command this bridge did not register (an older registration, another app's) is left unanswered.
        const name = chatCommandNames.find(each => each === interaction.name)
        const local = (moved: boolean) => {
          const flag = moved ? { moved: true } : {}
          if (interaction.kind === 'press')
            return handlers.press({ id: interaction.id, button: interaction.name, place: interaction.channelId, authorId: interaction.userId, ...flag }).pipe(
              Effect.flatMap(answer => rest.respond({ id: interaction.id, token: interaction.token, answer })),
              Effect.catchTag('DiscordRequestFailed', error => Effect.logWarning(`a button press was not answered: ${error.message}`)),
            )
          if (name === undefined) return Effect.void
          return handlers
            .command({
              id: interaction.id,
              kind: interaction.kind === 'suggest' ? 'suggest' : 'run',
              name,
              value: interaction.value,
              place: interaction.channelId,
              authorId: interaction.userId,
              ...flag,
            })
            .pipe(
              Effect.flatMap(answer => rest.respond({ id: interaction.id, token: interaction.token, answer })),
              Effect.catchTag('DiscordRequestFailed', error => Effect.logWarning(`a slash command was not answered: ${error.message}`)),
            )
        }
        if (interaction.kind !== 'press' && name === undefined) return Effect.void
        // A suggestion is answered here at once: its choices are this server's own, and Discord waits for them.
        if (hub === undefined || interaction.kind === 'suggest') return local(false)
        const kind = interaction.kind === 'press' ? ('component' as const) : ('command' as const)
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
        return hub.interaction({
          platform: 'discord',
          event,
          local,
          // Discord waits three seconds at most: a private placeholder now, the owner's answer replaces it when it pulls.
          acknowledge: rest.defer({ id: interaction.id, token: interaction.token, kind }).pipe(
            Effect.as(true),
            Effect.catchTag('DiscordRequestFailed', error =>
              Effect.as(Effect.logWarning(`an interaction for another server was not acknowledged: ${error.message}`), false),
            ),
          ),
          reply: (text, update) =>
            Effect.flatMap(Ref.get(applicationId), app =>
              app === undefined
                ? Effect.void
                : rest
                    .answerDeferred({ applicationId: app, token: interaction.token, kind, text, update })
                    .pipe(
                      Effect.catchTag('DiscordRequestFailed', error =>
                        Effect.logWarning(`an interaction another server answered was not shown: ${error.message}`),
                      ),
                    ),
            ),
          // An interaction token answers for fifteen minutes.
          lifetimeMs: 15 * 60_000,
        })
      },
      onMessage: message => {
        const inbound = {
          id: message.id,
          place: message.channelId,
          guild: message.guildId,
          authorId: message.authorId,
          authorName: message.authorName,
          ...(message.authorAvatar === undefined ? {} : { authorAvatar: message.authorAvatar }),
          text: message.content,
        }
        return hub === undefined ? handlers.message(inbound) : hub.message('discord', inbound, handlers.message)
      },
    }).pipe(Effect.catchTag('DiscordGatewayRefused', refused))
  /**
   * The relay listener: the Cloudflare object reads Discord and queues people's messages and interactions; this server
   * dials out to it, so it needs no public address. The watch list is the configured channel, the bridge's places and
   * every thread opened here since; slash commands are registered over REST, as the object answers their autocomplete.
   */
  const relayListener = (handlers: ChatHandlers, relay: RelayTransport) =>
    Effect.gen(function* () {
      const bot = yield* Effect.cached(rest.me)
      const watch = Effect.gen(function* () {
        const me = yield* bot
        const watch = { _tag: 'Watch' as const, bot: me.id, places: yield* watchedPlaces(handlers, relay.routed !== undefined) }

        return relay.routed === undefined ? watch : { ...watch, server: relay.routed.id, priority: relay.routed.priority }
      }).pipe(Effect.mapError(error => new RelayDropped({ message: `${error.message}; ${error.hint}` })))
      const choices = Effect.forEach(chatCommandNames, name =>
        handlers
          .command({ id: `choices-${name}`, kind: 'suggest', name, value: '', place: options.channelId, authorId: '' })
          .pipe(Effect.map(answer => ({ name, choices: answer._tag === 'Choices' ? answer.choices : [] }))),
      )
      const connected = (_via: 'socket' | 'pull', moved: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const me = yield* bot.pipe(Effect.orElseSucceed(() => ({ id: '', name: 'Discord bot' })))
          yield* SubscriptionRef.update(connection, current => ({ ...current, state: 'ready' as const, bot: me.name, problem: null, hint: null }))
          const app = yield* application.pipe(Effect.option)
          if (app._tag === 'Some') yield* Ref.set(applicationId, app.value.id)
          // Before recovery: a conversation failover moved away is let go, never read again from history here.
          if (moved.length > 0 && handlers.movedAway !== undefined) yield* handlers.movedAway(moved)
          yield* handlers.ready()
          yield* Effect.forEach(yield* Ref.get(guilds), register, { discard: true, concurrency: 'unbounded' })
        })
      // One session for both platforms when a hub routes them together (M70): this listener joins it.
      if (options.relayPeer !== undefined)
        return yield* options.relayPeer.run({
          platform: 'discord',
          handlers,
          bot: Effect.map(bot, me => me.id).pipe(Effect.mapError(error => new RelayDropped({ message: `${error.message}; ${error.hint}` }))),
          places: watchedPlaces(handlers, true),
          choices,
          connected,
          refused,
        })
      yield* Queue.clear(outgoing)
      return yield* RelayClient.run({
        url: relay.url,
        token: relay.token,
        socket: relay.socket ?? (yield* RelayClient.socket(relay.url)),
        watch,
        choices,
        outgoing,
        handlers,
        connected,
        pullIntervalMs: relay.pullIntervalMs ?? relayDefaults.pullIntervalMs,
        socketRetryMs: relay.socketRetryMs ?? relayDefaults.socketRetryMs,
        ...(relay.routed === undefined ? {} : { server: relay.routed }),
      })
    }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.catchTag('RelayRefused', refused))
  return {
    platform: 'discord',
    openThread: input => {
      const channel = input.channel ?? options.channelId
      const guild = input.guild ?? options.guildId
      return rest.startThread({ channelId: channel, name: input.name, fromMessage: input.fromMessage }).pipe(
        Effect.mapError(failed),
        Effect.tap(() => admit(guild)),
        Effect.tap(thread => Ref.update(opened, places => [...places, { place: thread.id, guild }]).pipe(Effect.andThen(toRelay({ _tag: 'Rewatch' })))),
        Effect.map(thread => ({ place: thread.id, channel, guild, url: `https://discord.com/channels/${guild}/${thread.id}` })),
      )
    },
    history: input => rest.history({ channelId: input.place, guildId: input.guild, after: input.after }).pipe(Stream.mapError(failed)),
    // The bot just spoke in this place: people usually answer, so the relay reads it at its active rate.
    post: input =>
      rest.send({ channelId: input.place, content: input.text, buttons: input.buttons }).pipe(
        Effect.mapError(failed),
        Effect.tap(() => toRelay({ _tag: 'Touch', place: input.place })),
      ),
    listen: handlers => {
      const listener: Effect.Effect<void, unknown> =
        options.relay !== undefined
          ? relayListener(handlers, options.relay)
          : hub === undefined
            ? gatewayListener(handlers)
            : // The hub routes only while it holds the lock and the Gateway; it answers the others 503 otherwise.
              Effect.raceFirst(gatewayListener(handlers), hub.run('discord', { handlers, places: watchedPlaces(handlers, true) }))
      // A routed server needs no lock: the relay sends each event to one server, so two never answer one message.
      const held = options.relay?.routed === undefined ? guarded(listener) : listener
      return Ref.update(guilds, known => new Set([...known, ...handlers.guilds])).pipe(Effect.andThen(held.pipe(Effect.forkScoped, Effect.asVoid)))
    },
    // A guest's picture for their profile (M57): the 64-pixel PNG the CDN renders from the avatar hash. Only an id and a
    // hash in Discord's own shapes build a path, so nothing a poster typed can steer the fetch elsewhere.
    avatar: input => {
      const hash = DiscordAuthor.avatarKeyOf({ avatar: input.key })
      if (hash === undefined || !/^\d{1,25}$/.test(input.user)) return Effect.succeed(undefined)
      return http.get(`${options.cdn ?? discordCdn}/avatars/${input.user}/${hash}.png?size=64`).pipe(
        Effect.flatMap(response => (response.status === 200 ? response.arrayBuffer : Effect.succeed(undefined))),
        Effect.map(buffer => (buffer === undefined || buffer.byteLength > maxAvatarBytes ? undefined : new Uint8Array(buffer))),
        Effect.timeout('10 seconds'),
        Effect.mapError(
          cause =>
            new ChatAdapterFailed({ message: `the Discord avatar could not be read: ${String(cause)}`, hint: 'The bridge tries again on the next post.' }),
        ),
      )
    },
    channels: rest.channels.pipe(Effect.mapError(failed)),
    ...(hub === undefined ? {} : { hub: hub.serve }),
    // A moved conversation's earlier messages (M60, D147), for the server that took it over.
    earlier: input => rest.earlier({ channelId: input.place, before: input.before, limit: input.limit }).pipe(Effect.mapError(failed)),
    admitGuild: guild => admit(guild).pipe(Effect.andThen(toRelay({ _tag: 'Rewatch' }))),
    mention: user => `<@${user}>`,
    owners,
    relay:
      options.relay === undefined
        ? Effect.succeed(null)
        : RelayClient.status({ url: options.relay.url, token: options.relay.token }).pipe(Effect.provideService(HttpClient.HttpClient, http)),
    takeover: guard.takeover.pipe(
      Effect.tap(() => Queue.offer(wake, undefined)),
      Effect.map(taken => ({ previous: taken.previous })),
      Effect.mapError(failed),
    ),
    connection: SubscriptionRef.get(connection),
    connectionChanges: SubscriptionRef.changes(connection),
  }
})
