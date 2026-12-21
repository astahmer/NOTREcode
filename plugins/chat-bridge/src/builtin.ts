import type { RelayPeer } from '@notrecode/chat-relay/relay-peer'
import { plainHttpRelayProblem } from '@notrecode/chat-relay/relay-url'
import type { RoutedHub } from '@notrecode/chat-relay/routed-hub'
import { Host } from '@notrecode/host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Contributions } from '@notrecode/runtime-contracts/contributions'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import type { SyncSqlite } from '@notrecode/storage/sync-sqlite'
import { Effect, Option, Path, type Redacted, Ref, Schema, Semaphore, Stream } from 'effect'
import { ChatBridgeConfig, slackUnconfiguredHint, unconfiguredHint } from './config.ts'
import { type ChatAdapter, type ChatDelivery, type ChatPlatform, chatPlatforms, operations, unconfiguredAdapter } from './contracts.ts'

/** The one field a write is checked for (D161); the rest of the config is the Schema's to decode. */
const RelayField = Schema.Struct({ relayUrl: Schema.optionalKey(Schema.String) })

/** The repair for a plain-http relay address (D159), given at load and, since M67, when the address is written. */
const plainHttpHint =
  'Put https in front of that server, then `notre config set chat-bridge.relayUrl https://<that server>/chat-bridge/relay` and restart `notre serve`.'

/** The relay transport when `chat-bridge.transport` is `relay`: its Worker address and resolved token, or what is missing. */
const relayOf = Effect.fn('chat-bridge relay resolve')(function* (config: ChatBridgeConfig, instance: { readonly host: string; readonly home: string }) {
  if (config.transport !== 'relay') return { _tag: 'Gateway' } as const
  if (config.relayUrl === undefined)
    return {
      _tag: 'Unconfigured',
      problem: 'chat-bridge.transport is relay but no relay address is set',
      hint: 'Deploy the chat-bridge Worker (apps/chat-bridge-worker/README.md), or for Slack name the routing server, then `notre config set chat-bridge.relayUrl https://<worker or server>/…` and restart `notre serve`.',
    } as const
  // M66 (D159 PROPOSED): the token rides every pull, so it is never sent over plain http to another machine. Refused
  // here rather than in the schema, so the installation still starts and the status says what to change; a write that
  // sets one is refused by `writeProblems` below (M67, D161).
  const plainHttp = plainHttpRelayProblem(config.relayUrl)
  if (plainHttp !== undefined) {
    // M67: config.json may still hold one written before writes refused it; the server boots and the log says why the
    // bridge listens to nothing.
    yield* Effect.logWarning(`chat-bridge.relayUrl ${plainHttp}; the chat bridge listens to nothing until it is https`)
    return {
      _tag: 'Unconfigured',
      problem: `chat-bridge.relayUrl ${plainHttp}`,
      hint: plainHttpHint,
    } as const
  }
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
 * The router a server holding the Gateway for several servers runs (M60, D146 PROPOSED): `transport: gateway` and
 * `routing: routed`. It needs the relay token the other servers present; without it the server listens alone, as before.
 */
const hubOf = Effect.fn('chat-bridge hub resolve')(function* (
  config: ChatBridgeConfig,
  router: SyncSqlite | undefined,
  instance: { readonly host: string; readonly home: string },
) {
  if (router === undefined) return undefined
  const reference = config.relayToken ?? 'secret:CHAT_BRIDGE_RELAY_TOKEN'
  const token = yield* (yield* Secrets).resolve(reference).pipe(Effect.option)
  if (token._tag === 'None') {
    yield* Effect.logWarning(
      `chat-bridge.routing is routed but ${reference} is not set, so this server listens alone; store one with \`notre secrets set CHAT_BRIDGE_RELAY_TOKEN\` on every server, then restart \`notre serve\``,
    )
    return undefined
  }

  return {
    sql: router,
    server: { id: `${instance.host}:${instance.home}`, priority: config.routingPriority ?? 0 },
    token: token.value,
    failoverMs: config.routedFailoverMs ?? 0,
  }
})

/**
 * An adapter that builds the real one the first time it is used and keeps it once it is configured; an unconfigured
 * answer (a token not stored yet) is built again on the next use, so storing the token needs no restart.
 */
const onFirstUse = (build: Effect.Effect<ChatAdapter>, platform: { readonly id: 'discord' | 'slack'; readonly mention: (user: string) => string }) =>
  Effect.map(Ref.make<Option.Option<ChatAdapter>>(Option.none()), built => {
    const current = Effect.flatMap(Ref.get(built), kept =>
      Option.match(kept, {
        onSome: Effect.succeed,
        onNone: () => Effect.tap(build, adapter => (adapter.platform === 'none' ? Effect.void : Ref.set(built, Option.some(adapter)))),
      }),
    )
    return {
      platform: platform.id,
      openThread: input => Effect.flatMap(current, adapter => adapter.openThread(input)),
      history: input => Stream.unwrap(Effect.map(current, adapter => adapter.history(input))),
      post: input => Effect.flatMap(current, adapter => adapter.post(input)),
      listen: handlers => Effect.flatMap(current, adapter => adapter.listen(handlers)),
      connection: Effect.flatMap(current, adapter => adapter.connection),
      channels: Effect.flatMap(current, adapter => adapter.channels),
      admitGuild: guild => Effect.flatMap(current, adapter => adapter.admitGuild(guild)),
      // The platform's own mention form: synchronous, so it cannot wait for the adapter, and it needs nothing from it.
      mention: platform.mention,
      owners: Effect.flatMap(current, adapter => adapter.owners),
      relay: Effect.flatMap(current, adapter => adapter.relay),
      takeover: Effect.flatMap(current, adapter => adapter.takeover),
      // M57: a guest's picture, and the events a platform pushes over HTTP (Slack), each from the adapter once built.
      avatar: input => Effect.flatMap(current, adapter => (adapter.avatar === undefined ? Effect.succeed(undefined) : adapter.avatar(input))),
      // M60: the relay route of a server routing for others, and a moved conversation's earlier messages.
      hub: request =>
        Effect.flatMap(current, adapter =>
          adapter.hub === undefined
            ? Effect.succeed({ status: 404, body: '{"message":"this server routes for no other server"}', contentType: 'application/json' as const })
            : adapter.hub(request),
        ),
      earlier: input => Effect.flatMap(current, adapter => (adapter.earlier === undefined ? Effect.succeed([]) : adapter.earlier(input))),
      // Only Slack pushes: with both bridged (M59) the route is served, and a delivery named Discord must be told that
      // Discord sends nothing there, not that it is not configured yet.
      ...(platform.id === 'slack'
        ? {
            receive: (delivery: ChatDelivery) =>
              Effect.flatMap(current, adapter =>
                adapter.receive === undefined
                  ? Effect.succeed({ status: 503, body: 'the chat bridge is not configured for this platform yet', contentType: 'text/plain' as const })
                  : adapter.receive(delivery),
              ),
          }
        : {}),
    } satisfies ChatAdapter
  })

/** What the bridge's setup works from: the platforms it bridges, what installed packages offer, and the routing modules. */
type Loaded = {
  readonly platforms: ReadonlyArray<'discord' | 'slack'>
  /** The platforms a `chat-<platform>` package offers (`chatPlatforms`), read on an adapter's first build. */
  readonly offered: Effect.Effect<ReadonlyArray<ChatPlatform>>
  /** The shared routing Discord and Slack use together (M70), loaded with Discord, whose adapter already holds it. */
  readonly routing:
    | { readonly hub: typeof import('@notrecode/chat-relay/routed-hub'); readonly peer: typeof import('@notrecode/chat-relay/relay-peer') }
    | undefined
  /** The router's driver (M60), loaded only by a server that holds the Gateway and routes for others. */
  readonly syncSqlite: typeof import('@notrecode/storage/sync-sqlite') | undefined
}

/** The offer for one platform, or what to install when no package carried by this build offers it. */
const offerOf = <P extends ChatPlatform['platform']>(loaded: Loaded, platform: P) =>
  Effect.map(loaded.offered, offered => offered.find((each): each is Extract<ChatPlatform, { readonly platform: P }> => each.platform === platform))

const notOffered = (name: 'Discord' | 'Slack', pkg: string) =>
  unconfiguredAdapter({
    problem: `no installed package offers the ${name} platform`,
    hint: `Install the full notrecode build (\`notre upgrade\` names the command), which ships ${pkg}.`,
  })

/** This server as the lock and the router name it: its host and installation home. */
const instanceOf = Effect.gen(function* () {
  const host = yield* Host

  return { host: (yield* host.hostname) ?? 'unknown host', home: (yield* PluginControl).home, id: String(host.pid) }
})

/** The router's own file in the home (M60), opened for this generation; one it cannot open leaves the server alone. */
const routerOf = Effect.fn('chat-bridge router open')(function* (loaded: Loaded, home: string) {
  if (loaded.syncSqlite === undefined) return undefined
  const path = yield* Path.Path
  return yield* loaded.syncSqlite
    .openSyncSqlite(path.join(home, 'chat-bridge-router.sqlite'))
    .pipe(
      Effect.catchTag('SyncSqliteFailed', error =>
        Effect.as(Effect.logWarning(`the chat-bridge router did not open, so this server listens alone: ${error.message}; ${error.hint}`), undefined),
      ),
    )
})

/**
 * What Discord and Slack share when one installation routes both across servers (M70, D166 PROPOSED): the hub (one
 * router, one loop, one relay route) on the server holding the Gateway and Slack's Request URL, or one pull loop on a
 * server pulling both from that hub.
 */
type Shared =
  | { readonly _tag: 'Hub'; readonly hub: RoutedHub }
  | {
      readonly _tag: 'Peer'
      readonly peer: RelayPeer
      readonly relay: { readonly url: string; readonly token: Redacted.Redacted<string>; readonly routed: { readonly id: string; readonly priority: number } }
    }

/** A NOTREcode hub's relay route, as opposed to the Cloudflare Worker's address, which relays Discord only. */
const isHubRoute = (url: string) => {
  try {
    return new URL(url).pathname.replace(/\/+$/u, '').endsWith('/chat-bridge/relay')
  } catch {
    return false
  }
}

/**
 * Built once for both platforms, on the first adapter build that needs it; a relay token or address not set yet is
 * asked again on the next build, as each adapter's own secrets are. Undefined leaves each platform as before M70:
 * Discord routed on its own, Slack on this one server.
 */
const sharedOf = Effect.fn('chat-bridge shared routing')(function* (config: ChatBridgeConfig, loaded: Loaded) {
  const routing = loaded.routing
  const both =
    loaded.platforms.includes('slack') && config.discordGuild !== undefined && config.discordChannel !== undefined && config.slackChannel !== undefined
  if (routing === undefined || !both || config.routing !== 'routed') return Effect.succeed<Shared | undefined>(undefined)
  const secrets = yield* Secrets
  const instance = yield* instanceOf
  const pulls = config.transport === 'relay'
  const router = pulls ? undefined : yield* routerOf(loaded, instance.home)
  const kept = yield* Ref.make<Option.Option<Shared | undefined>>(Option.none())
  const once = yield* Semaphore.make(1)
  const build = Effect.gen(function* () {
    if (pulls) {
      const relay = yield* relayOf(config, instance)
      if (relay._tag !== 'Relay') return Option.none()
      const routed = relay.transport.routed
      // A Worker relays Discord only: Slack stays on this server, as before M70.
      if (routed === undefined || !isHubRoute(relay.transport.url)) return Option.some(undefined)
      const peer = yield* routing.peer.makeRelayPeer({ url: relay.transport.url, token: relay.transport.token, routed, platforms: ['discord', 'slack'] })
      return Option.some<Shared>({ _tag: 'Peer', peer, relay: { url: relay.transport.url, token: relay.transport.token, routed } })
    }
    const options = yield* hubOf(config, router, instance)
    if (options === undefined) return Option.some(undefined)
    return yield* routing.hub.makeRoutedHub({ options, platforms: ['discord', 'slack'] }).pipe(
      Effect.map(hub => Option.some<Shared>({ _tag: 'Hub', hub })),
      Effect.catchTag('HubStoreFailed', error =>
        Effect.as(
          Effect.logWarning(`the chat-bridge router did not start, so this server listens alone: ${error.message}; ${error.hint}`),
          Option.some(undefined),
        ),
      ),
    )
  }).pipe(Effect.provideService(Secrets, secrets))

  return once.withPermits(1)(
    Effect.flatMap(Ref.get(kept), cached =>
      Option.match(cached, {
        onSome: Effect.succeed,
        onNone: () =>
          Effect.flatMap(build, made =>
            Option.match(made, { onNone: () => Effect.succeed(undefined), onSome: value => Effect.as(Ref.set(kept, Option.some(value)), value) }),
          ),
      }),
    ),
  )
})

/**
 * The Slack adapter (M57, D140 PROPOSED): one channel, one workspace, both secrets resolved on first use like
 * Discord's token, so a cold `notre serve` reads them from a secret store. The listener `notre serve` started while they
 * were missing listens to nothing, so storing them later needs a restart, as Discord's token does; the hint says so.
 * Undefined without a channel, for the caller to say how to set one.
 *
 * With `routing: routed` and Slack the only platform (M66, D158 PROPOSED), the server Slack's Request URL reaches routes
 * for the others (`transport: gateway`, the default), and the others pull from it (`transport: relay`). Beside Discord
 * (M70) it shares Discord's routing when there is one to share (`shared`), and otherwise stays on this one server.
 */
const slackAdapterOf = Effect.fn('chat-bridge slack adapter')(function* (
  config: ChatBridgeConfig,
  loaded: Loaded,
  alone: boolean,
  shared: Effect.Effect<Shared | undefined> = Effect.succeed(undefined),
) {
  const channel = config.slackChannel
  if (channel === undefined) return undefined
  const secrets = yield* Secrets
  const routed = alone && config.routing === 'routed'
  const instance = routed ? yield* instanceOf : undefined
  const router = instance !== undefined && config.transport !== 'relay' ? yield* routerOf(loaded, instance.home) : undefined
  const build: Effect.Effect<ChatAdapter> = Effect.gen(function* () {
    const slack = yield* offerOf(loaded, 'slack')
    if (slack === undefined) return notOffered('Slack', 'chat-slack')
    const tokenReference = config.slackToken ?? 'secret:SLACK_BOT_TOKEN'
    const signingReference = config.slackSigningSecret ?? 'secret:SLACK_SIGNING_SECRET'
    const token = yield* secrets.resolve(tokenReference).pipe(Effect.option)
    const signingSecret = yield* secrets.resolve(signingReference).pipe(Effect.option)
    if (token._tag === 'None' || signingSecret._tag === 'None')
      return unconfiguredAdapter({
        problem: `${token._tag === 'None' ? tokenReference : signingReference} is not set`,
        hint: 'Store the Slack app’s Bot User OAuth Token and Signing Secret with `notre secrets set SLACK_BOT_TOKEN` and `notre secrets set SLACK_SIGNING_SECRET`, then restart `notre serve`.',
      })
    const relay = instance === undefined ? undefined : yield* relayOf(config, instance).pipe(Effect.provideService(Secrets, secrets))
    if (relay?._tag === 'Unconfigured') return unconfiguredAdapter(relay)
    const hub = instance === undefined ? undefined : yield* hubOf(config, router, instance).pipe(Effect.provideService(Secrets, secrets))
    const pull = relay?._tag === 'Relay' ? relay.transport : undefined
    const beside = yield* shared
    return yield* slack.make({
      token: token.value,
      signingSecret: signingSecret.value,
      channelId: channel,
      teamId: config.slackTeam,
      baseUrl: config.slackApi,
      hub,
      relay: beside?._tag === 'Peer' ? beside.relay : pull?.routed === undefined ? undefined : { url: pull.url, token: pull.token, routed: pull.routed },
      routedHub: beside?._tag === 'Hub' ? beside.hub : undefined,
      relayPeer: beside?._tag === 'Peer' ? beside.peer : undefined,
    })
  })
  return yield* onFirstUse(build, { id: 'slack', mention: user => `@${user}` })
})

/**
 * The Discord adapter: its Gateway, or the relay Worker. Undefined without a server and channel, for the caller to say
 * how to set them.
 */
const discordAdapterOf = Effect.fn('chat-bridge discord adapter')(function* (
  config: ChatBridgeConfig,
  loaded: Loaded,
  shared: Effect.Effect<Shared | undefined> = Effect.succeed(undefined),
) {
  const guild = config.discordGuild
  const channel = config.discordChannel
  if (guild === undefined || channel === undefined) return undefined
  const secrets = yield* Secrets
  // One server per installation home: host and home name it in the bot's single-listener lock.
  const instance = yield* instanceOf
  // M60: the router lives in a file of its own in the home, opened for this generation (M70: once, by `sharedOf`, when shared).
  const router =
    config.routing === 'routed' && (!loaded.platforms.includes('slack') || config.slackChannel === undefined)
      ? yield* routerOf(loaded, instance.home)
      : undefined
  // Built on first use, not here: a token kept in a secret store is read through the kernel, which does not
  // answer while this generation is still being set up, so a cold `notre serve` found it "not set".
  const build: Effect.Effect<ChatAdapter> = Effect.gen(function* () {
    const discord = yield* offerOf(loaded, 'discord')
    if (discord === undefined) return notOffered('Discord', 'chat-discord')
    const reference = config.discordToken ?? 'secret:DISCORD_BOT_TOKEN'
    const token = yield* secrets.resolve(reference).pipe(Effect.option)
    if (token._tag === 'None')
      return unconfiguredAdapter({
        problem: `${reference} is not set`,
        hint: 'Store the Discord bot token with `notre secrets set DISCORD_BOT_TOKEN`, then restart `notre serve`.',
      })
    const relay = yield* relayOf(config, instance).pipe(Effect.provideService(Secrets, secrets))
    if (relay._tag === 'Unconfigured') return unconfiguredAdapter(relay)
    const beside = yield* shared
    // A hub shared with Slack (M70) is built once for both; Discord's own is built only when there is none to share.
    const hub = beside === undefined ? yield* hubOf(config, router, instance).pipe(Effect.provideService(Secrets, secrets)) : undefined
    return yield* discord.make({
      token: token.value,
      guildId: guild,
      channelId: channel,
      lockChannelId: config.lockChannel,
      instance,
      baseUrl: config.discordApi,
      cdn: config.discordCdn,
      relay: relay._tag === 'Relay' ? relay.transport : undefined,
      gatewayUrl: config.gatewayUrl,
      hub,
      routedHub: beside?._tag === 'Hub' ? beside.hub : undefined,
      relayPeer: beside?._tag === 'Peer' ? beside.peer : undefined,
    })
  })
  return yield* onFirstUse(build, { id: 'discord', mention: user => `<@${user}>` })
})

/** What each platform says when its place is not set. */
const unsetOf = {
  discord: { problem: 'no Discord server and channel are set', hint: unconfiguredHint },
  slack: { problem: 'no Slack channel is set', hint: slackUnconfiguredHint },
}

/**
 * Discord and Slack at once (M59, D145 PROPOSED) when `chat-bridge.platforms` lists both: one bridge, the first listed
 * the default for binds. A platform whose place is not set still holds its name, so its mirrors stay its own and its
 * status says what to set, while the other one works.
 */
const platformAdapter = (id: 'discord' | 'slack', config: ChatBridgeConfig, loaded: Loaded, shared: Effect.Effect<Shared | undefined>) =>
  Effect.map(id === 'slack' ? slackAdapterOf(config, loaded, false, shared) : discordAdapterOf(config, loaded, shared), (adapter): ChatAdapter => {
    if (adapter !== undefined) return adapter
    const unset = unconfiguredAdapter(unsetOf[id])
    return { ...unset, platform: id, connection: Effect.map(unset.connection, connection => ({ ...connection, platform: id })) }
  })

/** The bridge on one platform, or on each `chat-bridge.platforms` lists; unconfigured until its place is set. */
const bridgeOn = (config: ChatBridgeConfig, modules: Omit<Loaded, 'offered'> & { readonly bridge: typeof import('./plugin.ts') }) => {
  const { chatBridgePlugin } = modules.bridge
  const platforms = modules.platforms
  const first = platforms[0] ?? 'discord'
  const declared = chatBridgePlugin({ adapter: unconfiguredAdapter(unsetOf[first]) })
  const options = {
    prompters: config.prompters ?? 'owner',
    promptChannels: config.promptChannels ?? 'all',
    catchUp: config.catchUp ?? 'offer',
    profile: config.profile,
  } as const
  return definePlugin({
    id: declared.id,
    version: declared.version,
    operations,
    setup: Effect.gen(function* () {
      // The platform packages offer themselves (`chatPlatforms`), read on first use: the bridge imports none of them.
      const contributions = yield* Contributions
      const loaded: Loaded = { ...modules, offered: contributions.offered(chatPlatforms) }
      if (platforms.length < 2) {
        const adapter = first === 'slack' ? yield* slackAdapterOf(config, loaded, true) : yield* discordAdapterOf(config, loaded)
        if (adapter === undefined) return yield* declared.setup
        return yield* chatBridgePlugin({ adapter, ...options }).setup
      }
      const shared = yield* sharedOf(config, loaded)
      const [adapter, ...alongside] = yield* Effect.forEach(platforms, id => platformAdapter(id, config, loaded, shared))
      if (adapter === undefined) return yield* declared.setup
      return yield* chatBridgePlugin({ adapter, alongside, ...options }).setup
    }),
  })
}

/**
 * The `chat-bridge` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * The chat bridge (`chatBridge.*`): mirror a notrecode thread into a Discord or Slack thread, both ways, with no turn
 * started from chat. Off by default: when on, it holds a resident Gateway connection under the installation's bot token,
 * or with `chat-bridge.transport: relay` dials out to the Cloudflare chat-bridge Worker instead. The tokens are the
 * `secret:` references in `chat-bridge.discordToken` and `chat-bridge.relayToken`, resolved here, server-side. With
 * `chat-bridge.platform: slack` (M57, D140 PROPOSED) the mirror is a Slack thread instead, heard through the Events API
 * on `/chat-bridge/events/slack` and posted to with the bot token; with `chat-bridge.platforms: [discord, slack]` (M59,
 * D145 PROPOSED) both at once. Each platform is what a `chat-<platform>` package offers `chatPlatforms` (`chat-discord`,
 * `chat-slack`), so this package imports none; the routing both share (`@notrecode/chat-relay`) is the bridge's own.
 */
export const chatBridgeBuiltin = {
  id: 'chat-bridge',
  description: 'Mirror a notrecode thread into a Discord or Slack thread: its messages go there, replies there come back, and only the owner starts the agent.',
  enabledByDefault: false,
  config: ChatBridgeConfig,
  // M67 (D161 PROPOSED): a new plain-http relay address to another machine is refused when it is written, with the
  // message the bridge gives at load (D159). Not in the Schema: one already written keeps the installation booting.
  writeProblems: (config: Schema.Json) => {
    const relayUrl = Option.getOrUndefined(Schema.decodeUnknownOption(RelayField)(config))?.relayUrl
    const problem = relayUrl === undefined ? undefined : plainHttpRelayProblem(relayUrl)
    return problem === undefined ? [] : [{ field: 'relayUrl', message: problem, hint: plainHttpHint }]
  },
  manifest: {
    tags: ['collaboration', 'integrations'] as const,
    area: 'general' as const,
    name: 'Chat bridge',
    requires: { plugins: ['threads'] },
    capabilities: {
      operations: ['chatBridge.*'],
      permissions: ['net', 'secrets'] as const,
      access: { net: true, secrets: ['DISCORD_BOT_TOKEN', 'CHAT_BRIDGE_RELAY_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET'] },
    },
  },
  // A served installation keeps its chat connection (the Discord Gateway) while it serves.
  serves: [{ operation: 'chatBridge.serve', hint: 'the chat bridge stopped listening; run notre chat-bridge status, then restart notre serve' }],
  load: async (config: ChatBridgeConfig) => {
    const platforms = config.platforms === undefined ? [config.platform ?? 'discord'] : [...new Set(config.platforms)]
    // M60: only a server hearing the platform and routing for other servers keeps a router, so only it loads the driver:
    // Discord's Gateway holder, or (M66) the Slack server its Request URL reaches when Slack is the one platform.
    const routes = (platforms.includes('discord') || platforms.length === 1) && (config.transport ?? 'gateway') === 'gateway' && config.routing === 'routed'
    const [bridge, routing, syncSqlite] = await Promise.all([
      import('./plugin.ts'),
      platforms.includes('discord')
        ? Promise.all([import('@notrecode/chat-relay/routed-hub'), import('@notrecode/chat-relay/relay-peer')]).then(([hub, peer]) => ({ hub, peer }))
        : undefined,
      routes ? import('@notrecode/storage/sync-sqlite') : undefined,
    ])
    return [bridgeOn(config, { bridge, platforms, routing, syncSqlite })]
  },
}
