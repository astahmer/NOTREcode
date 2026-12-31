import { contribute } from '@notrecode/kernel/contribution'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { HeavyRuns, Host, testOwnerLoss, titleProcess } from '@notrecode/host'
import {
  ConfigStores,
  LocalSignIn,
  OwnerTokens,
  RestartFailures,
  notreCommandFor,
  OwnerAuthorities,
  Runtime,
  type RuntimeShape,
  runtimePaths,
  ServerBind,
  uiExposure,
} from '@notrecode/runtime'
import { readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import { SharedServerEnvironment } from '@notrecode/runtime-contracts/shared-server'
import { webSignIn, webOrigins, webRequestAccess } from '@notrecode/web-auth/contracts'
import { Array, Config, ConfigProvider, Deferred, Effect, Exit, Option, Path, PubSub, Ref, Schedule, Schema, type Scope, Stdio, Stream } from 'effect'
import { browserOpen, type BrowserOpener } from '../browser-open.ts'
import { cliErrors, type CliFailure } from '../errors.ts'
import { checkoutCommit } from '../checkout-commit.ts'
import { exposedManifest } from '../exposed/manifest.ts'
import { clockOf, loginLinkFor, loginLinkLine, type LoginLink } from '../login-link.ts'
import { heldRuns } from '../held-runs.ts'
import { Output, type OutputShape } from '../output.ts'
import { projectPath } from '../project.ts'
import { withCliRuntime, type CliRequirements } from '../runtime.ts'
import { hotEnabled } from '../serve-hot.ts'
import { served, type LiveServer, type ServedAddress } from '../served.ts'
import { ServeExit, type ServeExitArm } from '../serve-exit.ts'
import { type ServedSocket, serveHandoff } from '../serve-handoff.ts'
import { servingDecision } from '../serve-decision.ts'
import { servePriority } from '../serve-priority.ts'
import { dropTurn, holdStarter, takeHotSince, takeServeSocket, unattended } from '../serve-successor.ts'
import { serviceUnit } from '../serve-unit.ts'
import { buildKey, relationOf, type BuildRelation } from '../shared-server/build-id.ts'
import { takeFromOlderServers } from '../shared-server/handover.ts'
import { setupLink } from '../setup-link.ts'
import { CliSettings } from '../settings.ts'
import { whenStopped } from '../stop.ts'

export interface ServeOptions {
  readonly port: number | undefined
  /** `--host`: bind this address instead of `server.host`. */
  readonly host: string | undefined
  /** `setup` (from `notre setup --web`): announce the setup page (`?setup`) instead of the app, and open it from a terminal. */
  readonly page?: 'setup'
  /** `--restart`: replace the `notre serve` this home runs even when it is this build (a wedged server). */
  readonly restart?: boolean
  /** The hidden `--successor`: this process is the server a takeover started, so it takes the port over itself (`../serve-handoff.ts`). */
  readonly successor?: boolean
  /** `--open`: open the login link in the default browser once it is printed. */
  readonly open?: boolean
  /** The browser opener `--open` uses; a test injects one so it never opens the machine's browser. */
  readonly opener?: BrowserOpener
  /** `--hot` / `--no-hot`: a built-in plugin's source saved in this checkout reloads in this server. Default: a source checkout has it on (`hot-plugins.ts`). */
  readonly hot?: boolean | undefined
  /** `--pinned`: this process stays on the revision it started from (`../main.ts` fixed it before anything loaded), and its updates tell it what changed. */
  readonly pinned?: boolean | undefined
  /** `--allow-low-priority`: start or replace the server from a lowered shell all the same (`../serve-priority.ts`). */
  readonly allowLowPriority?: boolean
  /** `--profile`: the user profile this server boots with (`serve install` writes it into the unit). */
  readonly profile?: string | undefined
}

/** What `web.signIn` answers (its link, QR and warnings): minted by this server, or by the one already running (`./login-link.ts`). */

const ServerDocument = Schema.Struct({
  host: Schema.optionalKey(Schema.String),
  port: Schema.optionalKey(Schema.Int),
  lan: Schema.optionalKey(Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean), host: Schema.optionalKey(Schema.String) })),
  tokens: Schema.optionalKey(Schema.Array(Schema.Unknown)),
})

const PluginsDocument = Schema.Struct({
  builtin: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean) }))),
})

const InstallationHints = Schema.Struct({
  server: Schema.optionalKey(ServerDocument),
  participant: Schema.optionalKey(Schema.Unknown),
  plugins: Schema.optionalKey(PluginsDocument),
})

/** The `@ui` exposure the served page needs; this is the plugin's own wording, said here when no link is minted. */
const uiExposureHint = 'the served page needs "@ui" in server.expose: notre config set server.expose \'["@default","@ui"]\''

/**
 * Whether the link this command is about to print reaches the page's operations: `@ui` named in `server.expose`, or the
 * owner credential `notre serve` minted on a loopback or tailnet bind (its sessions carry the owner's groups).
 */
const uiServed = (runtime: RuntimeShape) =>
  runtime.config.server.expose.includes(uiExposure) || OwnerAuthorities.of(runtime.config)?.participantId === runtime.config.participant.id

/** `notre serve :7340` for a bound server: the port is what tells two of them apart in a process list. */
const serveTitle = (url: string) => {
  const port = new URL(url).port
  return port === '' ? 'notre serve' : `notre serve :${port}`
}

/**
 * The one-use login link, minted on demand (`notre web sign-in`). A terminal, and a loopback bind without one (a launcher, an
 * editor task), get the link itself: the owner token was minted here anyway. serve.log (a service unit, a successor), any
 * other pipe or log gets the address and the command instead: a code printed into a file is a credential in a file, and the page's own sign-in screen says so.
 */
const minted = Effect.fn('cli minted')(function* (kernel: KernelShape) {
  const out = yield* Output
  return yield* kernel.invoke(webSignIn, {}).pipe(
    Effect.map(Option.some<LoginLink>),
    // The built-in is off (`plugins.builtin.web-app.enabled: false`) or an older installation lacks it: nothing to announce.
    Effect.catchTag('ResolutionError', error => (error.kind === 'UnknownOperation' ? Effect.succeed(Option.none<LoginLink>()) : Effect.fail(error))),
    Effect.catchTag('WebFailure', failure => Effect.as(out.status(`web UI: no sign-in link: ${failure.message} ${failure.hint}`), Option.none<LoginLink>())),
  )
})

/** A bind only this machine reaches: printing its one-use link into a redirected stdout does not hand it to anyone else. */
const loopbackUrl = (url: string) => {
  const host = new URL(url).hostname.replace(/^\[|\]$/gu, '')
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1'
}

/**
 * The endpoints it bound, in the shape of whoever reads them: `--json` gets the object its help declares (`{url, wsUrl}`,
 * one line, because a server prints once and a reader following the output takes a record per line), a terminal gets both
 * endpoints named, and any other pipe keeps the bare URLs scripts already parse.
 */
const announceEndpoints = Effect.fn('announce endpoints')(function* (options: { readonly out: OutputShape; readonly url: string; readonly wsUrl: string }) {
  const settings = yield* CliSettings
  if (settings.json) return yield* options.out.line(JSON.stringify({ url: options.url, wsUrl: options.wsUrl }))
  const terminal = yield* (yield* Stdio.Stdio).stdoutIsTerminal
  if (!terminal) {
    yield* options.out.line(options.url)
    return yield* options.out.line(options.wsUrl)
  }
  yield* options.out.line(`http    ${options.url}`)
  yield* options.out.line(`ws      ${options.wsUrl}`)
})

/** The Wi-Fi origins a LAN bind the owner turned on answers at: what a phone on the same network opens. No credential. */
const lanOriginsOf = Effect.fn('serve lan origins')(function* (options: { readonly kernel: KernelShape; readonly runtime: RuntimeShape }) {
  if (!OwnerAuthorities.namedLan(options.runtime.config.server)) return []
  const answer = yield* options.kernel.invoke(webOrigins, {}).pipe(Effect.option)
  if (Option.isNone(answer)) return []

  return answer.value.origins.flatMap(entry => (entry.reach === 'lan' ? [entry.origin] : []))
})

/** A wildcard bind answers on every interface, but a printed `0.0.0.0` opens nowhere: name the first Wi-Fi origin instead. */
const reachableUrl = (options: { readonly url: string; readonly lanOrigins: ReadonlyArray<string> }) => {
  const [lan] = options.lanOrigins
  const bound = new URL(options.url)
  if (lan === undefined || !['0.0.0.0', '[::]'].includes(bound.hostname)) return options.url
  return options.url.replace(bound.host, new URL(lan).host)
}

/** The setup page's link, printed and opened from a terminal, in place of the app's: what `notre setup --web` serves. */
const announceSetup = Effect.fn('serve setup announce')(function* (options: {
  readonly out: OutputShape
  readonly link: string
  readonly open: boolean
  readonly opener: BrowserOpener
}) {
  const url = setupLink.url(options.link)
  const [first = '', ...rest] = setupLink.lines({ url, opened: yield* options.opener({ url, asked: options.open }), serving: true })
  yield* options.out.line(first)
  for (const line of rest) yield* options.out.status(line)
})

/** One-use link line (and its QR in a terminal), the way `notre web sign-in` renders it. */
const printLink = Effect.fn('serve link print')(function* (options: { readonly out: OutputShape; readonly link: LoginLink; readonly qr: boolean }) {
  if (options.qr) yield* options.out.line(options.link.qr)
  yield* options.out.line(loginLinkLine(options.link))
  for (const warning of options.link.warnings) yield* options.out.status(warning)
})

/** Prints the way in: a scannable link in a terminal (or a loopback bind), the address and the command everywhere else. */
const announce = Effect.fn('cli announce')(function* (options: {
  readonly kernel: KernelShape
  readonly runtime: RuntimeShape
  readonly url: string
  readonly out: OutputShape
  readonly page: 'app' | 'setup'
  readonly open: boolean
  readonly opener: BrowserOpener
  /** This process is a takeover's successor, whose stdout `serve-successor.ts` appends to serve.log. */
  readonly logged: boolean
}) {
  const settings = yield* CliSettings
  // Nobody signs in on this machine: the address is the way in, and there is no link to keep out of a log.
  if (LocalSignIn.off(options.runtime.config)) {
    if (options.page === 'setup') return yield* announceSetup({ out: options.out, link: options.url, open: options.open, opener: options.opener })
    yield* options.out.line(`web UI: ${options.url}  (this machine only; sign-in is off)`)
    if (options.open) yield* options.opener({ url: options.url, asked: true }).pipe(Effect.asVoid)
    return
  }
  const servedUi = uiServed(options.runtime)
  const shown = options.page === 'setup' ? setupLink.url(options.url) : options.url
  const terminal = yield* (yield* Stdio.Stdio).stdoutIsTerminal
  // A machine stream carries data, not a credential: no link, no QR, and the command that mints one as a diagnostic.
  // `--open` is a person asking for the browser, so it mints and opens one without printing it into the stream.
  if (settings.json && !options.open) {
    yield* options.out.status(`web UI: ${shown} — sign in with: notre web sign-in`)
    if (!servedUi) yield* options.out.status(uiExposureHint)
    return
  }
  // A service unit, the guard and a takeover's successor write stdout into serve.log: a file is no terminal, loopback or not.
  const intoLog = options.logged || (yield* unattended)
  if (!settings.json && !terminal && (intoLog || !loopbackUrl(options.url)) && !options.open) {
    yield* options.out.line(`web UI: ${shown} — sign in with: notre web sign-in`)
    if (!servedUi) yield* options.out.status(uiExposureHint)
    return
  }
  const link = yield* minted(options.kernel)
  if (Option.isNone(link)) {
    if (!servedUi) yield* options.out.status(uiExposureHint)
    if (options.page === 'setup') yield* announceSetup({ ...options, link: options.url })
    if (options.open) yield* options.opener({ url: shown, asked: true }).pipe(Effect.asVoid)
    return
  }
  if (options.page === 'setup') {
    for (const warning of link.value.warnings) yield* options.out.status(warning)
    return yield* announceSetup({ ...options, link: link.value.link })
  }
  if (!settings.json) yield* printLink({ out: options.out, link: link.value, qr: terminal })
  if (options.open) yield* options.opener({ url: link.value.link, asked: true }).pipe(Effect.asVoid)
})

/**
 * One stdout line per access request: a headless server's owner reads its log (journald, launchd), not an inbox, and the
 * line names the match code and the exact command, with NOTRECODE_HOME for a non-default home (the page itself never shows
 * the path). Never the browser's request id, which is that browser's secret.
 */
const accessRequestAnnouncer = (options: { readonly out: OutputShape; readonly notreCommand: string }) =>
  definePlugin({
    id: 'serve-access-announcer',
    version: '0.1.0',
    setup: Effect.succeed([
      whenLoaded(
        contribute(webRequestAccess).observe({
          name: 'announce',
          tap: event =>
            event._tag === 'Succeeded'
              ? options.out.line(
                  `access request from ${event.input.name ?? 'a visitor'} at ${event.input.address ?? 'an unknown address'}, match ${event.output.matchCode} (expires ${clockOf(event.output.expiresAt)}): approve with \`${options.notreCommand} approve ${event.output.matchCode}\``,
                )
              : Effect.void,
        }),
      ),
    ]),
  })

/**
 * The way out of a refused bind, in the order a person runs it: loopback and `notre setup` first (they need no decision),
 * then the explicit credential path for someone who does mean to serve the LAN address — a `secret:` reference, so the
 * token never lands in config — and last the less privileged route, where a fleet worker is enrolled by the coordinator
 * and this machine keeps binding loopback. The README heading holds the same commands with the caveat a hint line is too
 * short for: a bearer token over `http://` on an untrusted network is readable there.
 */
const refusedPublicBind = (host: string) =>
  'Run `notre serve --host 127.0.0.1` to mint an owner token and serve this machine only, or `notre setup` for the guided setup. ' +
  `To bind ${host} on purpose: \`notre secrets set LAN_SERVE_TOKEN\`, then \`notre config set server.tokens\` with one entry naming ` +
  '`secret:LAN_SERVE_TOKEN` (an empty list only), then `notre serve --host <LAN-address>`. ' +
  'Enrolling a fleet worker needs none of that: keep `notre serve --host 127.0.0.1`, point `fleet.listen` at this address, then `notre fleet enroll`. ' +
  'The same steps, and what the token then travels over: apps/cli/README.md#serving-on-a-lan-or-a-tailnet.'

/**
 * Before any runtime boots: `notre serve` on loopback or the tailnet with no `server.tokens` mints the owner token itself
 * (stored as a secret in the home, never printed), so the command works from instinct. A public bind with no tokens still
 * refuses, and names the copyable credential path instead of asking anyone to hand-edit JSON. Returns the address to bind.
 */
export const prepareServe = (
  options: ServeOptions,
): Effect.Effect<{ readonly host: string; readonly explicitHost: string | undefined; readonly home: string }, CliFailure, CliRequirements> =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const paths = yield* runtimePaths({ project: null })
    const store = yield* ConfigStores.file({ home: paths.home })
    const document = Option.getOrElse(yield* store.read({ scope: 'installation' }), () => ({}))
    const hints: Schema.Schema.Type<typeof InstallationHints> = Option.getOrElse(Schema.decodeUnknownOption(InstallationHints)(document), () => ({}))
    // A successor's `--host` is a word its predecessor forwarded, and an older build forwarded its own bind every time: the
    // predecessor's record says whether a person gave one.
    const explicitHost =
      options.successor === true
        ? Option.getOrUndefined(Option.flatMap(yield* served.recorded(paths.home), record => Option.fromUndefinedOr(record.explicitHost)))
        : options.host
    const host = explicitHost ?? ServerBind.host(hints.server)
    const offRefusal = LocalSignIn.off({ plugins: { builtin: hints.plugins?.builtin ?? {} } }) ? LocalSignIn.remoteBindRefusal(host) : undefined
    if (offRefusal !== undefined) return yield* cliErrors.failure(offRefusal.problem, offRefusal.hint, 'config_invalid')
    if (Array.isReadonlyArrayNonEmpty(hints.server?.tokens ?? [])) return { host, explicitHost, home: paths.home }
    if (!OwnerTokens.isConnectableHost(host))
      return yield* cliErrors.failure(
        `server.tokens is empty and ${host} is neither loopback nor a tailnet address, so nobody could connect`,
        refusedPublicBind(host),
        'config_invalid',
      )
    const out = yield* Output
    const ensured = yield* OwnerTokens.ensure({ home: paths.home, participant: OwnerTokens.participantOf(document) })
    if (ensured.minted)
      yield* out.status(
        `server: minted ${ensured.token} for ${ensured.participant.id} (stored in ${path.join(paths.home, 'secrets')}, mode 0600; never printed)`,
      )

    return { host, explicitHost, home: paths.home }
  }).pipe(Effect.mapError(cliErrors.renderError))

/**
 * The variable a bundle proof sets on the `notre serve` it launches: the private stdin pipe that launcher keeps is the
 * server's owner, and EOF on it is the end of the server (`apps/web/test/served-app.ts`). Internal and opt-in; no
 * installation, profile or shared server sets it.
 */
const ownerPipeVariable = 'NOTRECODE_TEST_OWNER_PIPE'

/** The `NOTRECODE_HOME` this process was given explicitly, or none when a command would fall back to `$HOME/.notrecode`. */
const explicitHome = Config.option(Config.String('NOTRECODE_HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))

/**
 * The owner loss a launched scratch server waits for, or `None` for every ordinary `notre serve`.
 *
 * A test that dies must take its server with it. `ignore`d stdin left nothing in the server to notice that, so an
 * orphaned child kept its port and its home's claim until something swept `notre serve :<port>` by title and age — a guess
 * at ownership, and the wrong one when the pid it guesses belongs to someone else. With `NOTRECODE_TEST_OWNER_PIPE=1` the
 * launcher hands the server a private stdin pipe and keeps the writer: closing it, or dying, is EOF, and EOF completes
 * this effect. The caller races it against the whole boot-and-serve scope, so the listener closes and the claim is
 * released by the same finalizers a stop signal runs, and no pid is ever signalled from here.
 *
 * Two launchers this mode must refuse before anything is claimed: one whose stdin is a terminal (nothing pipes into it,
 * so the server would outlive everyone) and one that names no `NOTRECODE_HOME` (the pipe would own a real installation).
 */
const ownerPipeLoss: Effect.Effect<Option.Option<Effect.Effect<void>>, CliFailure, Stdio.Stdio> = Effect.gen(function* () {
  const enabled = yield* Config.option(Config.String(ownerPipeVariable)).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  if (Option.getOrNull(enabled) !== '1') return Option.none<Effect.Effect<void>>()
  const stdio = yield* Stdio.Stdio
  if (yield* stdio.stdinIsTerminal)
    return yield* cliErrors.failure(
      `${ownerPipeVariable}=1 reads its owner from a stdin pipe, and stdin is a terminal here`,
      `Unset ${ownerPipeVariable} to serve until you stop it, or launch this server from the test that owns it with stdin piped.`,
      'config_invalid',
    )
  if (Option.getOrElse(yield* explicitHome, () => '').trim() === '')
    return yield* cliErrors.failure(
      `${ownerPipeVariable}=1 needs NOTRECODE_HOME set to the scratch home it serves`,
      `Set NOTRECODE_HOME to the test's own folder, so a pipe that closes can never stop the installation at $HOME/.notrecode.`,
      'config_invalid',
    )

  // EOF ends the stream; a read that fails means no more terms can arrive on this pipe, which is the same news.
  return Option.some(
    stdio.stdin.pipe(
      Stream.runDrain,
      Effect.catchCause(() => Effect.void),
    ),
  )
})

/** `--port`/`--host` a second `notre serve` was given while one serves: one server per home, so they took no effect. */
const ignoredFlags = (options: { readonly live: LiveServer; readonly port: number | undefined; readonly host: string | undefined }) => {
  const address = new URL(options.live.url)
  const sameHost = address.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
  return [
    ...(options.port !== undefined && options.port !== 0 && String(options.port) !== address.port ? ['--port'] : []),
    ...(options.host !== undefined && options.host.toLowerCase() !== sameHost ? ['--host'] : []),
  ]
}

/**
 * The web UI on disk built from other source than this server runs (owner 2026-12-14: the checkout moved, the server
 * restarted, the page did not get rebuilt): every page it serves speaks the old contracts, so a send says "was not sent:
 * the server was updated" and a reload brings the same page back. Said once at boot, with the rebuild; nothing when
 * either commit is unknown (no Git, an embedded build).
 */
const staleWebBuild = Effect.fn('serve web build stamp')(
  function* (options: { readonly out: OutputShape; readonly version: string | undefined }) {
    const commit = /\(source ([\da-f]+)\)/u.exec(options.version ?? '')?.[1]
    if (commit === undefined) return
    const assets = yield* Effect.promise(() => import('@notrecode/host/web-build-commit'))
    const built = yield* assets.webBuildCommit
    if (Option.isNone(built) || built.value.startsWith(commit) || commit.startsWith(built.value)) return
    yield* options.out.status(
      `the web UI this server serves was built from ${built.value.slice(0, 12)}, but the server runs ${commit}: open pages cannot send ("was not sent: the server was updated") and reloading brings the same page. Rebuild it with \`node apps/web/src/build.ts\` in this checkout, then reload the page`,
    )
  },
  Effect.catchCause(() => Effect.void),
)

/**
 * A second `notre serve` on a home that already serves: its address, why this CLI is not the one serving it, and the way in
 * (`notre web sign-in`'s one-use link, minted by the running server). No kernel boots: two runtimes on one home would run its
 * triggers and schedules twice, and the running server already holds the store the code belongs in.
 */
const announceRunning = Effect.fn('serve already running')(function* (options: {
  readonly live: LiveServer
  readonly port: number | undefined
  readonly host: string | undefined
  readonly open: boolean
  readonly opener: BrowserOpener
}) {
  const out = yield* Output
  const settings = yield* CliSettings
  const ignored = ignoredFlags(options)
  const flags = Array.isReadonlyArrayEmpty(ignored) ? '' : `; ${ignored.join(' and ')} ignored (one server per home)`
  const link = yield* loginLinkFor(yield* served.home)
  if (settings.json) {
    yield* out.line(JSON.stringify({ url: options.live.url, alreadyRunning: true, link: Option.getOrNull(Option.map(link, each => each.link)) }))
  } else {
    yield* out.line(`already running at ${options.live.url}${flags}`)
    if (Option.isSome(link)) yield* printLink({ out, link: link.value, qr: yield* (yield* Stdio.Stdio).stdoutIsTerminal })
    else yield* out.line(`web UI: ${options.live.url} — sign in with: notre web sign-in`)
  }
  if (options.open)
    yield* options.opener({ url: Option.match(link, { onNone: () => options.live.url, onSome: each => each.link }), asked: true }).pipe(Effect.asVoid)
})

/**
 * The terminal sessions this server serves, `undefined` when it takes none: `cli.terminalsJoinServer` is off (the
 * default) or unreadable, or this is a `--safe` boot or one with no project. A key that cannot be made never costs the
 * server: it serves without them and says why.
 */
const liveTerminalsOf = Effect.fn('serve live terminals')(function* (options: {
  readonly home: string
  readonly project: string | null
  readonly profile: string | undefined
  readonly draining: Ref.Ref<boolean>
  readonly scope: Scope.Scope
}) {
  const { project } = options
  if (project === null) return undefined
  const on = yield* readFileSettings({ home: options.home }).pipe(
    Effect.map(read => read.settings.cli?.terminalsJoinServer === true),
    Effect.orElseSucceed(() => false),
  )
  if (!on) return undefined
  const { makeLiveTerminals } = yield* Effect.promise(() => import('../shared-server/live-terminals.ts'))
  const env = yield* (yield* Host).env
  return yield* makeLiveTerminals({ ...options, project, env }).pipe(
    Effect.catchCause(cause =>
      Effect.as(
        Effect.logWarning('notre serve: terminals cannot use this server, so they keep their own background server; check `<home>/servers/key`', cause),
        undefined,
      ),
    ),
  )
})

/**
 * Prints the address and stays up, hot-reloading plugin files as `plugins.load` says (default `watch`). Always the runtime's server profile: `server.host` / `server.port` from config, or
 * `--port` through the profile's `server` override, so the exposure list and token resolution have one owner.
 *
 * A terminal also gets a one-use login link for the web UI (QR code included): the person serving from their laptop should
 * not have to mint a second one. `notre web sign-in` mints another at any time.
 *
 * When this home already runs a `notre serve`, this command never holds the terminal: the same build prints its address and
 * a one-use link and exits 0, and any other build (or any build with `--restart`) is replaced by a successor on this CLI's
 * build that takes the port over while the old one finishes its turns, then the version change and a link are printed.
 */
const runServeWith = Effect.fn('serve run')(function* (options: ServeOptions) {
  const opener = options.opener ?? browserOpen.open
  const source = globalThis.NOTRE_BUILD_ID === undefined
  const hot = hotEnabled({ flag: options.hot, source })
  const pinned = options.pinned === true
  if (pinned && !source)
    return yield* cliErrors.failure(
      'notre serve --pinned runs a source checkout, and this is a built command, which no update changes while it runs',
      'Leave --pinned out, or start the server from the checkout: node apps/cli/src/main.ts serve --pinned',
      'config_invalid',
    )
  const profile = Option.getOrElse(
    yield* Config.option(Config.String('NOTRECODE_PROFILE')).pipe(Effect.orElseSucceed(() => Option.none<string>())),
    () => options.profile,
  )
  const cwd = yield* projectPath.pipe(Effect.mapError(cliErrors.renderError))
  const home = yield* served.home
  const live = yield* served.liveServer(home)
  const build = yield* buildKey
  const mineCommit = Option.isSome(live) && build.startsWith('source-') ? yield* checkoutCommit : undefined
  const relation = Option.map(live, server =>
    relationOf({ mine: build, theirs: server.build, mineCommit, theirsCommit: /\(source ([\da-f]+)\)/u.exec(server.version ?? '')?.[1] }),
  )
  const current = Option.getOrElse(relation, (): BuildRelation => 'different')
  const pipeLoss = yield* ownerPipeLoss
  // One server per home: opening or replacing it boots no kernel here. Two runtimes on one home would run its triggers
  // and schedules twice, and the running server already holds the store the login code belongs in.
  if (Option.isSome(live) && options.successor !== true) {
    if (servingDecision({ relation: current, restart: options.restart === true }) === 'open') {
      yield* announceRunning({ ...options, live: live.value, open: options.open === true, opener })
      // A unit that ran this command keeps supervising the server that answers, not this exiting process (`../serve-unit.ts`).
      return yield* serviceUnit.adoptServer({ pid: live.value.pid, unit: live.value.unit })
    }
    // A unit's own manager or server starts the next one, at the priority it has: this shell's does not reach it.
    if (live.value.unit === undefined) yield* servePriority.check({ home, allowed: options.allowLowPriority === true, successor: false })
    return yield* (yield* Effect.promise(() => import('./serve-replace.ts'))).replaceServe({
      live: live.value,
      restart: options.restart === true,
      open: options.open === true,
      opener,
      ownerPipe: Option.isSome(pipeLoss),
      hot,
      profile,
    })
  }
  const takeover = options.successor === true
  yield* holdStarter
  yield* servePriority.check({ home, allowed: options.allowLowPriority === true, successor: takeover })
  // Taken by every serve, used by a successor alone: one started from a shell that inherited it missed no save.
  const startedAt = yield* takeHotSince
  const socket = yield* takeServeSocket
  yield* dropTurn
  const hotSince = takeover ? startedAt : undefined
  // Either owner going away ends the server: the pipe a bundle proof hands it, or the test run that spawned it.
  const losses = Array.getSomes([pipeLoss, yield* testOwnerLoss])
  const ownerLoss = Array.isReadonlyArrayEmpty(losses) ? Option.none<Effect.Effect<void>>() : Option.some(Effect.raceAll(losses))
  const serving = Effect.fn('serve serving')(function* (exit: ServeExitArm) {
    // Before anything starts a process: no agent, tool or container this server starts can name the unit's main pid or
    // record the unit (`../serve-unit.ts`).
    yield* serviceUnit.holdUnitEnvironment
    // The token/config check runs before the runtime boots: a public bind with no tokens refuses at once.
    const prepared = yield* prepareServe(options)
    // One server per home: a second one would run its triggers and schedules twice, so it refuses before booting. A
    // takeover claims it from the live holder instead, and binds that server's port once its own kernel is up.
    const notreCommand = yield* notreCommandFor({ home: prepared.home })
    const previous = yield* served.claim({ home: prepared.home, notreCommand, takeover })
    yield* served.noteInterrupt(prepared.home)
    const start = { project: cwd, profile: profile === '' ? undefined : profile, pinned }
    const previousRecord = Option.isSome(previous) ? yield* served.recorded(prepared.home) : Option.none<ServedAddress>()
    const port =
      options.port ??
      Option.getOrUndefined(
        Option.map(
          Option.filter(previousRecord, record => Option.contains(previous, record.pid)),
          record => Number(new URL(record.url).port),
        ),
      )
    const announcer = accessRequestAnnouncer({ out: yield* Output, notreCommand })
    const address = yield* Deferred.make<ServedSocket>()
    // Whether this process bound the port: a takeover that failed before that puts the home's claim back on the server
    // it displaced, which never stopped serving. After the bind the old server drains, so the claim is this one's.
    const bound = yield* Ref.make(false)
    const why: string = { same: 'the same build', older: 'an older build', newer: 'a newer build', different: 'a different build' }[current]
    const draining = yield* Ref.make(false)
    const handedOver = yield* Ref.make(false)
    const servingAgain = yield* PubSub.unbounded<void>()
    const restart = yield* serveHandoff.restartWith({
      home: prepared.home,
      address,
      host: prepared.explicitHost,
      ownerPipe: Option.isSome(pipeLoss),
      hot,
      profile,
      handedOver,
      servingAgain,
    })
    const handoff = Option.isSome(previous) ? serveHandoff.handoffTo({ previous: previous.value, socket }) : undefined
    const servingScope = yield* Effect.scope
    const terminals = yield* liveTerminalsOf({ home: prepared.home, project: (yield* served.safeBoot) ? null : cwd, profile, draining, scope: servingScope })
    const serve = withCliRuntime(
      // Scoped inside the runtime: what this server forks (a recovery pass rides an adopted run to its end) is interrupted
      // while the kernel and the database are still open. In the command's own scope it outlived both (2026-12-23).
      ({ kernel }) =>
        Effect.gen(function* () {
          // Each hot reload rewrites the generated-command manifest, so the next `notre --help` shows what changed.
          yield* Effect.forkChild(exposedManifest.follow(kernel))
          // Under --hot the web UI is rebuilt on save, by the server holding the address only: a handed-off one stops its
          // watcher, so two builds never write the served directory at once.
          // A pinned server follows updates, not saves: it builds the page once per update.
          const handedOff = Ref.get(handedOver).pipe(Effect.repeat({ until: gone => gone, schedule: Schedule.spaced('200 millis') }))
          if (pinned)
            yield* Effect.forkChild(
              Effect.gen(function* () {
                const { hotCover, hotServes, hotUpdate } = yield* Runtime
                const { env } = yield* Host
                const { watchWebUpdates } = yield* Effect.promise(() => import('../web-updates.ts'))
                const { makeWebBuildNews } = yield* Effect.promise(() => import('../web-build-news.ts'))
                const report = (line: string) => Effect.logWarning(line)
                yield* Effect.raceFirst(
                  watchWebUpdates({
                    news: yield* makeWebBuildNews({ kernel, report, update: hotUpdate }),
                    report,
                    cover: hotCover,
                    serves: hotServes,
                    home: prepared.home,
                    memoryShort: Effect.flatMap(env, current => HeavyRuns.read({ env: current })).pipe(
                      Effect.map(read => (read.machine.pressure ? Option.some(read.machine.outcome) : Option.none())),
                      // Unknown is not short: the build still waits its turn among the heavy runs.
                      Effect.orElseSucceed(() => Option.none<string>()),
                    ),
                  }),
                  handedOff,
                )
              }).pipe(Effect.catchCause(cause => Effect.logWarning('hot: the web page does not follow updates; restart notre serve', cause))),
            )
          if (hot && !pinned)
            yield* Effect.forkChild(
              Effect.raceFirst(
                (yield* Effect.promise(() => import('../hot-web.ts'))).watchHotWeb({
                  kernel,
                  report: line => Effect.logWarning(line),
                  update: (yield* Runtime).hotUpdate,
                  cover: (yield* Runtime).hotCover,
                }),
                handedOff,
              ),
            )
          const out = yield* Output
          const runtime = yield* Runtime
          const running = Option.getOrNull(runtime.server)
          if (running === null)
            return yield* cliErrors.failure(
              'the server profile did not bind an address',
              'Set server.port with `notre config set server.port <n>`, or pass --port to bind another port.',
            )
          yield* Deferred.succeed(address, { url: running.url, socket: runtime.socket })
          yield* Ref.set(bound, true)
          // One line per server: a stop signal may end the process without draining the scope (a bundle exited with the
          // record still in place on 2026-12-07), so the signal branch writes it, and the finalizer covers a clean end.
          const announced = yield* Ref.make(false)
          const announceStopped = Effect.gen(function* () {
            // From here the process has to end: a drive that never ends when interrupted cannot keep it alive (2026-12-14).
            yield* exit.arm(serveHandoff.readDriven(kernel))
            const host = yield* Host
            const already = yield* Ref.getAndSet(announced, true)
            if (already) return
            yield* out.status(`stopped ${running.url} (pid ${String(host.pid)})`)
          })
          // A stop signal ends the server at once; a successor's SIGUSR2 ends it once its runs finished (or its cap).
          yield* Effect.forkChild(
            Effect.gen(function* () {
              const host = yield* Host
              yield* Stream.merge(host.onSignal('SIGINT'), host.onSignal('SIGTERM')).pipe(
                Stream.take(1),
                Stream.runForEach(() => announceStopped),
              )
            }),
          )
          if (Option.isSome(previous)) {
            yield* out.status(`took ${running.url} over from pid ${String(previous.value)} (${why}), which finishes its runs and exits`)
            yield* Effect.forkChild(serveHandoff.startBackgroundWhenTrusted({ runtime, previous: previous.value }))
          }
          // Runs no project claims are adopted on every boot, take-over or plain stop: a run started over HTTP records no
          // project, and a warm session's keeper outlives the server that drove it, so its run is `running` with nobody
          // driving it until this pass. Past a take-over it waits for the replaced pid to leave first.
          yield* Effect.forkChild(serveHandoff.recoverUnclaimed({ kernel, previous: Option.getOrUndefined(previous) }))
          // Record the address before announcing: `notre web sign-in` in another terminal, a launcher or a test that reacts to
          // the printed URL must find where the page answers.
          const servedVersion = Option.getOrUndefined(yield* served.versionOf(kernel.invokeEncoded('installation.version', {})))
          yield* served.record({
            home: runtime.config.home,
            url: running.url,
            hot,
            version: servedVersion,
            explicitHost: prepared.explicitHost,
            password: runtime.homePassword,
            sqlite: runtime.config.sqlite,
            start,
            terminals: terminals?.record,
          })
          // A server that serves answers any restart that failed before it.
          yield* RestartFailures.clear(runtime.config.home).pipe(Effect.ignore)
          const lanOrigins = yield* lanOriginsOf({ kernel, runtime })
          const shownUrl = reachableUrl({ url: running.url, lanOrigins })
          yield* announceEndpoints({ out, url: shownUrl, wsUrl: reachableUrl({ url: running.wsUrl, lanOrigins }) })
          if (!(yield* CliSettings).json) for (const origin of lanOrigins) yield* out.line(`lan     ${origin}`)
          // A hot server builds the page itself, on each save or each update.
          if (!hot) yield* staleWebBuild({ out, version: servedVersion })
          // The address is known now: `notre serve :7340` is what a system monitor should show, not `notre serve`.
          titleProcess(serveTitle(running.url))
          // A daemon another command started keeps serving this home after this pid dies: name it, and the one command that
          // stops it, so "kill the pid notre serve printed" is not the advice somebody follows into a second runtime.
          for (const other of yield* served.otherServers(runtime.config.home))
            yield* out.status(
              `a shared server (pid ${String(other.pid)}) also serves this home at ${other.url}: it keeps running after this pid stops, and \`notre server stop --yes\` stops it`,
            )
          // Recorded above, which is what an older shared server checks before it lets go of its runs. The recovery boot
          // loads core plugins only, so it drives nobody else's.
          if (!(yield* served.safeBoot)) yield* Effect.forkChild(takeFromOlderServers({ home: runtime.config.home, kernel, draining }))
          yield* announce({ kernel, runtime, url: shownUrl, out, page: options.page ?? 'app', open: options.open === true, opener, logged: takeover })
          // A plain stop (Ctrl-C, SIGTERM) ends this server, not this home's warm sessions: owner 2026-12-11 — they keep
          // working under their keepers, and the next server adopts them and posts what they produced meanwhile.
          const stopWhenAsked = Effect.gen(function* () {
            yield* whenStopped
            yield* serveHandoff.handOver(kernel, { warmOnly: true }).pipe(Effect.ignore)
          })
          return yield* Effect.raceFirst(
            Effect.scoped(stopWhenAsked),
            Effect.scoped(
              serveHandoff.whenHandedOff({
                kernel,
                runtime,
                url: running.url,
                out,
                draining,
                handedOver,
                hot,
                version: servedVersion,
                explicitHost: prepared.explicitHost,
                start,
                terminals: terminals?.record,
              }),
            ),
          ).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                // The log's last line: after a stop signal, a handoff drain or a clean exit, `serve.log` says how this
                // server ended. A SIGKILL writes nothing, so a missing line is itself the evidence.
                yield* announceStopped
                yield* served.forget(runtime.config.home)
              }),
            ),
          )
        }).pipe(Effect.scoped),
      {
        mode: 'server',
        pluginLoad: 'config',
        hot,
        plugins: [announcer, serveHandoff.drainGate(draining), ...(terminals === undefined ? [] : [terminals.plugin])],
        handedOver: Ref.get(handedOver),
        hostHeld: yield* heldRuns.host({ home: prepared.home, draining }),
        server: { host: prepared.host, port, handoff, restart, servingAgain: Stream.fromPubSub(servingAgain), hotSince },
      },
    )
    // The tools plugin reads the sessions when it is set up: around the whole boot, as the daemon provides its own.
    const withTerminals = terminals === undefined ? serve : Effect.provideService(serve, SharedServerEnvironment, terminals.environment)
    return yield* withTerminals.pipe(
      // Rollback: a takeover that failed before it bound the port never stopped the server it displaced, so the
      // home's claim goes back to it instead of leaving the home unlocked under a running server.
      Effect.onExit(exit =>
        Exit.isSuccess(exit) || Option.isNone(previous)
          ? Effect.void
          : Ref.get(bound).pipe(Effect.flatMap(done => (done ? Effect.void : served.returnLock({ home: prepared.home, previous: previous.value })))),
      ),
    )
  }, Effect.scoped)
  const stopping = yield* Output
  const bounded = ServeExit.bounded({ grace: yield* ServeExit.grace, report: line => stopping.status(line), serving })
  // The race covers the whole scope, readiness included: a launcher that dies while its server still boots leaves no
  // listener, no claim and no record behind, and the losing side is interrupted through those same finalizers.
  return yield* Option.match(ownerLoss, { onNone: () => bounded, onSome: loss => Effect.raceFirst(bounded, loss) })
})

/**
 * `notre serve --profile <name>`: the profile the installed unit writes after `serve` boots this process under the same
 * provider `notre --profile <name> serve` injects, so config loading, the successor and the takeover all see one name.
 */
export const runServe = (options: ServeOptions) => {
  const profile = options.profile
  if (profile === undefined || profile === '') return runServeWith(options)
  return Effect.flatMap(ConfigProvider.ConfigProvider, current =>
    runServeWith(options).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.orElse(ConfigProvider.fromEnv({ env: { NOTRECODE_PROFILE: profile } }), current)),
    ),
  )
}
