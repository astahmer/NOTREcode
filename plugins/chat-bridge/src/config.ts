import { discordReplyProfile } from '@notrecode/agent-loop/settings'
import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

/** Why a relay address may not carry the relay token, for the built-in that loads the bridge (M66). */
export { plainHttpRelayProblem } from './relay-url.ts'

const SecretRef = Schema.String.check(
  Schema.isPattern(/^secret:[\w.-]+$/u, { message: 'a token is a secret reference such as secret:DISCORD_BOT_TOKEN, never the token itself' }),
).annotate({ format: secretReferenceFormat, [settingKindKey]: 'secret' })
const DiscordId = Schema.String.check(Schema.isPattern(/^\d{5,25}$/u, { message: 'a Discord id is its digits, copied with Developer Mode on' }))
/** A Slack member, channel or workspace id (M57): an uppercase letter then uppercase letters and digits, as Copy ID gives. */
const SlackId = Schema.String.check(
  Schema.isPattern(/^[UWCGT][A-Z0-9]{2,24}$/u, { message: 'a Slack id is the one Copy member ID or Copy channel ID gives, e.g. U0123ABCD' }),
)
/** A person or channel on whichever platform the bridge runs: a Discord snowflake or a Slack id. */
const ChatId = Schema.Union([DiscordId, SlackId])
const HttpRoot = (what: string) => Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/u, { message: `${what} is an http(s) address` }))

export const ChatBridgeConfig = Schema.Struct({
  platform: Schema.optionalKey(
    Schema.Literals(['discord', 'slack']).annotate({
      description:
        'The chat platform mirrors open on: `discord` (a thread in chat-bridge.discordChannel) or `slack` (a thread under a post in chat-bridge.slackChannel, heard through the Events API at /chat-bridge/events/slack). One platform unless chat-bridge.platforms lists both; proposed (D140).',
      default: 'discord',
    }),
  ),
  platforms: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.Literals(['discord', 'slack'])).annotate({
      description:
        'Bridge several platforms at once, e.g. `["discord","slack"]`: each mirror and listed channel keeps its own platform, and a bind opens on the first one listed unless it names another. Overrides chat-bridge.platform; proposed (D145).',
    }),
  ),
  slackToken: Schema.optionalKey(
    SecretRef.annotate({
      description: 'The Slack app’s bot token (xoxb-…), as a secret reference: store it with `notre secrets set SLACK_BOT_TOKEN`.',
      default: 'secret:SLACK_BOT_TOKEN',
    }),
  ),
  slackSigningSecret: Schema.optionalKey(
    SecretRef.annotate({
      description: 'The Slack app’s signing secret, which proves each event came from Slack: store it with `notre secrets set SLACK_SIGNING_SECRET`.',
      default: 'secret:SLACK_SIGNING_SECRET',
    }),
  ),
  slackChannel: Schema.optionalKey(SlackId.annotate({ description: 'The Slack channel id each mirror opens its thread in (the bot must be a member).' })),
  slackTeam: Schema.optionalKey(
    SlackId.annotate({ description: 'The Slack workspace (team) id; events from any other workspace are dropped. Defaults to the bot token’s own workspace.' }),
  ),
  slackApi: Schema.optionalKey(
    HttpRoot('a Slack Web API root').annotate({ description: 'The Slack Web API root, for a local fixture; defaults to https://slack.com/api.' }),
  ),
  discordCdn: Schema.optionalKey(
    HttpRoot('a Discord CDN root').annotate({
      description: 'Where Discord guests’ pictures are read from, for a local fixture; defaults to https://cdn.discordapp.com.',
    }),
  ),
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
        'How this server hears the platform: `gateway` holds Discord’s Gateway connection itself, or on Slack receives the Request URL’s events; `relay` dials out to chat-bridge.relayUrl instead (the Cloudflare chat-bridge Worker for Discord, or with routing routed the server that hears the platform), so the server needs no public address. Posting goes to the platform’s API either way.',
      default: 'gateway',
    }),
  ),
  relayUrl: Schema.optionalKey(
    // M66: plain http to another machine is refused by the bridge when it loads (`plainHttpRelayProblem`), not here: a
    // schema refusal fails the whole configuration, so an installation that already had one could not even start. M67
    // (D161): a write that sets one is refused instead, by the built-in's `writeProblems` (packages/runtime).
    Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/u, { message: 'a relay address is the Worker’s http(s) address' })).annotate({
      description:
        'The relay the relay transport dials: the Cloudflare chat-bridge Worker (https://notrecode-chat-bridge.<account>.workers.dev), or the routed server that holds Discord’s Gateway or receives Slack’s events (https://<that server>/chat-bridge/relay). https only, but for http to this machine itself (127.0.0.1, localhost): plain http to another machine is refused when written, and one already written is refused by the bridge, which says so in `notre chat-bridge status`.',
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
        'How several NOTREcode servers share one bot: `lock` lets one listen at a time (the single-listener lock); `routed` sends each chat thread to the server that holds its conversation and each new channel post to one available server, with messages for an offline server kept until it is back. With chat-bridge.transport relay the server pulls from the Cloudflare Worker, or from the server holding the Gateway or Slack’s Request URL (chat-bridge.relayUrl https://<that server>/chat-bridge/relay); with transport gateway this server holds the bot’s Gateway, or receives Slack’s events, and routes for the others (D146, D158). With Discord and Slack both bridged, Slack routes beside Discord: one server holds the Gateway and receives Slack’s events, and the others pull both platforms from it in one loop (D166); with the Worker’s relayUrl, Discord routes through the Worker and Slack stays on this server. Proposed (D117), so `lock` stays the default.',
      default: 'lock',
    }),
  ),
  routedFailoverMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description:
        'With chat-bridge.transport gateway and routing routed: how long, in milliseconds, a conversation waits for its offline server before it moves to an available one listening in the same Discord server or Slack workspace; 0 never moves it (the Worker’s ROUTED_FAILOVER_MS).',
      default: 0,
    }),
  ),
  gatewayUrl: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^wss?:\/\/\S+$/u, { message: 'a Gateway address is a ws(s) address' })).annotate({
      description: 'The Discord Gateway address, for a local fixture; defaults to wss://gateway.discord.gg/?v=10&encoding=json.',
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
    Schema.Union([Schema.Literals(['owner', 'all']), Schema.Array(ChatId)]).annotate({
      description:
        'Who may start a turn from a mirrored chat thread and set its model, effort and profile with /model, /effort and /profile: `owner` (the Discord account that owns the bot; Slack cannot tell, so name yourself there), `all`, or a list of Discord user ids or Slack member ids. Everyone else’s messages stay plain messages.',
      default: 'owner',
    }),
  ),
  profile: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'The agent profile for chat turns when a mirror does not select one with /profile.',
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
    Schema.Union([Schema.Literal('all'), Schema.Array(ChatId)]).annotate({
      description: 'Which channels’ mirrors may start turns: `all` bound ones, or a list of Discord or Slack channel ids.',
      default: 'all',
    }),
  ),
})
export type ChatBridgeConfig = typeof ChatBridgeConfig.Type

/** What `chatBridge.status` and `chatBridge.bind` say until both ids are set. */
export const unconfiguredHint =
  'Set the Discord server and channel: `notre config set chat-bridge.discordGuild <server id>` and `notre config set chat-bridge.discordChannel <channel id>`, then `notre secrets set DISCORD_BOT_TOKEN`.'

/** What `chatBridge.status` and `chatBridge.bind` say on Slack until the channel is set (M57). */
export const slackUnconfiguredHint =
  'Set the Slack channel: `notre config set chat-bridge.slackChannel <channel id>`, then `notre secrets set SLACK_BOT_TOKEN` and `notre secrets set SLACK_SIGNING_SECRET`, and point the Slack app’s Event Subscriptions Request URL at https://<this server>/chat-bridge/events/slack; for its Approve and Deny buttons and `/notre`, point Interactivity and the slash command at the same URL.'
