import { PluginControl } from '@notrecode/runtime-contracts/services'
import { ChatBridgeConfig, unconfiguredHint } from '@notrecode/chat-bridge/config'
import type { ChatAdapter } from '@notrecode/chat-bridge/contracts'
import { Host } from '@notrecode/host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Option, Ref, Stream } from 'effect'
import { builtin, type BuiltinPlugin } from './builtins.ts'
import { loadPlugin } from './plugin-loader.ts'
import { Secrets } from './secrets.ts'

/**
 * The chat bridge (`chatBridge.*`): mirror a notrecode thread into a Discord thread, both ways, with no turn started from chat.
 * Off by default: when on, it holds a resident Gateway connection under the installation's bot token, or with
 * `chat-bridge.transport: relay` dials out to the Cloudflare chat-bridge Worker instead. The tokens are the `secret:`
 * references in `chat-bridge.discordToken` and `chat-bridge.relayToken`, resolved here, server-side; neither package
 * loads until enabled.
 */
/** The relay transport when `chat-bridge.transport` is `relay`: its Worker address and resolved token, or what is missing. */
const relayOf = Effect.fn('chat-bridge relay resolve')(function* (config: ChatBridgeConfig, instance: { readonly host: string; readonly home: string }) {
  if (config.transport !== 'relay') return { _tag: 'Gateway' } as const
  if (config.relayUrl === undefined)
    return {
      _tag: 'Unconfigured',
      problem: 'chat-bridge.transport is relay but no relay address is set',
      hint: 'Deploy the chat-bridge Worker (apps/chat-bridge-worker/README.md), then `notre config set chat-bridge.relayUrl https://<worker>.workers.dev` and restart `notre serve`.',
    } as const
  const reference = config.relayToken ?? 'secret:CHAT_BRIDGE_RELAY_TOKEN'
  const token = yield* (yield* Secrets).resolve(reference).pipe(Effect.option)

  if (token._tag === 'None')
    return {
      _tag: 'Unconfigured',
      problem: `${reference} is not set`,
      hint: 'Store the Worker’s RELAY_TOKEN with `notre secrets set CHAT_BRIDGE_RELAY_TOKEN`, then restart `notre serve`.',
    } as const
  // Routed (M45, D117 PROPOSED): this server names itself by host and home, the same pair the lock names it by.
  const routed = config.routing === 'routed' ? { id: `${instance.host}:${instance.home}`, priority: config.routingPriority ?? 0 } : undefined
  return { _tag: 'Relay', transport: { url: config.relayUrl, token: token.value, routed } } as const
})

/**
 * An adapter that builds the real one the first time it is used and keeps it once it is configured; an unconfigured
 * answer (a token not stored yet) is built again on the next use, so storing the token needs no restart.
 */
const onFirstUse = (build: Effect.Effect<ChatAdapter>) =>
  Effect.map(Ref.make<Option.Option<ChatAdapter>>(Option.none()), built => {
    const current = Effect.flatMap(Ref.get(built), kept =>
      Option.match(kept, {
        onSome: Effect.succeed,
        onNone: () => Effect.tap(build, adapter => (adapter.platform === 'none' ? Effect.void : Ref.set(built, Option.some(adapter)))),
      }),
    )
    return {
      platform: 'discord',
      openThread: input => Effect.flatMap(current, adapter => adapter.openThread(input)),
      history: input => Stream.unwrap(Effect.map(current, adapter => adapter.history(input))),
      post: input => Effect.flatMap(current, adapter => adapter.post(input)),
      listen: handlers => Effect.flatMap(current, adapter => adapter.listen(handlers)),
      connection: Effect.flatMap(current, adapter => adapter.connection),
      channels: Effect.flatMap(current, adapter => adapter.channels),
      admitGuild: guild => Effect.flatMap(current, adapter => adapter.admitGuild(guild)),
      // Discord's own mention form: synchronous, so it cannot wait for the adapter, and it needs nothing from it.
      mention: user => `<@${user}>`,
      owners: Effect.flatMap(current, adapter => adapter.owners),
      relay: Effect.flatMap(current, adapter => adapter.relay),
      takeover: Effect.flatMap(current, adapter => adapter.takeover),
    } satisfies ChatAdapter
  })

export const chatBridgeBuiltin = (): BuiltinPlugin =>
  builtin({
    id: 'chat-bridge',
    description: 'Mirror a notrecode thread into a Discord thread: its messages go there, replies there come back, and only the owner starts the agent.',
    enabledByDefault: false,
    config: ChatBridgeConfig,
    manifest: {
      tags: ['collaboration', 'integrations'],
      area: 'general',
      name: 'Chat bridge',
      requires: { plugins: ['threads'] },
      capabilities: {
        operations: ['chatBridge.*'],
        permissions: ['net', 'secrets'],
        access: { net: true, secrets: ['DISCORD_BOT_TOKEN', 'CHAT_BRIDGE_RELAY_TOKEN'] },
      },
    },
    // A served installation keeps its chat connection (the Discord Gateway) while it serves.
    serves: [{ operation: 'chatBridge.serve', hint: 'the chat bridge stopped listening; run notre chat-bridge status, then restart notre serve' }],
    load: async config => {
      // The fetch client loads with the bridge: a static import put it in the boot closure of every command.
      const [bridge, discord, fetchClient] = await Promise.all([
        loadPlugin('@notrecode/chat-bridge'),
        loadPlugin('@notrecode/chat-discord'),
        import('effect/http/FetchHttpClient'),
      ])
      const { chatBridgePlugin, unconfiguredAdapter } = bridge
      const declared = chatBridgePlugin({
        adapter: unconfiguredAdapter({ problem: 'no Discord server and channel are set', hint: unconfiguredHint }),
      })
      return [
        definePlugin({
          id: declared.id,
          version: declared.version,
          operations: declared.operations ?? [],
          setup: Effect.gen(function* () {
            const guild = config.discordGuild
            const channel = config.discordChannel
            if (guild === undefined || channel === undefined) return yield* declared.setup
            const secrets = yield* Secrets
            const host = yield* Host
            // One server per installation home: host and home name it in the bot's single-listener lock.
            const instance = { host: (yield* host.hostname) ?? 'unknown host', home: (yield* PluginControl).home, id: String(host.pid) }
            // Built on first use, not here: a token kept in a secret store is read through the kernel, which does not
            // answer while this generation is still being set up, so a cold `notre serve` found it "not set".
            const build: Effect.Effect<ChatAdapter> = Effect.gen(function* () {
              const reference = config.discordToken ?? 'secret:DISCORD_BOT_TOKEN'
              const token = yield* secrets.resolve(reference).pipe(Effect.option)
              if (token._tag === 'None')
                return unconfiguredAdapter({
                  problem: `${reference} is not set`,
                  hint: 'Store the Discord bot token with `notre secrets set DISCORD_BOT_TOKEN`, then restart `notre serve`.',
                })
              const relay = yield* relayOf(config, instance).pipe(Effect.provideService(Secrets, secrets))
              if (relay._tag === 'Unconfigured') return unconfiguredAdapter(relay)
              return yield* discord
                .discordAdapter({
                  token: token.value,
                  guildId: guild,
                  channelId: channel,
                  lockChannelId: config.lockChannel,
                  instance,
                  baseUrl: config.discordApi,
                  relay: relay._tag === 'Relay' ? relay.transport : undefined,
                })
                .pipe(Effect.provide(fetchClient.layer))
            })
            return yield* chatBridgePlugin({
              adapter: yield* onFirstUse(build),
              prompters: config.prompters ?? 'owner',
              promptChannels: config.promptChannels ?? 'all',
              catchUp: config.catchUp ?? 'offer',
              profile: config.profile,
            }).setup
          }),
        }),
      ]
    },
  })
