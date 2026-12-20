import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Host } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerSession, callerRootedAtOwner } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { Effect, Option, Schema } from 'effect'
import { defaultOrigins, operations, pageCallOp, pageToolsOp, webmcpOffers, webmcpPage, webmcpPairings, webmcpTab, WebMcpOptions } from './contracts.ts'
import { originAllowed } from './origins.ts'
import { pairLauncher, settingsSection } from './ui-metadata.ts'
import { makePageChannel } from './pages.ts'
import { isWildcardHost, servedOriginPatterns } from './served.ts'

const exposures = exposeTools({
  name: 'webmcp',
  entries: [
    {
      _tag: 'Tool',
      operation: webmcpPage.id,
      // A pairing's plumbing: an agent drives it; a person reaches it under the palette's `>` commands.
      audience: 'agents',
      title: 'What the web UI registers as WebMCP tools',
      cli: { positional: ['origin'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: ['allowed: {allowed}', 'operations: {operations}', 'page actions: {pageActions}', 'origins: {origins|join: , }', '{reason}'],
      },
    },
    {
      _tag: 'Tool',
      operation: webmcpPairings.id,
      title: 'Your paired browser tabs',
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'pairings',
        columns: [
          { label: 'PAIRING', value: '{id}' },
          { label: 'ORIGIN', value: '{origin}' },
          { label: 'AUTO', value: '{auto}' },
        ],
        empty: 'no paired tab: open the web UI on this machine, or click Pair WebMCP in a tab',
      },
    },
    {
      _tag: 'Tool',
      operation: pageToolsOp.id,
      audience: 'agents',
      title: 'The tools an open notrecode page registered',
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'tools',
        columns: [
          { label: 'TOOL', value: '{name}' },
          { label: 'WHAT', value: '{description|default:(no description)}' },
        ],
        empty: 'the page registered no tools',
        after: ['{page.url}'],
      },
    },
    {
      _tag: 'Tool',
      operation: pageCallOp.id,
      audience: 'agents',
      title: 'Call one of the open page’s tools',
      cli: { positional: ['tool'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{text}'] },
    },
    {
      _tag: 'Internal',
      operation: webmcpTab.id,
      reason: 'the pairing handshake of one authenticated browser connection: the page drives it, and a tool call has no tab to pair',
    },
    {
      _tag: 'Internal',
      operation: webmcpOffers.id,
      reason: 'the requests waiting for one paired tab, followed by that tab’s own connection: a tool call has no tab to answer them',
    },
  ],
})

/**
 * A bind only this machine reaches (`server.host` unset means the default `127.0.0.1`): what `webmcp.autoPair` requires,
 * the same names `LocalSignIn`'s loopback guard accepts.
 */
const isLoopbackBind = (host: string | undefined): boolean => {
  if (host === undefined) return true
  const bare = host.toLowerCase().replace(/^\[/u, '').replace(/\]$/u, '')
  return bare === 'localhost' || bare.endsWith('.localhost') || bare === '::1' || bare === '0:0:0:0:0:0:0:1' || /^127\.\d+\.\d+\.\d+$/u.test(bare)
}

export { settingsSection }

/** The caller is the installation owner: its live session says so, or it is an in-process caller rooted at the owner. */
const ownerCalls = Effect.gen(function* () {
  const session = yield* CallerSession
  if (session === undefined) return yield* callerRootedAtOwner
  return yield* session.check(webmcpPage.id).pipe(
    Effect.map(authority => authority.owner),
    Effect.catch(() => Effect.succeed(false)),
  )
})

/**
 * The server half of WebMCP: which origins may register tools (loopback and the origins this installation serves, or
 * `webmcp.origins` when set), and the page channel (`page.tools` / `page.call`) that drives an open page over the Chrome DevTools
 * protocol. The page half (`./bridge`) runs in the browser, loaded only when this plugin is on and the browser offers
 * `document.modelContext`.
 */
export const makeWebMcpPlugin = (options: WebMcpOptions = {}) =>
  definePlugin({
    id: 'webmcp',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(WebMcpOptions)(options)
      const host = yield* Host

      const channel = makePageChannel()
      const serverHost = resolveSetting({ key: 'server.host', schema: Schema.String }).pipe(Effect.map(Option.getOrUndefined))
      /** The origins this installation serves, read per call: `server.host`/`server.port` apply on reconnect, not at boot. */
      const served = Effect.gen(function* () {
        const hostSetting = yield* resolveSetting({ key: 'server.host', schema: Schema.String })
        const portSetting = yield* resolveSetting({ key: 'server.port', schema: Schema.Int })
        const publicUrlSetting = yield* resolveSetting({ key: 'federation.publicUrl', schema: Schema.NullOr(Schema.String) })

        const serverHost = Option.getOrUndefined(hostSetting)
        return servedOriginPatterns({
          host: serverHost,
          port: Option.getOrUndefined(portSetting),
          publicUrl: Option.getOrUndefined(publicUrlSetting) ?? undefined,
          addresses: serverHost !== undefined && isWildcardHost(serverHost) ? yield* host.networkAddresses : [],
        })
      })
      return [
        contribute(webmcpPage).impl({
          name: 'config',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const patterns = settings.origins ?? [...defaultOrigins, ...(yield* served)]
              const allowed = originAllowed({ origin: input.origin, patterns })
              // On unless turned off, and only where nobody else can reach the page: a loopback bind, a loopback origin (the
              // one the transport's Origin guard admitted) and the owner's own session.
              const autoPair =
                allowed &&
                settings.autoPair !== false &&
                originAllowed({ origin: input.origin, patterns: defaultOrigins }) &&
                isLoopbackBind(yield* serverHost) &&
                (yield* ownerCalls)

              return {
                allowed,
                reason: allowed
                  ? ''
                  : `${input.origin} is not allowed: it is neither loopback nor an origin this installation serves, and webmcp.origins does not list it. Add it (\`notre config set webmcp.origins '[…, "${input.origin}"]'\`, the list replaces the defaults, or Settings → General → webmcp) to let agents drive this page.`,
                operations: settings.operations ?? true,
                pageActions: settings.pageActions ?? true,
                reads: settings.reads ?? false,
                surface: settings.surface ?? {},
                origins: patterns,
                autoPair,
                strip: settings.strip ?? 'folded',
              }
            }),
        }),
        contribute(webmcpTab).impl({ name: 'pairing', run: channel.tab }),
        contribute(webmcpOffers).impl({ name: 'pairing', run: channel.offers }),
        contribute(webmcpPairings).impl({ name: 'pairing', run: channel.pairings }),
        contribute(pageToolsOp).impl({ name: 'pairing', run: channel.tools }),
        contribute(pageCallOp).impl({ name: 'pairing', run: channel.call }),
        whenLoaded(exposures),
        // Settings › WebMCP and the rail foot's Pair WebMCP, a command item the page draws.
        contributeUi({ plugin: 'webmcp', entries: [settingsSection, pairLauncher] }),
      ]
    }),
  })

export const webmcpPlugin = makeWebMcpPlugin()
