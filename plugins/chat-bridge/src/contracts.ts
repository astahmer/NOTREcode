import { ReasoningEffort, reasoningEfforts } from '@notrecode/runtime-contracts/reasoning-effort'
import { defineOperation } from '@notrecode/kernel/operation'
import type { RoutedIdentity } from '@notrecode/chat-relay/relay'
import type { RelayPeer } from '@notrecode/chat-relay/relay-peer'
import type { HubOptions } from '@notrecode/chat-relay/relay-serve'
import type { RoutedHub } from '@notrecode/chat-relay/routed-hub'
import { contributionPoint } from '@notrecode/runtime-contracts/contributions'
import { Effect, type Redacted, Schema, type Scope, Stream } from 'effect'

/** A chat request this installation will not do as asked; `hint` is the one next step, in the person's words. */
export class ChatBridgeRefused extends Schema.TaggedError<ChatBridgeRefused>()('ChatBridgeRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The chat platform failed a call (unreachable, a missing permission, a refused token); `hint` names the repair. */
export class ChatAdapterFailed extends Schema.TaggedError<ChatAdapterFailed>()('ChatAdapterFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The bridge's own tables could not be read or written. */
export class ChatBridgeStorageFailed extends Schema.TaggedError<ChatBridgeStorageFailed>()('ChatBridgeStorageFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A connector's state as `chatBridge.status` reports it: no ids of people, no message text, never a credential. */
export const ChatConnection = Schema.Struct({
  platform: Schema.String,
  /** `standby`: another NOTREcode server holds this bot's single-listener lock, so this one does not listen. */
  state: Schema.Literals(['connecting', 'ready', 'standby', 'refused', 'unconfigured']),
  /** The bot's own name once the platform accepted it. */
  bot: Schema.NullOr(Schema.String),
  /** Where new mirrors open: the server and channel ids the installation configured. */
  guild: Schema.NullOr(Schema.String),
  channel: Schema.NullOr(Schema.String),
  /** What went wrong and the one repair, when the state is not `ready`. */
  problem: Schema.NullOr(Schema.String),
  hint: Schema.NullOr(Schema.String),
})
export type ChatConnection = typeof ChatConnection.Type

/**
 * The Cloudflare relay as its object reports it, when the bridge hears the platform through one: how many notrecode
 * servers hold its socket (the one listening, wherever it runs), the places it reads and the events not acked yet.
 */
const ChatRelayStatus = Schema.Struct({
  url: Schema.String,
  servers: Schema.Int,
  places: Schema.Int,
  pending: Schema.Int,
  /** What went wrong reading it and the one repair; null when it answered. */
  problem: Schema.NullOr(Schema.String),
  hint: Schema.NullOr(Schema.String),
})
type ChatRelayStatus = typeof ChatRelayStatus.Type

/** A channel the bot can view and post in, as the platform names it: what the channel picker offers. */
export const ChatChannelOption = Schema.Struct({
  channel: Schema.String,
  name: Schema.String,
  guild: Schema.String,
  guildName: Schema.String,
})
export type ChatChannelOption = typeof ChatChannelOption.Type

/** One message a person typed in a mirrored chat thread, as the adapter decoded it. */
export interface ChatInbound {
  readonly id: string
  /** The platform's id of where it was posted: a mirrored thread, or a channel for a top-level post. */
  readonly place: string
  /** The server it was posted in. */
  readonly guild: string
  readonly authorId: string
  readonly authorName: string
  readonly text: string
  /**
   * Set when `place` is a chat thread another NOTREcode server held and the relay handed here because that server stayed
   * offline (M50, D127 PROPOSED): no binding here knows it yet, so the bridge adopts it. `url` is the thread's link.
   */
  readonly moved?: { readonly url: string } | undefined
  /**
   * Which picture the author wears on the platform now (M57, D140 PROPOSED): an opaque key that changes when the picture
   * does (Discord's avatar hash, Slack's image address). The bridge hands it back to `ChatAdapter.avatar` for the bytes
   * and stores it once the guest's profile took them, so a picture is fetched once, not per post. Absent when the author
   * has no picture of their own or the platform did not say.
   */
  readonly authorAvatar?: string | undefined
}

/**
 * One HTTP delivery a platform pushed to this server (Slack's Events API, M57; its button presses and slash commands on
 * the same Request URL, M59): the raw body, because its signature covers the exact bytes, and the headers, lower-cased.
 */
export interface ChatDelivery {
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

/** What the server answers a delivery with: a status and a body (a handshake's challenge, or a one-line reason). */
export interface ChatDeliveryAnswer {
  readonly status: number
  readonly body: string
  readonly contentType: 'application/json' | 'text/plain'
}

/**
 * One request another NOTREcode server sent this one's relay route (`/chat-bridge/relay`, M60): this server holds the
 * bot's Gateway for several servers and answers the relay protocol the Cloudflare Worker speaks. `path` is relative to
 * the route (`/relay`, `/relay/events`, `/relay/status`); the bearer token is checked by the adapter.
 */
export interface ChatHubRequest {
  readonly method: string
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  readonly authorization?: string | undefined
  readonly body: string
}

/** One earlier message of a chat thread (M60): who wrote it, what, and whether it was the bot (a mirrored notrecode line). */
interface ChatEarlierMessage {
  readonly id: string
  readonly authorName: string
  readonly text: string
  readonly bot: boolean
}

/** A slash command the platform could carry: each sets one part of the thread's route for the next turns. */
export const chatCommandNames = ['model', 'effort', 'profile'] as const
export type ChatCommandName = (typeof chatCommandNames)[number]

/**
 * A slash command typed in a mirrored chat thread: `run` when it is sent, `suggest` while its value is being typed (the
 * platform shows the choices the bridge answers).
 */
export interface ChatCommand {
  readonly id: string
  readonly kind: 'run' | 'suggest'
  readonly name: ChatCommandName
  readonly value: string
  readonly place: string
  readonly authorId: string
  /** Sent in a conversation failover just handed to this server (M50, D127 PROPOSED), before it adopted it. */
  readonly moved?: boolean
}

/** What the bridge answers a command: a private line to its author, or the choices to offer while typing. */
export type ChatCommandAnswer = { readonly _tag: 'Reply'; readonly text: string } | { readonly _tag: 'Choices'; readonly choices: ReadonlyArray<string> }

/** A button under a bot message: `id` comes back in the press, so it names what the button decides. */
export interface ChatButton {
  readonly id: string
  readonly label: string
  readonly style: 'primary' | 'success' | 'danger'
}

/** A person pressed a button under one of the bot's messages. */
export interface ChatPress {
  readonly id: string
  /** The pressed button's `id`. */
  readonly button: string
  readonly place: string
  readonly authorId: string
  /**
   * How the bridge names whoever pressed when it says who answered (M59): Slack has no silent mention, so its adapter
   * hands the person's display name. Absent, the bridge uses `ChatAdapter.mention`, as Discord does.
   */
  readonly authorName?: string | undefined
  /** Pressed in a conversation failover just handed to this server (M50, D127 PROPOSED), before it adopted it. */
  readonly moved?: boolean
}

/** A channel-level command (M59): Slack's `/notre bridge|status|profile`, typed in a channel, never inside a thread. */
export const chatChannelCommandNames = ['bridge', 'status', 'profile'] as const
export type ChatChannelCommandName = (typeof chatChannelCommandNames)[number]

/**
 * A slash command typed in a channel rather than in a mirrored thread (multiplayer M59, D144 PROPOSED): Slack never says
 * which thread a slash command was typed in, so its commands act on the channel. `value` is the rest of the line.
 */
export interface ChatChannelCommand {
  readonly id: string
  readonly name: ChatChannelCommandName
  readonly value: string
  readonly channel: string
  readonly guild: string
  readonly authorId: string
  readonly authorName: string
}

/**
 * What the bridge answers a press: a private line to whoever pressed (`Reply`, nothing settled), or the message the
 * button sits on rewritten for everyone, its buttons gone (`Update`, the question is settled).
 */
export type ChatPressAnswer = { readonly _tag: 'Reply'; readonly text: string } | { readonly _tag: 'Update'; readonly text: string }

/** The handlers a listener feeds: people's messages, their slash commands and their button presses. */
export interface ChatHandlers {
  /** Every server a mirror lives in when the listener starts; the configured one is added by the adapter. */
  readonly guilds: ReadonlyArray<string>
  /**
   * Where people's messages matter, read again whenever a listener that polls history (the Cloudflare relay) republishes
   * its watch list: each mirror, after its last seen message, and each channel a top-level post opens a mirror in.
   * `kind` says which (M45, D117): a routed relay owns a mirror for the server that holds it, but hands a channel's new
   * posts to whichever server is available.
   */
  readonly places: Effect.Effect<
    ReadonlyArray<{ readonly place: string; readonly guild: string; readonly after?: string | undefined; readonly kind?: 'mirror' | 'channel' }>
  >
  /** Called on every connection before live messages are handed over. */
  readonly ready: () => Effect.Effect<void>
  /**
   * The places a routed relay handed to another server while this one was away (M50, D127 PROPOSED), told on
   * connecting, before `ready`: this server lets them go instead of reading their history and answering beside the new
   * owner. Optional, so a listener that never routes, or a bridge built before it, leaves it out.
   */
  readonly movedAway?: (places: ReadonlyArray<string>) => Effect.Effect<void>
  readonly message: (message: ChatInbound) => Effect.Effect<void>
  readonly command: (command: ChatCommand) => Effect.Effect<ChatCommandAnswer>
  readonly press: (press: ChatPress) => Effect.Effect<ChatPressAnswer>
  /**
   * A channel-level command (M59): the line its author alone reads back. Optional, so a listener whose platform has no
   * such commands (Discord's are per thread) and a bridge built before it leave it out.
   */
  readonly channelCommand?: (command: ChatChannelCommand) => Effect.Effect<string>
}

/**
 * One chat platform, as the bridge sees it: open a thread, post one line into it, listen for people's messages. Each
 * `chat-<platform>` package builds one; the bridge holds no platform types, tokens or sockets.
 */
export interface ChatAdapter {
  readonly platform: string
  /** A new public thread in `channel` of `guild` (the configured ones when omitted); the answer names where it opened. */
  readonly openThread: (input: {
    readonly name: string
    readonly channel?: string | undefined
    readonly guild?: string | undefined
    /** Start the thread from this message (a top-level post), instead of as a bare thread. */
    readonly fromMessage?: string | undefined
  }) => Effect.Effect<{ readonly place: string; readonly url: string; readonly channel: string; readonly guild: string }, ChatAdapterFailed>
  /** Human messages strictly after the cursor, oldest first (including across pages). */
  readonly history: (input: { readonly place: string; readonly guild: string; readonly after: string }) => Stream.Stream<ChatInbound, ChatAdapterFailed>
  readonly post: (input: {
    readonly place: string
    readonly text: string
    readonly buttons?: ReadonlyArray<ChatButton> | undefined
  }) => Effect.Effect<{ readonly id: string }, ChatAdapterFailed>
  /** Runs until the scope closes, handing each person's message and slash command to `handlers`; reconnects on its own. */
  readonly listen: (handlers: ChatHandlers) => Effect.Effect<void, never, Scope.Scope>
  readonly connection: Effect.Effect<ChatConnection>
  /** The relay this adapter hears the platform through, read from the relay each time; null with no relay. */
  readonly relay: Effect.Effect<ChatRelayStatus | null>
  /** Every channel the bot can view and post in, across its servers, read from the platform each time. */
  readonly channels: Effect.Effect<ReadonlyArray<ChatChannelOption>, ChatAdapterFailed>
  /** Listen in one more server from now on (a channel was added there); a polling listener also reads `places` again. */
  readonly admitGuild: (guild: string) => Effect.Effect<void>
  /** How a message names a platform user without notifying them (Discord: `<@id>`, posted with mentions off). */
  readonly mention: (user: string) => string
  /** The platform accounts that own this bot (Discord: the application's owner or team): who `owner` means. */
  readonly owners: Effect.Effect<ReadonlyArray<string>>
  /** Make this server the one that listens, whichever held the bot; `previous` names the server that did. */
  readonly takeover: Effect.Effect<{ readonly previous: string | null }, ChatAdapterFailed>
  /**
   * The bytes of the picture `ChatInbound.authorAvatar` names, read from the platform's own image host (M57): what the
   * bridge stores on a guest's profile, since profiles never hold an address. Undefined when there is none to read.
   * Optional, so an adapter built before it leaves guests with their initials.
   */
  readonly avatar?: (input: { readonly user: string; readonly key: string }) => Effect.Effect<Uint8Array | undefined, ChatAdapterFailed>
  /**
   * A platform that pushes events to this server over HTTP instead of a socket (Slack's Events API, M57): check the
   * delivery's signature, answer the handshake, and hand each person's message to the running listener. Absent for a
   * platform that is read over a socket or a relay.
   */
  readonly receive?: (delivery: ChatDelivery) => Effect.Effect<ChatDeliveryAnswer>
  /**
   * The relay other servers pull from, when this one holds the bot's Gateway for several servers (M60, D146 PROPOSED):
   * the same protocol as the Cloudflare Worker's. Absent for every other adapter, and for this one on the lock path.
   */
  readonly hub?: (request: ChatHubRequest) => Effect.Effect<ChatDeliveryAnswer>
  /**
   * Up to `limit` messages of a chat thread before `before`, oldest first (M60, D147 PROPOSED): what a server that took a
   * conversation over reads once so its agent knows what was said before. Optional: without it a moved conversation
   * starts from the moved message, as before.
   */
  readonly earlier?: (input: {
    readonly place: string
    readonly before: string
    readonly limit: number
  }) => Effect.Effect<ReadonlyArray<ChatEarlierMessage>, ChatAdapterFailed>
}

/** A relay the platform pulls from: the Worker's or a NOTREcode hub's address, its resolved token, and this server's route name. */
interface ChatPlatformRelay {
  readonly url: string
  readonly token: Redacted.Redacted<string>
  /** `chat-bridge.routing: routed` (M45, D117 PROPOSED): this server's name and priority among the others. */
  readonly routed?: RoutedIdentity | undefined
}

/**
 * What the bridge's routing gives either platform (M60, M66, M70): the hub it runs for the other servers, the hub or pull
 * loop it shares with the other platform, and nothing when this server listens alone.
 */
interface ChatPlatformRouting {
  /** This server routes for the others on its own (M60, D146 PROPOSED; M66, D158 for Slack). */
  readonly hub?: HubOptions | undefined
  /** One hub routes both platforms (M70, D166 PROPOSED). */
  readonly routedHub?: RoutedHub | undefined
  /** One pull loop pulls both platforms from that hub (M70). */
  readonly relayPeer?: RelayPeer | undefined
}

/** What the bridge's settings give Discord to connect with: its resolved token, where to mirror, and this server. */
interface DiscordPlatformInput extends ChatPlatformRouting {
  readonly token: Redacted.Redacted<string>
  readonly guildId: string
  readonly channelId: string
  readonly lockChannelId?: string | undefined
  readonly baseUrl?: string | undefined
  /** Where avatars are fetched from (M57); Discord's CDN unless a test stands in for it. */
  readonly cdn?: string | undefined
  /** The Gateway's address: Discord's unless a fake Gateway stands in for it (M60). */
  readonly gatewayUrl?: string | undefined
  /** `chat-bridge.transport: relay`: the Worker's or hub's address and resolved token. */
  readonly relay?: ChatPlatformRelay | undefined
  /** This server, as the platform's single-listener lock names it. */
  readonly instance: { readonly host: string; readonly home: string; readonly id: string }
}

/** What the bridge's settings give Slack to connect with (M57, D140 PROPOSED): both secrets resolved, and its one channel. */
interface SlackPlatformInput extends ChatPlatformRouting {
  readonly token: Redacted.Redacted<string>
  readonly signingSecret: Redacted.Redacted<string>
  readonly channelId: string
  readonly teamId?: string | undefined
  readonly baseUrl?: string | undefined
  /** `transport: relay` with `routing: routed` (M66): the hub's relay route this server pulls Slack's events from. */
  readonly relay?: (ChatPlatformRelay & { readonly routed: RoutedIdentity }) | undefined
}

/**
 * A chat platform a `chat-<platform>` package offers the bridge (its entry's `offers`), so the bridge imports none:
 * Discord (`chat-discord`) or Slack (`chat-slack`), each built from what the bridge's settings resolve for it.
 */
export type ChatPlatform =
  | { readonly platform: 'discord'; readonly make: (input: DiscordPlatformInput) => Effect.Effect<ChatAdapter> }
  | { readonly platform: 'slack'; readonly make: (input: SlackPlatformInput) => Effect.Effect<ChatAdapter> }

export const chatPlatforms = contributionPoint<ChatPlatform>('chat-bridge.platforms')

/** An adapter for an installation that enabled the bridge without configuring a platform: every call says how to. */
export const unconfiguredAdapter = (input: { readonly problem: string; readonly hint: string }): ChatAdapter => {
  const hint = input.hint
  const refused = Effect.fail(new ChatAdapterFailed({ message: input.problem, hint }))
  return {
    platform: 'none',
    openThread: () => refused,
    post: () => refused,
    history: () => Stream.fromEffect(refused),
    listen: () => Effect.void,
    channels: refused,
    admitGuild: () => Effect.void,
    mention: user => user,
    owners: Effect.succeed([]),
    relay: Effect.succeed(null),
    takeover: refused,
    connection: Effect.succeed({ platform: 'none', state: 'unconfigured', bot: null, guild: null, channel: null, problem: input.problem, hint }),
  }
}

/** What the next turns started from chat run on; `null` leaves the thread's own default. */
export const ChatRoute = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(ReasoningEffort),
  /** The agent profile (an `agents.list` id). */
  agent: Schema.NullOr(Schema.String),
})
export type ChatRoute = typeof ChatRoute.Type

/** One notrecode thread mirrored into one chat thread. */
export const ChatBinding = Schema.Struct({
  thread: Schema.String,
  platform: Schema.String,
  /** The platform's id of the mirrored thread. */
  place: Schema.String,
  /** The channel the mirrored thread lives in, and its server. */
  channel: Schema.String,
  guild: Schema.String,
  /** A link that opens the chat thread. */
  url: Schema.String,
  name: Schema.String,
  createdBy: Schema.String,
  createdAt: Schema.Int,
  route: ChatRoute,
  lastSeen: Schema.NullOr(Schema.String),
})
export type ChatBinding = typeof ChatBinding.Type

const errors = Schema.Union([ChatBridgeRefused, ChatAdapterFailed, ChatBridgeStorageFailed])

export const chatBridgeBind = defineOperation({
  id: 'chatBridge.bind',
  kind: 'mutation',
  asksAs: 'mirrors a thread into a chat channel',
  exposure: ['admin'],
  description:
    'Mirror a notrecode thread into a new thread of a chat channel (Discord; the configured channel and server unless `channel`/`guild` name others): its messages are posted there, and what people write there is added to the NOTREcode thread as a message; only the people chat-bridge.prompters allows start a turn from there. Idempotent: a thread already mirrored returns its binding. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.NonEmptyString.annotate({ description: 'The notrecode thread to mirror.' }),
    name: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The chat thread’s name; defaults to the NOTREcode thread’s title.' })),
    channel: Schema.optionalKey(
      Schema.NonEmptyString.annotate({ description: 'The Discord channel id to open it in; defaults to chat-bridge.discordChannel.' }),
    ),
    guild: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'That channel’s Discord server id; defaults to chat-bridge.discordGuild.' })),
    platform: Schema.optionalKey(
      Schema.Literals(['discord', 'slack']).annotate({
        description: 'Which platform to mirror on when chat-bridge.platforms runs both; defaults to the first one listed.',
      }),
    ),
  }),
  output: Schema.Struct({ binding: ChatBinding, created: Schema.Boolean }),
  error: errors,
})

export const chatBridgeBindings = defineOperation({
  id: 'chatBridge.bindings',
  kind: 'query',
  exposure: ['admin'],
  description: 'The notrecode threads mirrored into chat, each with its chat thread link. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ bindings: Schema.Array(ChatBinding) }),
  error: ChatBridgeStorageFailed,
})

export const chatBridgeUnbind = defineOperation({
  id: 'chatBridge.unbind',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Stop mirroring a notrecode thread: nothing more is posted either way, and the chat thread keeps its history. Without `confirm: true` it only previews which binding it would end. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.NonEmptyString.annotate({ description: 'The mirrored notrecode thread.' }),
    confirm: Schema.optionalKey(Schema.Boolean.annotate({ description: 'True ends the mirror; absent or false previews it.' })),
  }),
  output: Schema.Struct({ binding: Schema.NullOr(ChatBinding), removed: Schema.Boolean }),
  error: errors,
})

/**
 * One pause of the bridge's answers: one mirrored thread, every mirror in one channel, or everything. While it holds,
 * people's messages are still added to the NOTREcode thread, but they start no turn and nothing is posted to chat.
 */
export const ChatPause = Schema.Struct({
  scope: Schema.Literals(['thread', 'channel', 'all']),
  /** The notrecode thread or the chat channel id; `null` for everything. */
  target: Schema.NullOr(Schema.String),
  pausedBy: Schema.String,
  pausedAt: Schema.Int,
  /** When it ends on its own (epoch ms); `null` holds it until someone resumes it. */
  until: Schema.NullOr(Schema.Int),
})
export type ChatPause = typeof ChatPause.Type

export const ChatCatchUpOffer = Schema.Struct({ through: Schema.String, count: Schema.Int })
/**
 * What a person who may not prompt gets when they post in a bridged Discord thread (multiplayer M45, D116): `off` (the
 * default) keeps today's plain line from the bridge; `comment` admits them as `bridge:<platform>:<user>` with read and
 * comment on this one thread, their post a comment on the latest message; `queue` admits them with read and queue, their
 * post a message the agent answers in the same Discord thread. Never steer, approve or manage, never another thread.
 */
export const ChatGuestRights = Schema.Literals(['off', 'comment', 'queue'])
export type ChatGuestRights = typeof ChatGuestRights.Type

export const ChatThreadState = Schema.Struct({
  pause: Schema.NullOr(ChatPause),
  offer: Schema.NullOr(ChatCatchUpOffer),
  /** What a Discord guest may do on this mirrored thread; absent when the thread is not mirrored. */
  guests: Schema.optionalKey(ChatGuestRights),
  /**
   * Whether the caller may change `guests` here (M50): sharing is on and the members plugin gives them `manage` on the
   * thread. A card offers the switch only then, and shows the setting as plain text otherwise.
   */
  guestsSwitch: Schema.optionalKey(Schema.Boolean),
  /** The platform the thread is mirrored on (`discord`, `slack`; M57), so a card names its guests by it. */
  platform: Schema.optionalKey(Schema.String),
})

export const chatBridgeThread = defineOperation({
  id: 'chatBridge.thread',
  kind: 'query',
  exposure: ['admin'],
  description: 'Read the pause and pending Discord catch-up offer for one mirrored notrecode thread.',
  input: Schema.Struct({ thread: Schema.NonEmptyString.annotate({ description: 'The mirrored notrecode thread.' }) }),
  output: ChatThreadState,
  error: ChatBridgeStorageFailed,
})

export const ChatCatchUpInput = Schema.Struct({
  thread: Schema.NonEmptyString.annotate({ description: 'The mirrored notrecode thread.' }),
  through: Schema.NonEmptyString.annotate({ description: 'The offer token from chatBridge.thread.' }),
  action: Schema.Literals(['run', 'dismiss']).annotate({ description: 'Run one turn or dismiss the offer.' }),
})

export const chatBridgeCatchUp = defineOperation({
  id: 'chatBridge.catchUp',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Run one turn for the pending Discord catch-up offer, or dismiss it without running. A stale offer changes nothing. Runs only when the person asked.',
  input: ChatCatchUpInput,
  output: Schema.Struct({ decided: Schema.Boolean }),
  error: errors,
})

export const chatBridgeStatus = defineOperation({
  id: 'chatBridge.status',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Whether the chat bridge is connected (bot name, configured server and channel), how many threads it mirrors, what is paused and until when, whose messages start a turn, the Cloudflare relay (how many servers hold it, the places it reads, the events waiting) when it listens through one, and the repair when it is not connected or nobody can start one. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    connection: ChatConnection,
    /** Every platform's connection, the first one first, when chat-bridge.platforms runs more than one (M59). */
    connections: Schema.optionalKey(Schema.Array(ChatConnection)),
    bindings: Schema.Int,
    pauses: Schema.Array(ChatPause),
    relay: Schema.NullOr(ChatRelayStatus),
    prompting: Schema.Struct({
      who: Schema.String.annotate({ description: 'Whose chat messages start a turn (chat-bridge.prompters), in words.' }),
      hint: Schema.NullOr(Schema.String).annotate({ description: 'The repair when nobody’s message can start a turn; null otherwise.' }),
    }),
  }),
  error: ChatBridgeStorageFailed,
})

export const chatBridgeMove = defineOperation({
  id: 'chatBridge.move',
  kind: 'mutation',
  asksAs: { does: 'moves a thread to another chat channel', onlyWith: ['confirm'] },
  exposure: ['admin'],
  description:
    'Move a mirror to another chat channel (or server): open a new thread there, leave a line in the old one pointing to it, and listen in the new one only; the old thread keeps its history. Without `confirm: true` it only previews. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.NonEmptyString.annotate({ description: 'The mirrored notrecode thread.' }),
    channel: Schema.NonEmptyString.annotate({ description: 'The Discord channel id to move it to.' }),
    guild: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'That channel’s server id; defaults to the mirror’s current server.' })),
    confirm: Schema.optionalKey(Schema.Boolean.annotate({ description: 'True moves it; absent or false previews.' })),
  }),
  output: Schema.Struct({ binding: ChatBinding, moved: Schema.Boolean }),
  error: errors,
})

export const chatBridgeRoute = defineOperation({
  id: 'chatBridge.route',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Set what the turns the owner starts from a mirrored chat thread run on: \`model\` (a \`models.list\` id), \`effort\` (${reasoningEfforts.join(', ')}; a model that takes fewer runs at its nearest level) and \`agent\` (an \`agents.list\` profile). An omitted field keeps its value; an empty string clears it back to the thread default. The Discord slash commands /model, /effort and /profile call the same thing. Runs only when the person asked.`,
  input: Schema.Struct({
    thread: Schema.NonEmptyString.annotate({ description: 'The mirrored notrecode thread.' }),
    model: Schema.optionalKey(Schema.String.annotate({ description: 'A model id from `notre models list`; empty clears it.' })),
    effort: Schema.optionalKey(Schema.Literals([...reasoningEfforts, '']).annotate({ description: 'Reasoning effort; empty clears it.' })),
    agent: Schema.optionalKey(Schema.String.annotate({ description: 'An agent profile id from `notre agents list`; empty clears it.' })),
  }),
  output: Schema.Struct({ binding: ChatBinding }),
  error: errors,
})

/** What a top-level post in a channel does: open a mirrored thread and a turn, or track the links it carries. */
export const ChatChannelMode = Schema.Literals(['threads', 'links'])
export type ChatChannelMode = typeof ChatChannelMode.Type

/** A channel the bridge listens in for top-level posts: the configured one, or one a person added. */
export const ChatChannel = Schema.Struct({
  channel: Schema.String,
  guild: Schema.String,
  /** The channel's and its server's names when it was added; the ids for the configured channel nobody set up here. */
  name: Schema.String,
  guildName: Schema.String,
  /** The agent profile its new threads' turns run as; `null` is `chat-bridge.profile`. A binding's `/profile` wins. */
  profile: Schema.NullOr(Schema.String),
  mode: ChatChannelMode,
  /** The repository its threads work in (and links mode records into); `null` is the server's own project. */
  project: Schema.NullOr(Schema.String),
  /** True for `chat-bridge.discordChannel`: it is removed in the configuration, not here. */
  configured: Schema.Boolean,
  /**
   * The platform the channel is on (M59), recorded when it was added; absent for a channel added before both platforms
   * could run together, whose id then says which (numeric is Discord's, `C…` Slack's).
   */
  platform: Schema.optionalKey(Schema.String),
  addedBy: Schema.NullOr(Schema.String),
  addedAt: Schema.NullOr(Schema.Int),
})
export type ChatChannel = typeof ChatChannel.Type

export const chatBridgeChannelsList = defineOperation({
  id: 'chatBridge.channels.list',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The chat channels the bridge listens in for new posts (the configured one and every added one), each with its agent profile, mode and project. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ channels: Schema.Array(ChatChannel) }),
  error: ChatBridgeStorageFailed,
})

export const chatBridgeChannelsAvailable = defineOperation({
  id: 'chatBridge.channels.available',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Every chat channel the bot can view and post in, across its servers, read from the platform now, each saying whether the bridge already listens there: what `chatBridge.channels.add` accepts. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ channels: Schema.Array(Schema.Struct({ ...ChatChannelOption.fields, added: Schema.Boolean })) }),
  error: errors,
})

const channelSettings = {
  profile: Schema.optionalKey(
    Schema.String.annotate({ description: 'An agent profile id from `notre agents list`; empty clears it back to chat-bridge.profile.' }),
  ),
  mode: Schema.optionalKey(
    ChatChannelMode.annotate({ description: '`threads`: a post opens a mirrored thread and a turn; `links`: each link in a post is researched and tracked.' }),
  ),
}

export const chatBridgeChannelsAdd = defineOperation({
  id: 'chatBridge.channels.add',
  kind: 'mutation',
  asksAs: 'listens to a chat channel',
  exposure: ['admin'],
  description:
    'Let the bot listen in more chat channels: a post there by someone chat-bridge.prompters allows opens a mirrored thread (or, in links mode, tracks its links). Only channels `chatBridge.channels.available` lists are accepted, all or none; one already added is left as it is. Runs only when the person asked.',
  input: Schema.Struct({
    channels: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)).annotate({ description: 'The Discord channel ids to add.' }),
    ...channelSettings,
  }),
  output: Schema.Struct({ channels: Schema.Array(ChatChannel), added: Schema.Int.annotate({ description: 'How many were new.' }) }),
  error: errors,
})

export const chatBridgeChannelsRemove = defineOperation({
  id: 'chatBridge.channels.remove',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Stop listening for new posts in chat channels a person added; mirrors already open there keep running. Without `confirm: true` it only previews which channels it would remove. Runs only when the person asked.',
  input: Schema.Struct({
    channels: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)).annotate({ description: 'The Discord channel ids to remove.' }),
    confirm: Schema.optionalKey(Schema.Boolean.annotate({ description: 'True removes them; absent or false previews.' })),
  }),
  output: Schema.Struct({ channels: Schema.Array(ChatChannel), removed: Schema.Boolean }),
  error: errors,
})

export const chatBridgeChannelsSet = defineOperation({
  id: 'chatBridge.channels.set',
  kind: 'mutation',
  asksAs: 'changes a chat channel',
  exposure: ['admin'],
  description:
    'Change one listened chat channel: the agent profile its new threads run as, its mode (`threads` or `links`) and the project its threads work in. An omitted field keeps its value; an empty string clears it. Runs only when the person asked.',
  input: Schema.Struct({
    channel: Schema.NonEmptyString.annotate({ description: 'A channel id from `notre chat-bridge channels list`.' }),
    ...channelSettings,
    project: Schema.optionalKey(
      Schema.String.annotate({ description: 'An absolute path to the project folder its threads work in and links are recorded in; empty clears it.' }),
    ),
  }),
  output: Schema.Struct({ channel: ChatChannel }),
  error: errors,
})

/** Where a tracked link stands: ○ idea, ◐ planned, ✓ adopted, ✗ rejected. */
export const ChatLinkStatus = Schema.Literals(['idea', 'planned', 'adopted', 'rejected'])
export type ChatLinkStatus = typeof ChatLinkStatus.Type

/** One link a links channel tracked: an entry file in its project, kept even when the verdict is no. */
export const ChatLink = Schema.Struct({
  /** The entry's file name without `.md`, under `docs/inbox/links/` in `project`: `<date>-<slug>`. */
  entry: Schema.String,
  project: Schema.String,
  url: Schema.String,
  thread: Schema.String,
  platform: Schema.String,
  postedBy: Schema.String,
  postedAt: Schema.Int,
  status: ChatLinkStatus,
  /** `null` until an agent recorded a verdict. */
  reason: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  /** The draft plan written from its verdict, relative to `project` (`plans/inbox/<entry>.md`); absent until one was drafted. */
  plan: Schema.optionalKey(Schema.String),
})
export type ChatLink = typeof ChatLink.Type

export const chatBridgeLinksList = defineOperation({
  id: 'chatBridge.links.list',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The links posted in links-mode chat channels, newest first, each with its entry file, status (idea, planned, adopted, rejected) and reason. Read-only.',
  input: Schema.Struct({
    status: Schema.optionalKey(ChatLinkStatus.annotate({ description: 'Only links with this status.' })),
  }),
  output: Schema.Struct({ links: Schema.Array(ChatLink) }),
  error: ChatBridgeStorageFailed,
})

export const chatBridgeLinksVerdict = defineOperation({
  id: 'chatBridge.links.verdict',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Record the outcome of researching one tracked link: its status (idea, planned, adopted, rejected), a one-line reason and a short summary; rewrites its entry file in the project, nothing is committed. Only an entry tracked for that thread. Called by the agent a links-mode chat post started, or when the person asked. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.NonEmptyString.annotate({ description: 'The notrecode thread the link was posted in.' }),
    entry: Schema.NonEmptyString.annotate({ description: 'The entry name the bridge listed, such as `2026-12-05-github-com-owner-repo`.' }),
    status: ChatLinkStatus.annotate({ description: 'idea, planned, adopted or rejected.' }),
    reason: Schema.NonEmptyString.annotate({ description: 'One line: why this status, also when it is not for us.' }),
    summary: Schema.NonEmptyString.annotate({ description: 'What it is, what notrecode could take from it, and where.' }),
  }),
  output: Schema.Struct({ link: ChatLink }),
  error: errors,
})

export const chatBridgeGuests = defineOperation({
  id: 'chatBridge.guests',
  kind: 'mutation',
  asksAs: 'lets people in a chat channel talk to a thread',
  exposure: ['admin'],
  description:
    'Let people who post in a mirrored Discord thread talk to its notrecode thread without an account (off by default): `comment` adds their posts as comments, `queue` as messages the agent answers in the same Discord thread. Each one becomes the guest `bridge:discord:<user>`, shared this thread only with read and that right, on behalf of the person who turned it on; never steer, approve or manage. Each new person first waits for that person to approve a request in their inbox, in every approval mode. `off` stops admitting new people (revoke one with `notre threads unshare`). Needs sharing on. Only a person runs it. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.NonEmptyString.annotate({ description: 'The mirrored notrecode thread.' }),
    rights: ChatGuestRights.annotate({ description: 'off, comment or queue.' }),
  }),
  output: Schema.Struct({
    thread: Schema.String,
    rights: ChatGuestRights,
    /** The person guests act on behalf of; null once off. */
    setBy: Schema.NullOr(Schema.String),
  }),
  error: errors,
})

/** Which waiting guest an answer is about. */
const WaitingGuest = Schema.Struct({
  thread: Schema.NonEmptyString.annotate({ description: 'The mirrored notrecode thread they wait to talk to.' }),
  guest: Schema.NonEmptyString.annotate({ description: 'The guest, as `bridge:<platform>:<user>`.' }),
})

const GuestAnswer = Schema.Struct({
  thread: Schema.String,
  /** The guest's name in chat. */
  name: Schema.String,
})

/**
 * Each new chat guest waits for a person (owner, 2026-12-31: "Ask me for each new guest"): their first post raises one
 * request in the inbox of whoever turned guests on, and these two answer it.
 */
export const chatBridgeApproveGuest = defineOperation({
  id: 'chatBridge.approveGuest',
  kind: 'mutation',
  asksAs: 'lets a chat guest in',
  exposure: ['ui'],
  personOnly: {
    step: 'press Approve on the guest’s request in their inbox',
    undo: 'turn chat guests off for that thread',
    stays: 'another-person',
  },
  description:
    'Let in one chat guest who waits to talk to a mirrored thread, with the right its guests setting gives now; what they posted while waiting is delivered. Also lets in someone denied before. Runs only when the person asked.',
  input: WaitingGuest,
  output: GuestAnswer,
  error: errors,
})

export const chatBridgeDenyGuest = defineOperation({
  id: 'chatBridge.denyGuest',
  kind: 'mutation',
  exposure: ['ui'],
  personOnly: {
    step: 'press Deny on the guest’s request in their inbox',
    undo: 'approve the guest: Approve also lets in someone denied before',
    stays: 'another-person',
  },
  description:
    'Turn away one chat guest who waits to talk to a mirrored thread: a short line in the channel says so, what they posted stays out of the thread, and they are not asked about again until guests are turned off and on. Runs only when the person asked.',
  input: WaitingGuest,
  output: GuestAnswer,
  error: errors,
})

/**
 * Multiplayer M45 (VISION §6 item 28): a verdict that says yes becomes a draft a person can land. The plan file is written
 * into the working tree of the link's project and nothing else happens: no branch, no commit, no push.
 */
export const chatBridgeLinksPlan = defineOperation({
  id: 'chatBridge.links.plan',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Draft a plan from one tracked link whose verdict is planned or adopted: writes `plans/inbox/<entry>.md` in its project (the goal, the steps, the link and the verdict) and names it in the link entry, for a person to review and land. Nothing is committed, branched or pushed; the answer names the commands a person runs to land it. Called by the agent a links-mode chat post started, or when the person asked. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.NonEmptyString.annotate({ description: 'The notrecode thread the link was posted in.' }),
    entry: Schema.NonEmptyString.annotate({ description: 'The entry name the bridge listed.' }),
    goal: Schema.NonEmptyString.annotate({ description: 'One or two sentences: what notrecode gains and where.' }),
    steps: Schema.NonEmptyArray(Schema.NonEmptyString).annotate({ description: 'The steps a person or an agent takes, in order, each one line.' }),
  }),
  output: Schema.Struct({
    link: ChatLink,
    /** The plan file, absolute. */
    file: Schema.String,
    /** What a person runs to land it, in order; the bridge runs none of them. */
    land: Schema.Array(Schema.String),
  }),
  error: errors,
})

const pauseTarget = {
  thread: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'One mirrored notrecode thread.' })),
  channel: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Every mirror in this chat channel id.' })),
}

export const chatBridgePause = defineOperation({
  id: 'chatBridge.pause',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Pause the chat bridge’s answers for one mirrored thread (`thread`), every mirror in a channel (`channel`), or everything (neither), until resumed or for a while (`for`, such as `1 hour`). While paused, people’s chat messages are still added to the NOTREcode thread but start no turn, and nothing is posted to chat; each paused mirror gets one line saying who paused it. Pausing again replaces the end time. Runs only when the person asked.',
  input: Schema.Struct({
    ...pauseTarget,
    for: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'How long, such as `30 minutes`, `1 hour` or `2d`; omitted pauses until resumed.' })),
  }),
  output: Schema.Struct({ pause: ChatPause, mirrors: Schema.Int.annotate({ description: 'How many mirrors were told.' }) }),
  error: errors,
})

export const chatBridgeResume = defineOperation({
  id: 'chatBridge.resume',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'End a pause of the chat bridge’s answers: the one on `thread`, on `channel`, or the one on everything (neither). Each mirror it covered gets one line saying who resumed it. A pause on a wider scope still holds. Runs only when the person asked.',
  input: Schema.Struct(pauseTarget),
  output: Schema.Struct({ resumed: Schema.NullOr(ChatPause), mirrors: Schema.Int }),
  error: errors,
})

export const chatBridgeTakeover = defineOperation({
  id: 'chatBridge.takeover',
  kind: 'mutation',
  asksAs: { does: 'takes over a chat bot', onlyWith: ['confirm'] },
  exposure: ['admin'],
  description:
    'Make this NOTREcode server the one that listens to the chat bot. Only one server per bot listens: the others wait in standby (`chatBridge.status` names the holder). This rewrites the bot’s lock so the holder stops listening at its next renewal and this one starts. Without `confirm: true` it only previews. Only a person runs it. Runs only when the person asked.',
  input: Schema.Struct({
    confirm: Schema.optionalKey(Schema.Boolean.annotate({ description: 'True takes the bot over; absent or false previews who holds it.' })),
  }),
  output: Schema.Struct({ connection: ChatConnection, taken: Schema.Boolean, previous: Schema.NullOr(Schema.String) }),
  error: errors,
})

/**
 * One HTTP delivery a chat platform pushed (Slack's Events API, M57): `POST /chat-bridge/events/<platform>` hands its raw
 * body and headers here, and the adapter checks the platform's signature before anything else reads it. Internal: only
 * the server's route calls it.
 */
export const chatBridgeEvents = defineOperation({
  id: 'chatBridge.events',
  kind: 'mutation',
  description:
    'Internal: one HTTP delivery a chat platform pushed to `POST /chat-bridge/events/<platform>` (Slack’s Events API, and its button presses and slash commands). Its signature is checked with the platform’s signing secret before anything is read; a message in a mirrored thread is then handled like one read from Discord, a press like a Discord button and a command answered privately. Runs only when the platform delivered.',
  input: Schema.Struct({
    platform: Schema.NonEmptyString,
    headers: Schema.Record(Schema.String, Schema.String),
    body: Schema.String,
  }),
  output: Schema.Struct({ status: Schema.Int, body: Schema.String, contentType: Schema.Literals(['application/json', 'text/plain']) }),
})

/**
 * One relay request another NOTREcode server sent (M60, D146 PROPOSED): `/chat-bridge/relay/...` hands it here and the
 * adapter holding the bot's Gateway checks the relay token before anything else. Internal: only the server's route calls it.
 */
export const chatBridgeRelay = defineOperation({
  id: 'chatBridge.relay',
  kind: 'mutation',
  description:
    'Internal: one relay request another NOTREcode server sent to `/chat-bridge/relay` while this one holds the bot’s Discord Gateway for several servers (chat-bridge.routing routed). The relay token is checked first. Runs only when a server called.',
  input: Schema.Struct({
    method: Schema.NonEmptyString,
    path: Schema.String,
    query: Schema.Record(Schema.String, Schema.String),
    authorization: Schema.optionalKey(Schema.String),
    body: Schema.String,
  }),
  output: Schema.Struct({ status: Schema.Int, body: Schema.String, contentType: Schema.Literals(['application/json', 'text/plain']) }),
})

/**
 * The listener: hold the chat platform connection and add people's replies to their mirrored threads until interrupted.
 * Internal: `notre serve` runs it, so a one-shot CLI call never opens a second connection.
 */
export const chatBridgeServe = defineOperation({
  id: 'chatBridge.serve',
  kind: 'stream',
  description:
    'Hold the chat platform connection and add replies from mirrored chat threads to their notrecode threads until stopped. Internal: the server profile runs it.',
  input: Schema.Struct({}),
  output: ChatConnection,
})

export const operations = [
  chatBridgeBind,
  chatBridgeBindings,
  chatBridgeUnbind,
  chatBridgeStatus,
  chatBridgeRoute,
  chatBridgeMove,
  chatBridgePause,
  chatBridgeResume,
  chatBridgeThread,
  chatBridgeCatchUp,
  chatBridgeTakeover,
  chatBridgeChannelsList,
  chatBridgeChannelsAvailable,
  chatBridgeChannelsAdd,
  chatBridgeChannelsRemove,
  chatBridgeChannelsSet,
  chatBridgeLinksList,
  chatBridgeLinksVerdict,
  chatBridgeLinksPlan,
  chatBridgeGuests,
  chatBridgeApproveGuest,
  chatBridgeDenyGuest,
  chatBridgeEvents,
  chatBridgeRelay,
  chatBridgeServe,
] as const

/** The typed part an inbound chat message carries next to its text: who wrote it, where, under which platform id. */
export const chatInboundExtension = 'chat-bridge.inbound'
