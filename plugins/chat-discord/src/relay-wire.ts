import { Match, Schema } from 'effect'

/**
 * The relay between the Cloudflare Durable Object and the owner's NOTREcode server. The server dials out (a hibernatable
 * WebSocket, or HTTP pulls when sockets are unavailable), so a home server behind a tailnet needs no public address.
 * Events carry the chat-bridge contracts' own shapes (`ChatInbound`, `ChatCommand`), so the server feeds them to the
 * same handlers the Gateway listener feeds.
 */

/** A person's message in a watched place: `ChatInbound` of `@notrecode/chat-bridge/contracts`. */
const RelayInbound = Schema.Struct({
  id: Schema.String,
  place: Schema.String,
  guild: Schema.String,
  authorId: Schema.String,
  authorName: Schema.String,
  /** The author's avatar hash (M57). Optional and extra, so either side built before it decodes the message as before. */
  authorAvatar: Schema.optionalKey(Schema.String),
  text: Schema.String,
  /**
   * Set while the place is a conversation failover handed to this server (M50, D127 PROPOSED): the server that held it
   * stayed offline. Optional and extra, so a server built before it decodes the message as before.
   */
  moved: Schema.optionalKey(Schema.Struct({ url: Schema.String })),
})

/** A slash command sent in a watched place: `ChatCommand` with `kind: 'run'` (autocomplete is answered in the object). */
export const RelayCommand = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal('run'),
  name: Schema.Literals(['model', 'effort', 'profile']),
  value: Schema.String,
  place: Schema.String,
  authorId: Schema.String,
  /** Sent in a conversation failover handed to this server (M50): optional and extra, as on a message. */
  moved: Schema.optionalKey(Schema.Boolean),
})

/** A button press on a bot message: its `custom_id`, who pressed it and where. */
export const RelayComponent = Schema.Struct({
  id: Schema.String,
  customId: Schema.String,
  place: Schema.String,
  authorId: Schema.String,
  /** Pressed in a conversation failover handed to this server (M50): optional and extra, as on a message. */
  moved: Schema.optionalKey(Schema.Boolean),
})

/**
 * A channel-level slash command (M66): Slack's `/notre bridge|status|profile`, typed in a channel and routed like a new
 * post there. Only a routed Slack server receives it, so a Discord server built before it never reads one.
 */
export const RelayChannelCommand = Schema.Struct({
  id: Schema.String,
  name: Schema.Literals(['bridge', 'status', 'profile']),
  value: Schema.String,
  channel: Schema.String,
  guild: Schema.String,
  authorId: Schema.String,
  authorName: Schema.String,
})

/** The chat platforms a relay carries. */
export const RelayPlatform = Schema.Literals(['discord', 'slack'])
export type RelayPlatform = typeof RelayPlatform.Type

/**
 * Which platform an event or a watched place is on (M70, D166 PROPOSED), for a hub routing Discord and Slack at once
 * and a peer pulling both in one loop. Optional and extra: the Worker and a Discord-only hub never send it, so an event
 * without it is Discord's, and either side built before it decodes the frame as before.
 */
const OnPlatform = { platform: Schema.optionalKey(RelayPlatform) }

/** Object → server: one outbox entry. `seq` orders them; the server acks a `seq` once it handled everything up to it. */
export const RelayEvent = Schema.Union([
  Schema.TaggedStruct('Message', { seq: Schema.Int, message: RelayInbound, ...OnPlatform }),
  Schema.TaggedStruct('Command', { seq: Schema.Int, command: RelayCommand, ...OnPlatform }),
  Schema.TaggedStruct('Component', { seq: Schema.Int, component: RelayComponent, ...OnPlatform }),
  Schema.TaggedStruct('Channel', { seq: Schema.Int, channel: RelayChannelCommand, ...OnPlatform }),
])
export type RelayEvent = typeof RelayEvent.Type

/**
 * The conversations failover took from a routed server while it was away (M50, D127 PROPOSED): it lets them go before it
 * reads any history. Optional and extra, so either side built before it reads the frame as before.
 */
const MovedAway = Schema.optionalKey(Schema.Array(Schema.String))

/** Object → server, the first frame after an accepted `Hello` (never queued): the server is connected from here on. */
const RelayWelcome = Schema.TaggedStruct('Welcome', { pending: Schema.Int, moved: MovedAway })

/** What a relay socket carries from the object: the welcome, then outbox events. */
const RelayFrame = Schema.Union([RelayWelcome, RelayEvent])

/** One place the object reads: a mirrored thread or a channel top-level posts open mirrors in. */
const WatchedPlace = Schema.Struct({
  place: Schema.String,
  guild: Schema.String,
  /** Resume after this message id instead of the place's latest one (the server's own cursor). */
  after: Schema.optionalKey(Schema.String),
  /**
   * For a routed server (M45, D117): a `mirror` is its own conversation, which it owns; a `channel` takes new posts for
   * whichever server is available. A lock-path server leaves it out.
   */
  kind: Schema.optionalKey(Schema.Literals(['mirror', 'channel'])),
  ...OnPlatform,
})

/**
 * Who a routed server is (M45, D117 PROPOSED): a stable id (its host and home) and a priority for new posts, higher
 * first. A server that sends neither keeps the single-listener path, so an older server needs no change.
 */
const RoutedServer = {
  server: Schema.optionalKey(Schema.NonEmptyString),
  priority: Schema.optionalKey(Schema.Int),
}

/** Server → object. */
export const RelayRequest = Schema.Union([
  /** First socket frame: the relay token. Nothing is sent on a socket before it. */
  Schema.TaggedStruct('Hello', { token: Schema.String, ...RoutedServer }),
  /** Everything up to `seq` was handled: the object forgets it. A routed server pulling over HTTP names itself. */
  Schema.TaggedStruct('Ack', { seq: Schema.Int, server: RoutedServer.server }),
  /** The answer to a `Command` or `Component`, shown privately to the person who sent it. */
  Schema.TaggedStruct('Answer', { id: Schema.String, text: Schema.String }),
  /** The answer to a `Component` that settled what the button asked: its message now reads `text`, with no buttons left. */
  Schema.TaggedStruct('Update', { id: Schema.String, text: Schema.String }),
  /** The whole watch list (it replaces the previous one) and the bot's user id, whose own messages are skipped. */
  Schema.TaggedStruct('Watch', { bot: Schema.String, places: Schema.Array(WatchedPlace), ...RoutedServer }),
  /** What a command's autocomplete offers, answered by the object inside Discord's three seconds. */
  Schema.TaggedStruct('Choices', { name: Schema.String, choices: Schema.Array(Schema.String) }),
  /** The bot just posted in `place` (an agent answered): replies usually follow, so read it at the active rate. */
  Schema.TaggedStruct('Touch', { place: Schema.String }),
])
export type RelayRequest = typeof RelayRequest.Type

export const decodeRelayRequest = Schema.decodeUnknownOption(Schema.fromJsonString(RelayRequest))
export const decodeRelayEvent = Schema.decodeUnknownOption(Schema.fromJsonString(RelayEvent))
export const decodeRelayFrame = Schema.decodeUnknownOption(Schema.fromJsonString(RelayFrame))
export const encodeRelayEvent = Schema.encodeSync(Schema.fromJsonString(RelayEvent))
export const encodeRelayWelcome = Schema.encodeSync(Schema.fromJsonString(RelayWelcome))
export const encodeRelayRequest = Schema.encodeSync(Schema.fromJsonString(RelayRequest))

/** `GET /relay/events?after=<seq>`: the HTTP pull, for servers that cannot hold a socket. */
export const RelayEvents = Schema.Struct({ events: Schema.Array(RelayEvent), moved: MovedAway })
export const decodeRelayEvents = Schema.decodeUnknownEffect(RelayEvents)

/** One place the server wants read, as `Watch` lists it. */
export type WatchedPlace = typeof WatchedPlace.Type

/** Where an event happened: its place is what decides which server gets it. */
export const placeOfEvent = (event: RelayEvent) =>
  Match.valueTags(event, {
    Message: each => each.message.place,
    Command: each => each.command.place,
    Component: each => each.component.place,
    Channel: each => each.channel.channel,
  })

/**
 * The platform of a place nothing names one for: an event or a watch list from a server built before M70. A Slack
 * channel id is a capital `C`, `G` or `D` then capitals and digits (a thread adds `/<ts>`); a Discord id is digits.
 */
export const guessPlatform = (place: string): RelayPlatform => (/^[CGD][A-Z0-9]+(?:\/\d+\.\d+)?$/u.test(place) ? 'slack' : 'discord')

/**
 * An event in a moved conversation says so (M50, D127): a person's message with the thread's link, so the new server
 * adopts the thread; a slash command or a button press with a flag, so the new server answers why it cannot act yet.
 * Shared by the Worker's object and a server holding the Gateway for several servers (M60, D146); a Slack hub (M66)
 * hands its own link to the thread.
 */
export const handedOver = (
  event: RelayEvent,
  urlOf: (message: { readonly guild: string; readonly place: string }) => string = message => `https://discord.com/channels/${message.guild}/${message.place}`,
): RelayEvent =>
  Match.valueTags(event, {
    Message: each => ({ ...each, message: { ...each.message, moved: { url: urlOf(each.message) } } }),
    Command: each => ({ ...each, command: { ...each.command, moved: true } }),
    Component: each => ({ ...each, component: { ...each.component, moved: true } }),
    // A channel is never owned, so failover never moves one: the command goes as it came.
    Channel: each => each,
  })
