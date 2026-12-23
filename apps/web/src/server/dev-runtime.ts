import type { Account } from '@notrecode/models'
import { OwnerTokens, Runtime, server, withLocalParticipant } from '@notrecode/runtime'
import { offlineModelFlag } from '@notrecode/runtime/scripted'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Config, ConfigProvider, Console, Context, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { demoToolsPlugin } from './demo-tool.ts'
import { ConfigFileJson, devConfig, devParticipant, layDevConfig } from './dev-config.ts'
import { webBuiltins } from './profile.ts'
import { loadScriptedTurns } from './scripted.ts'

/** A home that already holds someone else's configuration is refused, not overwritten. */
class WebHomeRefused extends Schema.TaggedError<WebHomeRefused>()('WebHomeRefused', {
  file: Schema.String,
  hint: Schema.String,
}) {}

/** A comma-separated environment list, empty when unset. */
const listOf = (name: string) =>
  Effect.map(Config.option(Config.String(name)), listed =>
    Option.match(listed, {
      onNone: () => [],
      onSome: value =>
        value
          .split(',')
          .map(item => item.trim())
          .filter(item => item !== ''),
    }),
  )

/** `safe mode: …`, the one line the dev host prints when it boots on core plugins only (`notre --safe` wording). */
const safeModeNotice =
  'safe mode: core plugins only, no profile or project plugins (no profile settings, no project config, no plugin files). Drop --safe or unset NOTRECODE_SAFE to boot normally.'

/**
 * In-process plugins to load besides the demo tools, as comma-separated module paths whose default export is the
 * plugin (`NOTRECODE_WEB_PLUGINS=docs/guide/hello-panel/src/plugin.ts`): how a plugin author sees their UI in the app.
 *
 * Safe mode (`--safe`, or `NOTRECODE_SAFE` non-empty) loads none of them, and reads the list only after that check: a dev
 * plugin that throws on evaluation never gets the chance.
 */
export const devPlugins = Effect.gen(function* () {
  const safe = Option.getOrElse(yield* Config.option(Config.String('NOTRECODE_SAFE')), () => '') !== ''
  if (safe) return []
  const path = yield* Path.Path
  const files = yield* listOf('NOTRECODE_WEB_PLUGINS')
  return yield* Effect.forEach(files, file =>
    path.toFileUrl(path.resolve(file)).pipe(
      Effect.orDie,
      Effect.flatMap(url => Effect.promise(() => import(url.href))),
      Effect.map(module => module.default),
    ),
  )
})

/** What one dev session's server boots with; every other switch is a `NOTRECODE_WEB_*` variable read below. */
export interface DevRuntimeOptions {
  /** The transport port. 0 picks a free one. */
  readonly serverPort: number
  /**
   * The address both servers bind (`--host`), default `127.0.0.1`: a private network address such as the machine's
   * Tailscale IP lets a phone or another computer on that network open the page. The page's token is in its HTML, so
   * never pass a public address.
   */
  readonly host?: string | undefined
  /** The installation home: its config, SQLite file and plugin directory. */
  readonly home: string
  /** The project `.notrecode/` is read from; omitted means no project. */
  readonly project: string | undefined
  /** Overrides the generated token; the page gets either one through its meta tags. */
  readonly token: string | undefined
  /** Holds every agent turn in review (`reviews.mode`): `human`, `agent` or `agent-then-human`. Omitted: off. */
  readonly reviewMode?: string | undefined
  /** `models.accounts`: who pays for a model call (for example an OpenAI-compatible `opencode-go` key account). */
  readonly modelsAccounts?: ReadonlyArray<Account> | undefined
  /** `agent-loop.modelRoute` (Use for new threads): the model a new thread starts with (`opencode-go/deepseek-v4.1-flash`). */
  readonly defaultModel?: string | undefined
  /** `NOTRECODE_PROFILE`: the profile this session composes with (a home or trusted-project profile name). */
  readonly profile?: string | undefined
  /** `notre --safe`: core plugins only, no profile or project config, no plugin files. `NOTRECODE_SAFE` says the same. */
  readonly safe?: boolean | undefined
  /** Keep the settings already in the home's `config.json` and lay the dev config over them (`layDevConfig`). */
  readonly keepConfig?: boolean | undefined
}

/**
 * The dev session's server: the runtime's server profile (threads, runs, usage, decisions, models, agent loop, the demo
 * tool) on the transport, without the page. `dev.ts` puts Vite in front of it; a test that draws the page in its own
 * process (`test/fixtures/live-app.ts`) boots the same server, so both answer alike.
 */
export const startDevRuntime = Effect.fn('web dev runtime start')(function* (options: DevRuntimeOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = path.resolve(options.home)
  const token = options.token ?? `dev-${WallClock.randomId()}`
  const project = options.project === undefined ? null : path.resolve(options.project)

  yield* fs.makeDirectory(home, { recursive: true })
  const configFile = path.join(home, 'config.json')
  const existing = (yield* fs.exists(configFile)) ? yield* fs.readFileString(configFile) : undefined
  if (existing !== undefined && options.keepConfig !== true && !existing.includes('secret:WEB_DEV_TOKEN'))
    return yield* new WebHomeRefused({
      file: configFile,
      hint: 'Pass a dev --home (for example apps/web/.runtime/home), or remove that config.json if it is disposable.',
    })
  // `NOTRECODE_WEB_ENABLE=members,…` turns built-ins that are off by default on for this session.
  const enable = yield* listOf('NOTRECODE_WEB_ENABLE')
  // `NOTRECODE_WEB_ALLOW_UNENFORCED_NETWORK=1`: a host whose network sandbox cannot run (the GitHub runner forbids
  // unprivileged user namespaces) still starts the isolated plugins these tests install.
  const allowUnenforcedNetwork = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_WEB_ALLOW_UNENFORCED_NETWORK'))) === '1'
  // Co-editing proofs open a second browser as another person: `NOTRECODE_WEB_SECOND_PARTICIPANT=<id>` with its token, and
  // `NOTRECODE_WEB_PRESENCE_HEARTBEAT` so both watchers are listed within a second.
  const secondParticipant = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_WEB_SECOND_PARTICIPANT')))
  const secondToken = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_WEB_SECOND_TOKEN')))
  const presenceHeartbeatMillis = Option.getOrUndefined(yield* Config.option(Config.Int('NOTRECODE_WEB_PRESENCE_HEARTBEAT')))
  // `NOTRECODE_WEB_WEBMCP_READS=1`: this session serves the page reads, so a test proves them against the real DOM.
  const webmcpReads = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_WEB_WEBMCP_READS'))) === '1'
  // `NOTRECODE_WEB_SETTINGS_OPENS_IN=overlay`: Settings opens as the dialog over the page instead of a tab.
  const settingsOpensIn = Option.getOrUndefined(yield* Config.option(Config.Literals(['tab', 'overlay'], 'NOTRECODE_WEB_SETTINGS_OPENS_IN')))
  // `NOTRECODE_WEB_SETUP_OPENS=never`: a fresh home's first visit stays on the shell instead of opening `?setup`.
  const setupOpens = Option.getOrUndefined(yield* Config.option(Config.Literals(['first-visit', 'never'], 'NOTRECODE_WEB_SETUP_OPENS')))
  // `NOTRECODE_WEB_OWNER=1`: the page speaks as the installation owner (a terminal, approvals), as on `notre serve` at this machine.
  const owner = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_WEB_OWNER'))) === '1'
  if ((secondParticipant === undefined) !== (secondToken === undefined))
    return yield* Effect.die('NOTRECODE_WEB_SECOND_PARTICIPANT and NOTRECODE_WEB_SECOND_TOKEN go together')
  const seed = options.keepConfig === true && existing !== undefined ? yield* Schema.decodeUnknownEffect(ConfigFileJson)(existing) : undefined
  yield* fs.writeFileString(
    configFile,
    `${JSON.stringify(
      layDevConfig({
        seed,
        dev: devConfig({
          serverPort: options.serverPort,
          host: options.host,
          reviewMode: options.reviewMode,
          enable,
          modelsAccounts: options.modelsAccounts,
          defaultModel: options.defaultModel,
          secondParticipant,
          presenceHeartbeatMillis,
          webmcpReads,
          allowUnenforcedNetwork,
          settingsOpensIn,
          setupOpens,
          owner,
        }),
      }),
      null,
      2,
    )}\n`,
  )
  // `--safe`, or `NOTRECODE_SAFE` in the shell: the runtime's own safe boot, so the dev host composes the same way `notre
  // --safe` does (profiles.ts reads the variable out of this provider).
  const envSafe = Option.getOrElse(yield* Config.option(Config.String('NOTRECODE_SAFE')), () => '') !== ''
  const safe = options.safe === true || envSafe
  // `loadConfig` and `layerEnvSecrets` read the Effect ConfigProvider: these values take precedence over the environment.
  const environment = new Map<string, string>([
    ['NOTRECODE_HOME', home],
    ['NOTRECODE_SECRET_WEB_DEV_TOKEN', token],
  ])
  if (safe) environment.set('NOTRECODE_SAFE', '1')
  if (secondToken !== undefined) environment.set('NOTRECODE_SECRET_WEB_SECOND_TOKEN', secondToken)
  if (owner) environment.set(`NOTRECODE_SECRET_${OwnerTokens.alias}`, `owner-${WallClock.randomId()}`)
  if (options.profile !== undefined) environment.set('NOTRECODE_PROFILE', options.profile)
  const devEnvironment = ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord(Object.fromEntries(environment)), { asPrimary: true })
  const scripted = yield* loadScriptedTurns
  // Safe mode is the recovery boot: the builtins stay (they are this command's own capabilities), the plugin files go.
  const extraPlugins = safe ? [] : yield* devPlugins
  if (safe) yield* Console.error(safeModeNotice)

  // A plugin file under a plugin directory imports notrecode's packages through shims that read this process's copies, as
  // under `notre serve` (`apps/cli/src/start.ts`): without it the dev kernel refuses every plugin file that imports one.
  const { registerPluginApiModules } = yield* Effect.promise(() => import('@notrecode/runtime/plugin-api-registry'))
  registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

  // Built on the dev session's scope: the kernel, its storage and the transport live until the session ends.
  const runtimeContext = yield* Layer.build(
    server({
      project,
      builtins: webBuiltins({ scriptedTurns: scripted, project, offlineModel: yield* offlineModelFlag }),
      plugins: [demoToolsPlugin, ...extraPlugins],
    }).pipe(Layer.provide(devEnvironment)),
  )
  const runtime = Context.get(runtimeContext, Runtime)
  const wsUrl = Option.getOrThrow(runtime.server).wsUrl
  const info = yield* withLocalParticipant({ participant: devParticipant, project })(runtime.info)
  yield* Effect.logInfo('kernel ready', {
    account: info.profile,
    home: info.home,
    sqlite: info.sqlite,
    server: wsUrl,
    scripted: scripted !== undefined,
  })

  const second = secondParticipant === undefined || secondToken === undefined ? undefined : { participant: secondParticipant, token: secondToken }

  return { wsUrl, token, second, home, project, scripted: scripted !== undefined, safe, runtimeContext }
})
