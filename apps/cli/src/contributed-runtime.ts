import {
  Caller,
  type CliFailure,
  type CallerShape,
  type CliCommand,
  type CliInput,
  CliHost,
  CliInstallation,
  type CliInstallationShape,
  CliKernel,
  type CliKernelShape,
  type CliPlugin,
  Confirm,
  failure,
  LiveServe,
  type ServeConnection,
  Server,
  type ServerShape,
  type ServerTarget,
} from '@notrecode/cli-plugin'
import { TuiLoopHost } from '@notrecode/cli-plugin/tui'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { OwnerAuthorities, Runtime, type RuntimeServices, Secrets } from '@notrecode/runtime'
import type { NotrecodeConfig } from '@notrecode/runtime/config'
import { ConfigProvider, Effect, FileSystem, Option, Path, Redacted, Schema, Scope, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { type Capability, capabilities } from './capabilities.ts'
import { makeCliHost } from './cli-host.ts'
import { callerOf, withCaller } from './caller.ts'
import { confirm } from './confirm.ts'
import { diskConfig } from './disk-config.ts'
import { cliErrors } from './errors.ts'
import { interruptLine } from './interrupt-line.ts'
import { exposedManifest } from './exposed/manifest.ts'
import { exposedPlan } from './exposed/plan.ts'
import { type OffPlugin, offPluginFailure } from './off-plugin.ts'
import { projectPath } from './project.ts'
import { onServer } from './on-server.ts'
import { serverTarget, thinServerTarget } from './remote.ts'
import { served, type ServedAddress } from './served.ts'
import { invokeServer, type ServerTarget as ServeTarget } from './server-call.ts'
import { tuiReplayHost } from './tui-replay-host.ts'
import type { RemoteTarget } from './remote-flags.ts'
import { type CliEnvironment, type CliRequirements, withCliRuntime, withCoreRuntime } from './runtime.ts'
import type { CliServices } from './shared-runtime.ts'

const isCapability = (name: string): name is Capability => capabilities.some(capability => capability === name)

/**
 * A contribution types the plugins it boots without the runtime's service list (`CliPlugin`, so `@notrecode/cli-plugin` never
 * depends on `@notrecode/runtime`); the CLI is the side that provides those services, so it is the side that names them.
 */
const bootedPlugins = (plugins: ReadonlyArray<CliPlugin>): ReadonlyArray<Plugin<RuntimeServices>> => {
  // SAFETY: `CliPlugin` is `Plugin<never>`, whose `setup` requires nothing the runtime does not already hold: every service
  // a contributed plugin asks for comes from the profile the CLI boots it in, which is exactly `RuntimeServices`.
  return plugins as ReadonlyArray<Plugin<RuntimeServices>>
}

/** What the profile this command boots takes from it: the capability list stays the manifest row's, not the module's. */
interface BootOptions {
  capabilities?: ReadonlyArray<Capability>
  plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  pluginLoad?: 'watch' | 'once' | 'off' | 'config'
  recoverRuns?: false
  drivesRuns?: true
}

/**
 * The installation's running `notre serve`, for a command that declared `remote.url`: the address the CLI's own
 * `--remote-url` or `--server` named, or the one `server.host:server.port` gives, with that server's token resolved here
 * and never sent anywhere else. It is the same resolution and the same wire errors a hand-written command had when it
 * called `invokeServer` itself. The contribution's target is the default, so `server.invoke(operation, input)` reaches
 * the server its own flags named without the module naming one: a command declares no address flag of its own.
 */
const serverService = Effect.fn('server service')(function* (target: RemoteTarget) {
  const runtime = yield* Runtime
  const secrets = yield* Secrets
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const named: ServerTarget = target._tag === 'Remote' ? { url: target.url, server: target.server } : {}
  return {
    invoke: (operation, input, at = named) =>
      serverTarget({ ...at, config: runtime.config }).pipe(
        Effect.provideService(Secrets, secrets),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.flatMap(server => invokeServer(server, operation, input)),
      ),
  } satisfies ServerShape
})

/**
 * The same service for a command bound to its server, which has nothing to run here: `onServer` reads the address and the
 * token from the files on disk and boots a runtime only for a token a backend store keeps. Booting one first cost every
 * `notre fleet workers` 5.5 s for an answer the server gave in 25 ms (2026-12-25): it started the configured MCP servers
 * and compared the landing queue's branches with main, and the process ended only after both. The address is resolved
 * inside the call, so a command still words its own hint when there is none.
 */
const boundServer = Effect.fn('bound server')(function* (target: RemoteTarget) {
  const context = yield* Effect.context<CliRequirements>()
  const named: ServerTarget = target._tag === 'Remote' ? { url: target.url, server: target.server } : {}

  return {
    invoke: (operation, input, at = named) =>
      onServer({ _tag: 'Remote', url: at.url, server: at.server }, server => invokeServer(server, operation, input)).pipe(Effect.provideContext(context)),
  } satisfies ServerShape
})

/** What a command that boots nothing gets where it asks for a kernel: it declared it needs none, so reaching one is its bug. */
const noProfile = () =>
  failure(
    'this command boots no profile',
    'Report it: the command declared `boot: none` in its `prepare`, or `remote.url` in its manifest, and then reached for a kernel. Drop the declaration, or stop calling.',
    'operation_failed',
  )

/** A `Caller` no booted command reads: reaching it means a command that boots nothing asked for a kernel anyway. */
const bootlessCaller: CallerShape = {
  remote: false,
  invoke: () => Effect.fail(noProfile()),
  invokeTyped: () => Effect.fail(noProfile()),
  invokeEncoded: () => Effect.fail(noProfile()),
  stream: () => Stream.fail(noProfile()),
  streamEncoded: () => Stream.fail(noProfile()),
}

/** The `Server` a bootless command gets: the same answer, because it resolved no address and holds no token. */
const bootlessServer: ServerShape = { invoke: () => Effect.fail(noProfile()) }

/**
 * What a contributed command reads about the installation it booted: its home, and the CLI's own command manifest. A
 * remote change leaves this installation's manifest alone — the server's own follows there, from the generation it just
 * applied — so only a local success rewrites it, exactly where the hand-written `managedRemoteChange` did. The services
 * the two effects need (the kernel whose generation owns the manifest, the platform it is written through) are captured
 * here, so a command calls them without declaring a service of its own.
 */
const installationHere = Effect.fn('installation here')(function* (options: { readonly remote: boolean }) {
  const runtime = yield* Runtime
  const context = yield* Effect.context<CliEnvironment>()

  return {
    home: runtime.config.home,
    refreshManifest: (options.remote
      ? Effect.void
      : Effect.flatMap(Kernel, kernel =>
          exposedManifest
            .refresh(kernel)
            .pipe(Effect.catchCause(cause => Effect.logDebug('the CLI command manifest was not rewritten; the next command rebuilds it', cause))),
        )
    ).pipe(Effect.provideContext(context)),
    manifestDiagnostics: (ids: ReadonlyArray<string>) =>
      Effect.flatMap(Kernel, kernel =>
        exposedManifest.write(kernel).pipe(
          Effect.orElseSucceed(() => []),
          Effect.map(operations =>
            exposedPlan
              .dropped({ operations })
              .filter(each => ids.includes(each.operation))
              .map(each => `notre ${each.path} (${each.operation}${each.alias ? ', alias' : ''}) dropped: ${each.reason}; run it with ${each.fallback}`),
          ),
        ),
      ).pipe(Effect.provideContext(context)),
  } satisfies CliInstallationShape
})

/**
 * A command whose plugin this installation has off, run with nothing booted. Its own module answers in its own words
 * (the relay names `notre web sign-in` and the settings pairing needs), because every call it makes reaches a caller and a
 * server that serve none of the plugin's operations, the answer a full boot gave it. A command that only reaches such a
 * call, that dies on it, or that cannot run without its `prepare` gets the refusal naming `notre plugins enable`.
 */
export const runWhileOff = (options: {
  readonly command: CliCommand
  readonly input: CliInput
  readonly off: OffPlugin
}): Effect.Effect<void, CliFailure, CliRequirements> => {
  const refusal = Effect.fail(offPluginFailure(options.off))
  if (options.command.prepare !== undefined) return refusal
  const notServed = failure(
    `the ${options.off.id} plugin is off, so this installation serves none of its operations`,
    `Enable it: notre plugins enable ${options.off.id}.`,
    'not_found',
  )
  const caller: CallerShape = {
    remote: false,
    invoke: () => Effect.fail(notServed),
    invokeTyped: () => Effect.fail(notServed),
    invokeEncoded: () => Effect.fail(notServed),
    stream: () => Stream.fail(notServed),
    streamEncoded: () => Stream.fail(notServed),
  }
  const server: ServerShape = { invoke: () => Effect.fail(notServed) }
  return Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Effect.context<CliRequirements>()
      const scope = yield* Effect.scope
      return yield* options.command.run({ ...options.input, prepared: undefined }).pipe(
        Effect.mapError(cliErrors.renderError),
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(Caller, caller),
        Effect.provideService(Server, server),
        Effect.provideService(CliHost, makeCliHost(context)),
        Effect.provideService(CliKernel, undefined),
        Effect.provideService(Confirm, question => confirm(question).pipe(Effect.provideContext(context), Effect.mapError(cliErrors.renderError))),
      )
    }),
  ).pipe(
    Effect.catchIf(
      error => error.message === notServed.message,
      () => refusal,
    ),
    Effect.catchDefect(() => refusal),
  )
}

/**
 * This home's running `notre serve` and its owner token, for a `prepare` deciding whether that server does the command's
 * work. Only the address a live serve recorded counts, busy or not: the configured `server.host:server.port`
 * may be another installation's. Its record, not config.json, also says how it booted: the host it bound (`notre serve
 * --host` overrides the configured one, and decides whether the owner's token holds there) and whether it is a `--safe`
 * recovery boot.
 */
const liveServe = Effect.fn('live serve')(function* () {
  // A live serve that stayed busy past `server.busyWaitMs` (`timeout`), or that did not prove it is this home's
  // (`server_unproven`: an older build, or one being replaced), stops the command: a kernel booted beside it would be a
  // second writer on its database. Any other refusal is no serve.
  const target = yield* thinServerTarget({}).pipe(
    Effect.catchIf(
      error => error.code !== 'timeout' && error.code !== 'server_unproven',
      () => Effect.succeed(Option.none()),
    ),
  )
  if (Option.isNone(target)) return Option.none<ServeConnection>()
  const disk = yield* Effect.option(Effect.flatMap(projectPath, project => diskConfig({ project })))
  const record = Option.isNone(disk)
    ? Option.none<ServedAddress>()
    : Option.filter(yield* served.recorded(disk.value.home).pipe(Effect.orElseSucceed(() => Option.none<ServedAddress>())), found =>
        sameOrigin(found.url, target.value.url),
      )
  // The token the target carries is the first of `server.tokens`; it is the owner's when it names the participant the
  // minted owner credential names, on the bind the serve itself holds, where that credential holds (`OwnerAuthorities.of`).
  const owner = Option.exists(disk, found => {
    const host = Option.getOrUndefined(Option.map(record, address => address.explicitHost)) ?? found.config.server.host
    const authority = OwnerAuthorities.of({ ...found.config, server: { ...found.config.server, host } })
    return authority !== undefined && found.config.server.tokens[0]?.participant.id === authority.participantId
  })
  const safe = Option.exists(record, address => address.safe)
  const connection: ServeConnection = { url: target.value.url, token: Redacted.make(target.value.token), owner, safe }
  if (Option.isNone(disk)) return Option.some<ServeConnection>({ ...connection, differs: Effect.succeed("this folder's settings could not be read") })

  return Option.some<ServeConnection>({
    ...connection,
    differs: settingsDiffer(target.value, disk.value).pipe(Effect.provideContext(yield* Effect.context<FileSystem.FileSystem | Path.Path>())),
  })
})

/** Whether two URLs name one server, ignoring a trailing slash the record may carry. */
const sameOrigin = (a: string, b: string): boolean => a.replace(/\/$/u, '') === b.replace(/\/$/u, '')

/** A JSON document written with its keys sorted, so two files that say the same thing compare equal whatever their order. */
const canonical = (value: Schema.Json): string =>
  JSON.stringify(value, (_key, inner: Schema.Json) =>
    isJsonObject(inner)
      ? Object.fromEntries(
          Object.keys(inner)
            .toSorted((left, right) => left.localeCompare(right))
            .map(key => [key, inner[key]]),
        )
      : inner,
  )

/** Whether a JSON value is an object: the one shape whose keys `canonical` sorts. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** What `runtime.info` says about the folder a serve booted in: its `.notrecode/` and approval mode are what its turns run under. */
const ServeFolder = Schema.Struct({ project: Schema.NullOr(Schema.String) })

/**
 * The settings a turn runs under, from one folder's effective config: the approval mode, the user profile, the plugin
 * switches and configs a project's `.notrecode/config.json` may set, and the project's own plugin files when it has some.
 */
const turnSettings = Effect.fn('turn settings')(function* (config: NotrecodeConfig) {
  const fs = yield* FileSystem.FileSystem
  const files = config.plugins.sources.find(source => source.name === 'project')?.directory
  const hasFiles = files !== undefined && (yield* fs.exists(files).pipe(Effect.orElseSucceed(() => false)))

  return {
    approvals: config.approvals.mode,
    profile: config.profile?.name ?? null,
    plugins: JSON.stringify({ load: config.plugins.load, builtin: config.plugins.builtin, installed: config.plugins.installed }),
    files: hasFiles ? files : null,
  }
})

/**
 * Why a turn handed to the serve would run under other settings than this process boots with, or `undefined` when it
 * would not. The serve reads its own folder's `.notrecode/`, never the one a thread names, so a repository that asks
 * before every tool (`approvals.mode: ask` over an installation's `full-access`) had its tools run unasked once its turn
 * went there (M47 review): the two folders' configs are compared here, read from the same home and trust store.
 */
const settingsDiffer = Effect.fn('serve settings differ')(function* (
  target: ServeTarget,
  here: { readonly home: string; readonly config: NotrecodeConfig; readonly projectFile: Schema.Json },
) {
  const folder = yield* Effect.option(invokeServer(target, { id: 'runtime.info', output: ServeFolder }, {}))
  if (Option.isNone(folder)) return 'its runtime.info did not answer'
  const there = yield* Effect.option(diskConfig({ project: folder.value.project ?? here.home }))
  if (Option.isNone(there)) return `the settings of ${folder.value.project ?? here.home}, where it runs, could not be read`
  const mine = yield* turnSettings(here.config)
  const theirs = yield* turnSettings(there.value.config)

  if (mine.approvals !== theirs.approvals) return `approvals.mode is ${mine.approvals} here and ${theirs.approvals} on the serve`
  if (mine.profile !== theirs.profile) return `the profile is ${mine.profile ?? 'none'} here and ${theirs.profile ?? 'none'} on the serve`
  if (mine.plugins !== theirs.plugins) return "this folder's plugin settings differ from the serve's"
  if (mine.files !== theirs.files) return "this folder's plugin files are not the serve's"
  // Any other key a trusted `.notrecode/config.json` sets (agents, models, tools, budgets) is read where the turn runs.
  if (canonical(here.projectFile) !== canonical(there.value.projectFile)) return "this folder's trusted .notrecode/config.json is not the serve's"
  return undefined
})

/** Whether a live `notre serve` holds this home's lock, answering yet or not. */
const heldServe = Effect.flatMap(Effect.option(served.home), home => (Option.isSome(home) ? served.heldLive(home.value) : Effect.succeed(false))).pipe(
  Effect.orElseSucceed(() => false),
)

export const runContribution = (options: {
  readonly command: CliCommand
  readonly input: CliInput
  readonly target: RemoteTarget
  /** `remote.url`: the command's work is the named server's, so nothing boots here and it reaches no kernel. */
  readonly serverBound?: boolean
  readonly entry: { readonly plugin: string; readonly capabilities?: ReadonlyArray<string> }
}): Effect.Effect<void, CliFailure, CliRequirements> =>
  // The scope is the command's own: a `prepare` that acquires a directory for a session keeps it until `run` returns.
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Effect.context<CliRequirements>()
      const host = makeCliHost(context)
      // The command's own scope, provided to it: `prepare` keeps what it acquires here until `run` returns.
      const scope = yield* Effect.scope
      // Everything the command must do while no kernel exists yet: ask for consent, create the object its plugins guard,
      // point the boot at a throwaway home. What it returns is booted with and then handed back to `run`. A contribution
      // reports what went wrong in its own words; rendering it here is the one place that knows the CLI's failure shape,
      // exactly as a hand-written command's handler did.
      const prepared =
        options.command.prepare === undefined
          ? undefined
          : yield* options.command.prepare(options.input).pipe(
              Effect.mapError(cliErrors.renderError),
              Effect.provideService(Scope.Scope, scope),
              Effect.provideService(CliHost, host),
              Effect.provideService(LiveServe, {
                connection: liveServe().pipe(Effect.provideContext(context)),
                held: heldServe.pipe(Effect.provideContext(context)),
              }),
            )
      // A hand-off counts only when the user named no server: `--remote`, `--remote-url` and `--server` already say where.
      const handOff = options.target._tag === 'Local' && options.serverBound !== true ? prepared?.handOff : undefined
      // Ctrl-C on a handed command detaches from the turn instead of stopping it, and its first line says so.
      if (handOff !== undefined) yield* interruptLine.handOff
      const run = (services: {
        readonly caller: typeof Caller.Service
        readonly server: ServerShape
        readonly kernel: CliKernelShape | undefined
        readonly installation: CliInstallationShape | undefined
      }) => {
        const command = options.command.run({ ...options.input, prepared: handOff === undefined ? prepared?.value : handOff.value }).pipe(
          Effect.mapError(cliErrors.renderError),
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(Caller, services.caller),
          Effect.provideService(Server, services.server),
          Effect.provideService(CliHost, host),
          Effect.provideService(CliKernel, services.kernel),
          Effect.provideService(TuiLoopHost, tuiReplayHost),
          Effect.provideService(Confirm, question => confirm(question).pipe(Effect.provideContext(context), Effect.mapError(cliErrors.renderError))),
        )
        return services.installation === undefined ? command : command.pipe(Effect.provideService(CliInstallation, services.installation))
      }
      /**
       * A booted command's services: this process's or the server's caller, the installation's running `notre serve`, and —
       * when the profile booted here — the profile itself, which a command that serves a program on its own stdio reads
       * (`CliKernel`). A command told to run elsewhere gets none, and reading it says which flag to drop.
       */
      const booted = (caller: typeof Caller.Service, kernel: CliKernelShape | undefined) =>
        Effect.gen(function* () {
          const server = yield* serverService(options.target)
          return yield* run({ caller, server, kernel, installation: yield* installationHere({ remote: caller.remote }) })
        })
      /** This process's profile as a command reads it: its kernel, the project it resolved and the participant it calls as. */
      const kernelHere = (services: CliServices): CliKernelShape => ({
        kernel: services.kernel,
        project: services.project,
        participant: services.runtime.config.participant,
      })
      const wanted = options.entry.capabilities
      const boot: BootOptions = {}
      if (prepared?.plugins !== undefined) boot.plugins = bootedPlugins(prepared.plugins)
      if (prepared?.pluginLoad !== undefined) boot.pluginLoad = prepared.pluginLoad
      if (prepared?.recoverRuns !== undefined) boot.recoverRuns = prepared.recoverRuns
      if (prepared?.drivesRuns !== undefined) boot.drivesRuns = prepared.drivesRuns
      const start: Effect.Effect<void, CliFailure, CliRequirements> = Effect.gen(function* () {
        // A command that owns its own process (a worker daemon) boots nothing: no kernel, no storage, no recovery.
        if (prepared?.boot === 'none') return yield* run({ caller: bootlessCaller, server: bootlessServer, kernel: undefined, installation: undefined })
        if (wanted !== undefined && !wanted.every(isCapability))
          return yield* cliErrors.failure(
            `${options.entry.plugin} declares an unknown CLI capability`,
            'Update the plugin or run `notre plugins info` to inspect its requirements.',
          )
        if (wanted !== undefined) boot.capabilities = wanted
        // Handed to this home's live serve: its calls go there, with the token `LiveServe` found, and nothing boots here
        // but the core that resolves that token, so the work outlives this process.
        if (handOff !== undefined) return yield* withCaller({ _tag: 'Remote', url: handOff.url }, boot, caller => booted(caller, undefined))
        // A server-bound command makes no caller call at all: every call goes through `Server`, so nothing boots here.
        if (options.serverBound === true)
          return yield* run({ caller: bootlessCaller, server: yield* boundServer(options.target), kernel: undefined, installation: undefined })
        const local = options.target._tag === 'Local'
        // A row that names no capability boots the core profile, so it never imports a model provider, the tools or the
        // agent loop — unless it loads the installation's plugin files, which may extend any capability.
        if (local && wanted?.length === 0 && boot.pluginLoad !== 'config')
          return yield* withCoreRuntime(services => booted(callerOf(services.kernel), kernelHere(services)), {
            ...(boot.plugins === undefined ? {} : { plugins: boot.plugins }),
            ...(boot.pluginLoad === undefined ? {} : { pluginLoad: boot.pluginLoad }),
          })
        // A local boot is this process's own profile, so the command reaches its kernel; a remote one sends its calls to
        // the installation's `notre serve` and has no kernel of its own to hand out.
        if (local) return yield* withCliRuntime(services => booted(callerOf(services.kernel), kernelHere(services)), boot)
        return yield* withCaller(options.target, boot, caller => booted(caller, undefined))
      })
      // A throwaway installation (`notre get-help --join --temporary-home`) is read by the boot itself, so the override wraps it.
      return yield* prepared?.environment === undefined
        ? start
        : start.pipe(Effect.provide(ConfigProvider.layerAdd(ConfigProvider.fromUnknown(prepared.environment), { asPrimary: true })))
    }),
  )
