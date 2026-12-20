import { discordReplyProfile } from '@notrecode/agent-loop/settings'
import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

const SecretRef = Schema.String.check(
  Schema.isPattern(/^secret:[\w.-]+$/u, { message: 'a token is a secret reference such as secret:DISCORD_BOT_TOKEN, never the token itself' }),
).annotate({ format: secretReferenceFormat, [settingKindKey]: 'secret' })
const DiscordId = Schema.String.check(Schema.isPattern(/^\d{5,25}$/u, { message: 'a Discord id is its digits, copied with Developer Mode on' }))

export const ChatBridgeConfig = Schema.Struct({
  discordToken: Schema.optionalKey(
    SecretRef.annotate({
      description: 'The Discord bot token, as a secret reference: store it with `notre secrets set DISCORD_BOT_TOKEN`.',
      default: 'secret:DISCORD_BOT_TOKEN',
    }),
  ),
  discordApi: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/u, { message: 'a Discord REST root is an http(s) address' })).annotate({
      description: 'The Discord REST root, for a REST proxy such as nirn-proxy or a local fixture; defaults to https://discord.com/api/v10.',
    }),
  ),
  discordGuild: Schema.optionalKey(DiscordId.annotate({ description: 'The Discord server (guild) id mirrors live in.' })),
  discordChannel: Schema.optionalKey(DiscordId.annotate({ description: 'The Discord text channel id each mirror opens its thread in.' })),
  transport: Schema.optionalKey(
    Schema.Literals(['gateway', 'relay']).annotate({
      description:
        'How this server hears Discord: `gateway` holds Discord’s Gateway connection itself; `relay` dials out to the Cloudflare chat-bridge Worker (chat-bridge.relayUrl), which reads Discord and receives slash commands, so the server needs no public address. Posting goes to Discord’s REST API either way.',
      default: 'gateway',
    }),
  ),
  relayUrl: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/u, { message: 'a relay address is the Worker’s http(s) address' })).annotate({
      description: 'The Cloudflare chat-bridge Worker the relay transport dials, e.g. https://notrecode-chat-bridge.<account>.workers.dev.',
    }),
  ),
  relayToken: Schema.optionalKey(
    SecretRef.annotate({
      description: 'The Worker’s RELAY_TOKEN, as a secret reference: store the same value with `notre secrets set CHAT_BRIDGE_RELAY_TOKEN`.',
      default: 'secret:CHAT_BRIDGE_RELAY_TOKEN',
    }),
  ),
  routing: Schema.optionalKey(
    Schema.Literals(['lock', 'routed']).annotate({
      description:
        'How several NOTREcode servers share one bot over the relay: `lock` lets one listen at a time (the single-listener lock); `routed` sends each Discord thread to the server that holds its conversation and each new channel post to one available server, with messages for an offline server kept until it is back. Needs chat-bridge.transport relay; proposed (D117), so `lock` stays the default.',
      default: 'lock',
    }),
  ),
  routingPriority: Schema.optionalKey(
    Schema.Int.annotate({
      description: 'With chat-bridge.routing routed: this server’s turn for new channel posts, higher first; ties go by server name.',
      default: 0,
    }),
  ),
  lockChannel: Schema.optionalKey(
    DiscordId.annotate({
      description:
        'A quiet Discord channel id for the single-listener lock (one message naming which NOTREcode server listens to the bot); defaults to chat-bridge.discordChannel, where busy traffic can push it out of the recent messages a new server reads.',
    }),
  ),
  prompters: Schema.optionalKey(
    Schema.Union([Schema.Literals(['owner', 'all']), Schema.Array(DiscordId)]).annotate({
      description:
        'Who may start a turn from a mirrored Discord thread and set its model, effort and profile with /model, /effort and /profile: `owner` (the Discord account that owns the bot), `all`, or a list of Discord user ids. Everyone else’s messages stay plain messages.',
      default: 'owner',
    }),
  ),
  profile: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'The agent profile for Discord turns when a mirror does not select one with /profile.',
      default: discordReplyProfile.id,
    }),
  ),
  catchUp: Schema.optionalKey(
    Schema.Literals(['offer', 'off']).annotate({
      description: 'Offer one catch-up turn for allowed messages after a pause or outage. Off still records messages but does not offer a turn.',
      default: 'offer',
    }),
  ),
  promptChannels: Schema.optionalKey(
    Schema.Union([Schema.Literal('all'), Schema.Array(DiscordId)]).annotate({
      description: 'Which channels’ mirrors may start turns: `all` bound ones, or a list of Discord channel ids.',
      default: 'all',
    }),
  ),
})
export type ChatBridgeConfig = typeof ChatBridgeConfig.Type

/** What `chatBridge.status` and `chatBridge.bind` say until both ids are set. */
export const unconfiguredHint =
  'Set the Discord server and channel: `notre config set chat-bridge.discordGuild <server id>` and `notre config set chat-bridge.discordChannel <channel id>`, then `notre secrets set DISCORD_BOT_TOKEN`.'
