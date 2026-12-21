import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Account } from '@notrecode/models'
import { testOwnerLoss } from '@notrecode/host'
import { OwnerTokens, Runtime, server, withLocalParticipant } from '@notrecode/runtime'
import { Config, ConfigProvider, Console, Context, Effect, FileSystem, Layer, Option, Path, Schema, Stdio } from 'effect'
import { Command, Flag } from 'effect/cli'
import { createServer, loadEnv } from 'vite'
import { demoToolsPlugin } from './server/demo-tool.ts'
import { offlineModelFlag } from '@notrecode/runtime/scripted'
import { webBuiltins } from './server/profile.ts'
import { loadScriptedTurns } from './server/scripted.ts'
import { webViteConfig } from './vite-config.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const packageDirectory = `${import.meta.dirname}/..`

/** The kernel operations the browser needs besides the runtime's client allowlist. */
export const webExpose: ReadonlyArray<string> = [
  '@default',
  // The local dev UI is the owner's: it manages plugins.
  '@admin',
  // The composer, the picker and the palette: agent turns, agents and models, thread search, the tool list.
  '@ui',
  // Every exposed operation is a palette action, so the server serves each one `tools.list` offers.
  '@tools',
  // Settings > General: the registry, provenance, writes, export and import.
  'config.schema',
  'config.get',
  'config.set',
  'config.unset',
  'config.undo',
  'config.history',
  'config.revert',
  'config.diff',
  'config.search',
  'config.export',
  'config.import',
  'config.changes',
]

/** A home that already holds someone else's configuration is refused, not overwritten. */
export class WebHomeRefused extends Schema.TaggedError<WebHomeRefused>()('WebHomeRefused', {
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

/**
 * Whether `listen` opens the app in the default browser: yes when a person started the server in a terminal, never from
 * a script or test (stdout is a pipe there). `NOTRECODE_OPEN=0` keeps it closed, `NOTRECODE_OPEN=1` opens it anyway.
 */
export const opensBrowser = Effect.gen(function* () {
  const wanted = yield* Config.option(Config.String('NOTRECODE_OPEN'))
  if (Option.isSome(wanted)) return wanted.value !== '0' && wanted.value !== 'false'
  const ci = yield* Config.option(Config.String('CI'))

  return (yield* (yield* Stdio.Stdio).stdoutIsTerminal) && Option.isNone(ci)
})

/** The installation's local identity: boot recovery and any in-process call stamp this participant. */
const devParticipant = { id: 'web-dev', kind: 'human' } as const

type Json = typeof Schema.Json.Type

const isJsonObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * `--keep-config`: the settings already in the home (`notre config set` wrote them, validated) under this session's dev
 * config. Objects merge key by key; anywhere both set a value the dev config wins, so a seed never unseals the home.
 */
export const layDevConfig = (options: { readonly seed: Json | undefined; readonly dev: Json }): Json => {
  if (!isJsonObject(options.seed) || !isJsonObject(options.dev)) return options.dev
  const seed = options.seed
  const dev = options.dev
  const keys = [...new Set([...Object.keys(seed), ...Object.keys(dev)])]
  return Object.fromEntries(keys.map(key => [key, key in dev ? layDevConfig({ seed: seed[key], dev: dev[key] ?? null }) : (seed[key] ?? null)]))
}

const ConfigFileJson = Schema.fromJsonString(Schema.Json)

/** One builtin plugin's settings in the dev config file: switched on, and its own config where a flag sets it. */
type DevBuiltinSettings = {
  readonly enabled?: boolean
  readonly config?: Json
}

export const devConfig = (options: {
  readonly serverPort: number
  /** The address the transport binds; default loopback. */
  readonly host?: string | undefined
  readonly reviewMode: string | undefined
  readonly enable: ReadonlyArray<string>
  readonly modelsAccounts: ReadonlyArray<Account> | undefined
  readonly defaultModel: string | undefined
  /** A second browser participant for co-editing proofs: its own server token, never the local identity. */
  readonly secondParticipant?: string | undefined
  /** `presence.heartbeatMillis`: a test wants two watchers listed within a second instead of ten. */
  readonly presenceHeartbeatMillis?: number | undefined
  /** `plugins.builtin.webmcp.config.reads`: a test proves the page reads (`page.visibleErrors`, `page.accessibilitySnapshot`). */
  readonly webmcpReads?: boolean | undefined
  /** `NOTRECODE_WEB_ALLOW_UNENFORCED_NETWORK=1`: isolated plugins keep the network, for tests on a host whose sandbox cannot run. */
  readonly allowUnenforcedNetwork?: boolean | undefined
  /** `web.settingsOpensIn`: the browser suites written against the Settings dialog keep it (`overlay`). */
  readonly settingsOpensIn?: string | undefined
  /** `web.setupOpens`: the browser suites written against a fresh home's shell keep it from opening `?setup` (`never`). */
  readonly setupOpens?: string | undefined
  /** `NOTRECODE_WEB_OWNER=1`: the page holds the owner's authority, as `notre serve` on loopback gives it (owner-only views). */
  readonly owner?: boolean | undefined
}) => {
  const builtin: Record<string, DevBuiltinSettings> = Object.fromEntries(options.enable.map(id => [id, { enabled: true }]))
  // `NOTRECODE_WEB_ENABLE=federation`: a `publicUrl` stands in for the fixed address federation wants (the dev transport
  // binds port 0; no peer dials it). `fleet` hosts a coordinator on a free loopback port by default.
  if (options.enable.includes('federation')) builtin.federation = { enabled: true, config: { publicUrl: 'http://127.0.0.1:7340' } }
  // Presence is off in the shipped profile: a heartbeat is only read by an on presence, so asking for one turns it on.
  if (options.presenceHeartbeatMillis !== undefined) builtin.presence = { enabled: true, config: { heartbeatMillis: options.presenceHeartbeatMillis } }
  if (options.reviewMode !== undefined) builtin.reviews = { config: { mode: options.reviewMode } }
  if (options.modelsAccounts !== undefined) builtin.models = { config: { accounts: options.modelsAccounts } }
  if (options.webmcpReads === true) builtin.webmcp = { config: { reads: true } }
  if (options.defaultModel !== undefined) builtin['agent-loop'] = { config: { modelRoute: { model: options.defaultModel, account: null, effort: null } } }
  const web: Record<string, string> = {}
  if (options.settingsOpensIn !== undefined) web.settingsOpensIn = options.settingsOpensIn
  if (options.setupOpens !== undefined) web.setupOpens = options.setupOpens
  if (Object.keys(web).length > 0) builtin.web = { config: web }
  // A dev or test home is scratch (golden rule 18): the owner's DSH keys stay unread, and their names off its screenshots.
  builtin['ai-accounts'] = { ...builtin['ai-accounts'], config: { dshCredentials: false } }
  const plugins =
    options.allowUnenforcedNetwork === true
      ? { load: 'watch' as const, builtin, isolationNetwork: { allowUnenforced: true } }
      : { load: 'watch' as const, builtin }
  return {
    participant: { ...devParticipant },
    plugins,
    server: {
      host: options.host ?? '127.0.0.1',
      port: options.serverPort,
      tokens: [
        // The owner's credential row `notre serve` mints: its participant is the dev page's, so that page is the owner.
        ...(options.owner === true ? [{ token: OwnerTokens.reference, participant: { ...devParticipant } }] : []),
        { token: 'secret:WEB_DEV_TOKEN', participant: { ...devParticipant } },
        ...(options.secondParticipant === undefined
          ? []
          : [{ token: 'secret:WEB_SECOND_TOKEN', participant: { id: options.secondParticipant, kind: 'human' as const } }]),
      ],
      expose: [...webExpose],
    },
    approvals: { mode: 'ask' },
  }
}

export interface DevOptions {
  /** The Vite port. 0 picks a free one. */
  readonly port: number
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
 * One dev session: the runtime's server profile (threads, runs, usage, decisions, models, agent loop, the demo tool)
 * on the transport, and Vite for the Effect UI page. The page reads the transport URL and its token from injected meta
 * tags and connects directly: a Vite proxy logs a reset on every live reload and adds a hop.
 *
 * The installation lives under `.runtime/home` unless `--home` says otherwise, so the dev app never touches a real
 * notrecode home. Its config is written on every start: a fresh generated token by default, a free server port, the
 * browser operations exposed.
 */
export const startDev = Effect.fn('web dev start')(function* (options: DevOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(packageDirectory)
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

  const open = yield* opensBrowser
  // Vite's own environment read, so the islands' devtools flag reaches the config without this entry touching the process
  // global: `loadEnv` merges the `NOTRECODE_*` variables of the shell with the root's `.env` files.
  const shared = webViteConfig({ root, env: loadEnv('development', root, 'NOTRECODE_') })
  const startVite = Effect.acquireRelease(
    Effect.promise(() =>
      createServer({
        ...shared,
        plugins: [
          ...(shared.plugins ?? []),
          {
            name: 'notrecode-dev-boot',
            // `?as=<participant>` opens the page as the configured second participant: a co-editing proof uses one browser
            // per person against one kernel, without a login flow in the dev entry.
            transformIndexHtml: async (_html, ctx) => {
              const requested = ctx.originalUrl === undefined ? '' : (new URL(ctx.originalUrl, 'http://dev').searchParams.get('as') ?? '')
              const pageToken = secondParticipant !== undefined && secondToken !== undefined && requested === secondParticipant ? secondToken : token
              return [
                { tag: 'meta', attrs: { name: 'notrecode-ws', content: wsUrl }, injectTo: 'head' },
                { tag: 'meta', attrs: { name: 'notrecode-server', content: wsUrl.replace(/^ws/, 'http') }, injectTo: 'head' },
                { tag: 'meta', attrs: { name: 'notrecode-token', content: pageToken }, injectTo: 'head' },
              ]
            },
          },
        ],
        server: {
          ...shared.server,
          host: options.host ?? '127.0.0.1',
          port: options.port,
          strictPort: options.port !== 0,
          open,
          warmup: { clientFiles: ['./src/web/entry.ts'] },
          // A plugin frame's document is the server's (`/ui/frame/<plugin>/<file>`, web-app's route) at the page's own
          // origin, as `notre serve` serves it: without this Vite answers the app's index and the frame draws nothing.
          proxy: { '/ui/frame/': wsUrl.replace(/^ws/u, 'http') },
        },
      }).then(created => created.listen()),
    ),
    created => Effect.promise(() => created.close()),
  )

  const vite = yield* startVite

  const address = vite.httpServer?.address()
  const port = address !== null && typeof address === 'object' ? address.port : options.port
  return { url: `http://${options.host ?? '127.0.0.1'}:${port}`, wsUrl, home, project, scripted: scripted !== undefined, safe }
})

const dev = Command.make(
  'dev',
  {
    port: Flag.Int('port').pipe(Flag.withDefault(5173)),
    'server-port': Flag.Int('server-port').pipe(Flag.withDefault(0)),
    host: Flag.String('host').pipe(Flag.withDefault('127.0.0.1')),
    home: Flag.String('home').pipe(Flag.withDefault(`${packageDirectory}/.runtime/home`)),
    project: Flag.String('project').pipe(Flag.optional),
    token: Flag.String('token').pipe(Flag.optional),
    'review-mode': Flag.String('review-mode').pipe(Flag.optional),
    'models-accounts': Flag.String('models-accounts').pipe(Flag.optional),
    'default-model': Flag.String('default-model').pipe(Flag.optional),
    profile: Flag.String('profile').pipe(Flag.optional),
    safe: Flag.Boolean('safe').pipe(Flag.withDefault(false)),
    'keep-config': Flag.Boolean('keep-config').pipe(Flag.withDefault(false)),
  },
  flags =>
    Effect.gen(function* () {
      // A dev server a test spawned stops when that test run is gone, even when the run was killed before its finalizers.
      const ownerLoss = yield* testOwnerLoss
      const serving = Effect.gen(function* () {
        const accountsText = Option.getOrUndefined(flags['models-accounts'])
        const modelsAccounts =
          accountsText === undefined ? undefined : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Account)))(accountsText)
        const started = yield* startDev({
          port: flags.port,
          serverPort: flags['server-port'],
          host: flags.host,
          home: flags.home,
          project: Option.getOrUndefined(flags.project),
          token: Option.getOrUndefined(flags.token),
          reviewMode: Option.getOrUndefined(flags['review-mode']),
          modelsAccounts,
          defaultModel: Option.getOrUndefined(flags['default-model']),
          profile: Option.getOrUndefined(flags.profile),
          safe: flags.safe,
          keepConfig: flags['keep-config'],
        })
        yield* Console.log(`READY ${JSON.stringify({ url: started.url, wsUrl: started.wsUrl, home: started.home, safe: started.safe })}`)
        return yield* Effect.never
      }).pipe(Effect.scoped)
      return yield* Option.match(ownerLoss, { onNone: () => serving, onSome: loss => Effect.raceFirst(serving, loss) })
    }),
)

if (import.meta.main) {
  Command.run(dev, { version: '0.0.0' }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
}
