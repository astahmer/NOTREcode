import { Host, type HostShape } from '@notrecode/host'
import { ConfigStores, notreCommandFor, OwnerTokens, ProfileName, runtimePaths, ServerBind, UserProfiles } from '@notrecode/runtime'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Duration, Effect, FileSystem, Option, Path, Schedule, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { cliErrors } from '../errors.ts'
import { Output, type OutputShape } from '../output.ts'
import { heapFlags } from '../node-flags.ts'
import { hotEnabled, successorHotFlags } from '../serve-hot.ts'
import { served } from '../served.ts'

/**
 * `notre serve install`: the no-root VPS path. A release binary plus a systemd **user** unit (a launchd agent on macOS),
 * written with this binary and the host/port the installation already uses. The VPS trial had to hand-write that unit,
 * and two of its findings live only in the unit: systemd's default `KillMode=control-group` kills the detached process
 * supervisor on every `notre serve` restart (F2), and a linger-less user unit stops at logout and never starts at boot (F10).
 *
 * `notre serve` drains on SIGTERM/SIGINT and exits 0, so a plain `Restart=on-failure` unit needs no `SuccessExitStatus`.
 */

/** The service manager this platform has, or `undefined` where notrecode ships no unit for it. */
export type ServiceFlavor = 'systemd' | 'launchd'

const flavorOf = (platform: string): ServiceFlavor | undefined => (platform === 'linux' ? 'systemd' : platform === 'darwin' ? 'launchd' : undefined)

/** The unit or agent name, shared by the file, the service manager and the messages. */
const serviceName = 'notrecode-serve'

/** What the unit runs: this executable, then `serve --host … --port …` (a Node checkout adds its script argument). */
export interface ServiceCommand {
  readonly executable: string
  readonly args: ReadonlyArray<string>
}

export interface ServiceUnitOptions {
  readonly command: ServiceCommand
  /** The installation home, pinned in the environment so the service reads the same config the install read. */
  readonly home: string
  /** The directory the server treats as its project. Never `%h`: a home directory is a poor project (and reads every
   * `~/.notrecode` it finds), so the installation home or an explicit `--project` is the honest default. */
  readonly workingDirectory: string
  /** The address in the description: `127.0.0.1`, a tailnet address, … */
  readonly host: string
  readonly port: number
  /**
   * The `PATH` of the shell that installs (`searchPathFor`). A service manager starts a unit on its own short one, without Nix, Homebrew or
   * a version manager, so the server would find no agent CLI, `jj` or `git` there. Absent when the shell has none.
   */
  readonly searchPath?: string | undefined
  /** What else the unit keeps of that shell (`keptEnvironment`). */
  readonly environment?: ReadonlyArray<readonly [name: string, value: string]>
}

/**
 * What a server started from a terminal has and a service manager leaves out: the launcher's own update command, the
 * language, and where this account's tools keep their files. Fixed names, never the whole environment: a unit is a plain
 * file, and a shell holds secrets and an agent session's own settings.
 */
const keptNames = [
  'NOTRE_UPDATE_COMMAND',
  'LANG',
  'LC_ALL',
  'XDG_BIN_HOME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'PNPM_HOME',
  'PNPM_STORE_DIR',
] as const

const keptEnvironment = (input: {
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly home: string
}): ReadonlyArray<readonly [name: string, value: string]> =>
  keptNames.flatMap(name => {
    const value = input.environment[name]
    // A folder inside the installation home belongs to an agent's session.
    return value === undefined || value === '' || value === input.home || value.startsWith(`${input.home}/`) ? [] : [[name, value] as const]
  })

/**
 * The installer's `PATH` as a unit keeps it: without the folders inside the installation home or the agent account's own
 * folder (`CLAUDE_CONFIG_DIR`, which may lie elsewhere; also by the real path behind a link), which an agent's shell puts
 * first and which end with that agent's session. `undefined` when nothing is left.
 */
const searchPathFor = (input: {
  readonly path: string | undefined
  readonly home: string
  readonly sessionFolders?: ReadonlyArray<string>
}): string | undefined => {
  const left = [input.home, ...(input.sessionFolders ?? [])]
  const kept = (input.path ?? '').split(':').filter(folder => folder !== '' && !left.some(each => folder === each || folder.startsWith(`${each}/`)))

  return kept.length === 0 ? undefined : kept.join(':')
}

/** systemd's ExecStart quoting: plain arguments as-is, anything with a space, quote or special character double-quoted. */
const systemdArgument = (argument: string): string =>
  /^[A-Za-z0-9_./:@%+,=-]+$/u.test(argument) ? argument : `"${argument.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

/** One `Environment=` line, quoted whole: a value may hold spaces, and systemd reads a bare `%` as the start of a specifier. */
const systemdEnvironment = (name: string, value: string): string =>
  `Environment="${name}=${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"\n`

/** The user unit: one file, no root, `systemctl --user` from the account that installed it. */
const systemdUnit = (options: ServiceUnitOptions): string => {
  const execStart = [options.command.executable, ...options.command.args].map(systemdArgument).join(' ')
  return `[Unit]
Description=NOTREcode server (notre serve on ${options.host}:${options.port})
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${options.workingDirectory}
Environment=NO_COLOR=1
Environment=NOTRECODE_HOME=${options.home}
Environment=NOTRECODE_PROJECT=${options.workingDirectory}
Environment=NOTRECODE_SERVE_UNIT=${labelOf('systemd')}
${options.searchPath ? systemdEnvironment('PATH', options.searchPath) : ''}${(options.environment ?? []).map(([name, value]) => systemdEnvironment(name, value)).join('')}ExecStart=${execStart}
Restart=on-failure
RestartSec=5
# A takeover (\`notre serve\` meeting another build) starts the next server inside this unit; the old one hands it the main
# pid with systemd-notify once it passed its probation, so the unit keeps supervising the server that serves.
NotifyAccess=all
# F2: a restart must not kill the detached process supervisor (or the dev servers it runs). They live in this unit's
# cgroup, and systemd's default KillMode=control-group sends SIGTERM to every one of them.
KillMode=process

[Install]
WantedBy=default.target
`
}

const xmlEscape = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')

/**
 * The macOS agent. launchd has no linger: a user agent starts at login, not at boot, and needs no root step. The
 * `KeepAlive` form restarts on a non-zero exit, the launchd spelling of `Restart=on-failure`. Without a `ProcessType`,
 * launchd throttles an agent's CPU and disk use; `Interactive` gives it the limits of an app, as from a terminal.
 */
const launchdAgent = (options: ServiceUnitOptions): string => {
  const argumentsXml = [options.command.executable, ...options.command.args].map(argument => `    <string>${xmlEscape(argument)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.notrecode.serve</string>
  <key>ProgramArguments</key>
  <array>
${argumentsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NO_COLOR</key>
    <string>1</string>
    <key>NOTRECODE_HOME</key>
    <string>${xmlEscape(options.home)}</string>
    <key>NOTRECODE_PROJECT</key>
    <string>${xmlEscape(options.workingDirectory)}</string>
    <key>NOTRECODE_SERVE_UNIT</key>
    <string>${labelOf('launchd')}</string>${options.searchPath ? `\n    <key>PATH</key>\n    <string>${xmlEscape(options.searchPath)}</string>` : ''}${(options.environment ?? []).map(([name, value]) => `\n    <key>${name}</key>\n    <string>${xmlEscape(value)}</string>`).join('')}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(options.workingDirectory)}</string>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(options.home)}/logs/serve.log</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(options.home)}/logs/serve.log</string>
</dict>
</plist>
`
}

/** The unit file or plist name, which removal and the tests both need. */
const fileNameOf = (flavor: ServiceFlavor): string => (flavor === 'systemd' ? `${serviceName}.service` : 'com.notrecode.serve.plist')

const labelOf = (flavor: ServiceFlavor): string => (flavor === 'systemd' ? `${serviceName}.service` : 'com.notrecode.serve')

/** Where a user installs it: `$XDG_CONFIG_HOME/systemd/user` (else `~/.config/systemd/user`), or `~/Library/LaunchAgents`.
 *
 * The OS user's home, never the installation home: systemd and launchd only read their own directory, and NOTRECODE_HOME
 * relocates notrecode's data. The VPS trial wrote the unit under the installation home and `systemctl --user enable`
 * answered `Unit notrecode-serve.service does not exist`.
 */
const unitsDirectory = (input: { readonly flavor: ServiceFlavor; readonly userHome: string; readonly xdgConfigHome: string | undefined }): string =>
  input.flavor === 'launchd' ? `${input.userHome}/Library/LaunchAgents` : `${input.xdgConfigHome ?? `${input.userHome}/.config`}/systemd/user`

/** The exact command that turns linger on (literal `$USER`, so it copy-pastes from any shell). */
const lingerCommand = 'sudo loginctl enable-linger $USER'

/** The unit text and the paths it lives at: pure, so the tests name the same functions the command writes with. */
export interface InstallOptions {
  readonly now: boolean
  /** With `now`: drain the server this home runs once the unit is written, then start the service's in its place. */
  readonly drain: boolean
  readonly remove: boolean
  /** `--hot` / `--no-hot`; the running server's choice when absent, else what `notre serve` does here. */
  readonly hot: boolean | undefined
  /** Write (or delete) the unit here instead of the user's service directory; never touches the service manager. */
  readonly directory: string | undefined
  readonly host: string | undefined
  readonly port: number | undefined
  /** The project the server acts on; the installation home when absent. */
  readonly project: string | undefined
  /** The user profile the unit starts on (`serve --profile <name>`); the installation's own choice when absent. */
  readonly profile: string | undefined
}

const InstallationHints = Schema.Struct({
  server: Schema.optionalKey(
    Schema.Struct({
      host: Schema.optionalKey(Schema.String),
      port: Schema.optionalKey(Schema.Int),
      lan: Schema.optionalKey(Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean), host: Schema.optionalKey(Schema.String) })),
    }),
  ),
})

/** The host/port `notre serve` would bind with no flags, and the home the unit pins: the config the install reads. */
const serverHints = Effect.gen(function* () {
  const paths = yield* runtimePaths({ project: null })
  const store = yield* ConfigStores.file({ home: paths.home })
  const document = Option.getOrElse(yield* store.read({ scope: 'installation' }), () => ({}))

  const hints: Schema.Schema.Type<typeof InstallationHints> = Option.getOrElse(Schema.decodeUnknownOption(InstallationHints)(document), () => ({}))
  return { home: paths.home, host: ServerBind.host(hints.server), port: hints.server?.port }
})

type FailureCode = Parameters<typeof cliErrors.failure>[2]

const failure = (message: string, hint: string, code: FailureCode = 'not_applied') => cliErrors.failure(message, hint, code)

/** One external command (`systemctl`, `launchctl`, `id`): its exit code and both streams. A process the platform cannot spawn is a failure with its message. */
const runProcess = (argv: ReadonlyArray<string>) => {
  const [binary = '', ...rest] = argv
  return captureProcess({ command: binary, args: rest, timeout: '60 seconds', maxBytes: 64 * 1024 }).pipe(
    Effect.map(run => ({ code: run.timedOut ? 1 : (run.exitCode ?? 1), output: `${run.stdout}${run.stderr}` })),
    Effect.catchTag('PlatformError', error => Effect.succeed({ code: 1, output: error.message })),
  )
}

/** A compiled binary's argv[1] is its `$bunfs` entry (`/snapshot/` for an older Bun), never a script: the process
 * supervisor re-enters its own binary the same way. Passing it made the unit die with `Unrecognized flag: --host`. */
const compiledScript = (script: string): boolean => script.includes('/$bunfs/') || script.includes('/snapshot/')

/** The current executable as argv: a Node checkout passes the heap flags and its script, a compiled binary is its own argv[0]. */
const currentCommand = (host: Pick<HostShape, 'execPath' | 'script'>, args: ReadonlyArray<string>): ServiceCommand => ({
  executable: host.execPath,
  args: host.script === undefined || compiledScript(host.script) ? [...args] : [...heapFlags, host.script, ...args],
})

/** The URL `--now` probes: a wildcard bind is reached at loopback, and an IPv6 host needs its brackets. */
const healthUrlFor = (input: { readonly host: string; readonly port: number }): string => {
  const host = input.host.replace(/^\[/u, '').replace(/\]$/u, '')
  const probe = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
  return `http://${probe.includes(':') ? `[${probe}]` : probe}:${input.port}/health`
}

const journalCommand = 'journalctl --user -u notrecode-serve.service -n 50 --no-pager'

/** What `--now` reports instead of "started" when the service manager took the unit but the server never answered. */
const notStartedFailure = (input: { readonly flavor: ServiceFlavor; readonly url: string; readonly logFile: string; readonly problem: string }) =>
  failure(
    input.flavor === 'systemd'
      ? `systemd: notrecode-serve.service is installed but ${input.problem}`
      : `launchd: com.notrecode.serve is loaded but ${input.problem}`,
    input.flavor === 'systemd'
      ? `Read why with \`${journalCommand}\`, then \`systemctl --user status notrecode-serve.service\`; fix what it reports and re-run \`notre serve install --now\`.`
      : `Read why with \`launchctl print gui/$(id -u)/com.notrecode.serve\` and the agent's log at ${input.logFile}; fix what it reports and re-run \`notre serve install --now\`.`,
  )

/**
 * `--host` only when a person gave one: the server keeps that word over the config, so a unit that named the default would
 * stay on loopback for good, whatever `server.host` and `server.lan` say then or later.
 */
const serviceArgs = (input: { readonly host: string | undefined; readonly port: number; readonly hot: boolean; readonly profile: string | undefined }) => [
  'serve',
  ...(input.host === undefined ? [] : ['--host', input.host]),
  '--port',
  String(input.port),
  ...successorHotFlags(input.hot),
  ...(input.profile === undefined ? [] : ['--profile', input.profile]),
]

/**
 * Why the unit cannot start on this profile, or `null`. `serve --profile` is strict (it fails the boot, unlike an
 * installation default a deleted file only reports as `missing`), so a name nothing declares here would break every
 * start of the installed unit. A built-in needs no file; a person's lives in the home or the committed project.
 */
const profileProblem = Effect.fn('profile problem')(function* (input: { readonly home: string; readonly project: string; readonly profile: string }) {
  if (!Schema.is(ProfileName)(input.profile)) return `${JSON.stringify(input.profile)} is not a profile name: lower-case letters, digits and dashes`
  if (UserProfiles.reserved.includes(input.profile)) return null
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = [path.join(input.home, 'profiles', `${input.profile}.json`), path.join(input.project, '.notrecode', 'profiles', `${input.profile}.json`)]
  const found = yield* Effect.forEach(files, file => fs.exists(file).pipe(Effect.orElseSucceed(() => false)))

  return found.some(Boolean) ? null : `no profile is named ${input.profile}`
})

/** `notre serve install`: resolve the address, write the unit, report linger, act only when `--now`/`--remove` asks. */
export const installServe = Effect.fn('serve install')(function* (options: InstallOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const out = yield* Output
  const flavor = flavorOf(host.platform)
  if (flavor === undefined)
    return yield* failure(
      `notre serve install writes a systemd user unit or a launchd agent, and this is ${host.platform}`,
      'On another OS, run `notre serve` under its own supervisor; the command it must run is `notre serve --host <address> --port <port>`.',
    )
  const hints = yield* serverHints
  const environment = yield* host.env
  const userHome = environment.HOME
  if (userHome === undefined || userHome.length === 0)
    return yield* failure(
      'cannot find the OS user config directory: HOME is not set',
      'Set HOME to your account home, or pass --dir to write the unit yourself.',
      'config_invalid',
    )
  // Its record goes when it stops, so what a running server was started with is read here, before anything stops it.
  const running = yield* runningOptions(hints.home)
  const explicitHost = options.host ?? running?.host
  const resolved = { host: explicitHost ?? hints.host, port: options.port ?? running?.port ?? hints.port ?? 7340 }
  const hot = options.hot ?? running?.hot ?? hotEnabled({ flag: undefined, source: globalThis.NOTRE_BUILD_ID === undefined })
  const directory = options.directory ?? unitsDirectory({ flavor, userHome, xdgConfigHome: environment.XDG_CONFIG_HOME ?? undefined })
  const file = path.join(directory, fileNameOf(flavor))
  const workingDirectory = path.resolve(options.project ?? hints.home)
  if (options.profile !== undefined) {
    const problem = yield* profileProblem({ home: hints.home, project: workingDirectory, profile: options.profile })
    if (problem !== null)
      return yield* failure(
        problem,
        '`notre profile list` shows the profiles this installation has (minimal, full and team ship with it); pass one of them, or `notre profile create <name>` first, then install again.',
      )
  }
  const runnable = currentCommand(host, serviceArgs({ host: explicitHost, port: resolved.port, hot, profile: options.profile }))
  const account = environment['CLAUDE_CONFIG_DIR']
  const sessionFolders = account === undefined || account === '' ? [] : [account, yield* fs.realPath(account).pipe(Effect.orElseSucceed(() => account))]
  const unit = {
    command: runnable,
    home: hints.home,
    workingDirectory,
    host: resolved.host,
    port: resolved.port,
    searchPath: searchPathFor({ path: environment.PATH, home: hints.home, sessionFolders }),
    environment: keptEnvironment({ environment, home: hints.home }),
  }

  if (options.remove) {
    // The service manager first, while the file still names the unit; then the file; then the supervisor the unit leaves.
    if (options.directory === undefined) yield* disable({ flavor, out })
    yield* fs
      .remove(file, { force: true })
      .pipe(
        Effect.mapError(error =>
          failure(
            `cannot delete the ${flavor === 'systemd' ? 'unit' : 'agent'} ${file}: ${error.message}`,
            'Remove it yourself only if `notre serve install` did not write it; then run `notre processes shutdown --yes` in this home.',
          ),
        ),
      )
    yield* out.line(`${flavor === 'systemd' ? 'unit' : 'agent'}: removed ${file}`)
    if (options.directory === undefined) yield* stopSupervisor({ host, out })
    return
  }

  if (options.now && !options.drain) yield* refuseWhileServed(hints.home)
  yield* fs
    .makeDirectory(directory, { recursive: true })
    .pipe(
      Effect.mapError(error =>
        failure(`cannot create ${directory}: ${error.message}`, 'Check that you own that directory, then retry; or pass --dir to write elsewhere.'),
      ),
    )
  // The unit starts in its working directory: on a first install nothing has created the home yet, and systemd fails every
  // start at step CHDIR (launchd likewise) instead of running `notre serve`, which would create it.
  yield* fs
    .makeDirectory(workingDirectory, { recursive: true, mode: 0o700 })
    .pipe(
      Effect.mapError(error =>
        failure(`cannot create ${workingDirectory}: ${error.message}`, 'Check that you own its parent directory, then retry; or pass --project <dir>.'),
      ),
    )
  const text = flavor === 'systemd' ? systemdUnit(unit) : launchdAgent(unit)
  yield* fs
    .writeFileString(file, text)
    .pipe(Effect.mapError(error => failure(`cannot write ${file}: ${error.message}`, 'Check that you own that directory, then retry.')))
  yield* out.line(`${flavor === 'systemd' ? 'unit' : 'agent'}: wrote ${file}`)
  yield* out.line(`exec: ${runnable.executable} ${runnable.args.join(' ')}`)
  if (options.profile !== undefined) yield* out.line(`profile: serve starts with --profile ${options.profile}`)
  if (explicitHost === '0.0.0.0' || explicitHost === '::')
    yield* out.status(
      `address: ${resolved.host} is a wildcard, which a browser cannot open: pass --host <the address this machine is reached at> so \`notre web login\` has an origin to mint for`,
    )
  yield* lingerReport({ flavor, host, out })
  const tokens = yield* installationTokens
  // Loopback and the tailnet mint `secret:SERVER_OWNER` on the first start (`prepareServe`), so warning there that the
  // unit "will refuse the bind" was false. Only a bind nobody can reach still refuses.
  if (tokens === 0 && !OwnerTokens.isConnectableHost(resolved.host))
    yield* out.status(
      `credentials: server.tokens is empty and ${resolved.host} is neither loopback nor a tailnet address; \`notre serve\` refuses that bind. Run \`notre serve --host 127.0.0.1\` once to mint the owner token, then start the unit.`,
    )
  // After the unit is written: whatever kept it from being written left the old server serving.
  if (options.now && options.drain) yield* (yield* Effect.promise(() => import('./serve-control.ts'))).serveControl.stop({ drain: true })
  if (options.now && options.directory === undefined) yield* start({ flavor, file, home: hints.home, host: resolved.host, port: resolved.port, out })
  if (!options.now && options.directory === undefined)
    yield* out.status(
      flavor === 'systemd'
        ? `next: systemctl --user daemon-reload && systemctl --user enable --now ${labelOf(flavor)} (or re-run with --now)`
        : `next: launchctl bootstrap gui/$(id -u) ${file} (or re-run with --now)`,
    )
})

/**
 * How the server this home runs was started, for the unit that takes its place: a unit left to the defaults would be hot
 * from a checkout where that server is not, or serve another port. `undefined` when none runs.
 */
const runningOptions = Effect.fn('serve install running options')(function* (home: string) {
  const record = Option.getOrUndefined(yield* served.recorded(home).pipe(Effect.orElseSucceed(() => Option.none())))
  const holder = Option.getOrUndefined(yield* served.holder(home).pipe(Effect.orElseSucceed(() => Option.none<number>())))
  if (record === undefined || record.pid !== holder || !(yield* served.heldLive(home))) return undefined
  const port = Number(new URL(record.url).port)

  return { host: record.explicitHost, port: port === 0 ? undefined : port, hot: record.hot === true }
})

/**
 * `--now` starts a server, and a home has one. Started beside a live one, the unit's would be refused by the home's lock
 * and started again without end, while the old server answered the health check for it.
 */
const refuseWhileServed = Effect.fn('serve install home check')(function* (home: string) {
  const holder = yield* served.holder(home).pipe(Effect.orElseSucceed(() => Option.none<number>()))
  if (Option.isNone(holder) || !(yield* served.heldLive(home))) return
  const command = yield* notreCommandFor({ home })
  return yield* failure(
    `\`notre serve\` (pid ${String(holder.value)}) already serves ${home}, and the service cannot start a second one beside it; nothing was written`,
    `Run \`${command} serve install --now --drain\`: it lets that server's turns finish their step and stops it, and the service's server goes on with them, on the same address and options.`,
  )
})

const decodeServerTokens = Schema.decodeUnknownOption(
  Schema.Struct({ server: Schema.optionalKey(Schema.Struct({ tokens: Schema.optionalKey(Schema.Array(Schema.Unknown)) })) }),
)

const installationTokens = Effect.gen(function* () {
  const paths = yield* runtimePaths({ project: null })
  const store = yield* ConfigStores.file({ home: paths.home })
  const document = Option.getOrElse(yield* store.read({ scope: 'installation' }), () => ({}))

  const tokens = decodeServerTokens(document)
  return Option.match(tokens, { onNone: () => 0, onSome: value => value.server?.tokens?.length ?? 0 })
})

/** systemd's linger, or launchd's "no such switch": a Mac starts the agent at login and needs no root step. */
const lingerReport = Effect.fn('linger report')(function* (input: { readonly flavor: ServiceFlavor; readonly host: HostShape; readonly out: OutputShape }) {
  if (input.flavor === 'launchd') {
    yield* input.out.status('linger: not applicable (launchd starts the agent at login; there is no boot-without-login switch)')
    return
  }
  const fs = yield* FileSystem.FileSystem
  const user = (yield* input.host.env).USER
  const enabled = user === undefined || user === '' ? true : yield* fs.exists(`/var/lib/systemd/linger/${user}`)
  yield* input.out.status(
    enabled
      ? 'linger: on — this service starts at boot and keeps running after logout'
      : `linger: off — run \`${lingerCommand}\` so it starts at boot and keeps running after logout`,
  )
})

/**
 * Loads the agent, also over one that is still loaded: launchd refuses a second load of a label ("5: Input/output error")
 * and keeps the old file's settings, so a service that failed to start could not be installed again. No server serves
 * the home here (`refuseWhileServed`). `bootout` answers before the label is free, hence the wait.
 */
const loadAgent = Effect.fn('launchd agent load')(function* (input: { readonly uid: string; readonly label: string; readonly file: string }) {
  const target = `gui/${input.uid}/${input.label}`
  const free = runProcess(['launchctl', 'print', target]).pipe(Effect.map(result => result.code !== 0))
  if (!(yield* free)) {
    yield* runProcess(['launchctl', 'bootout', target])
    yield* waitFor(free, 60)
  }
  yield* expectOk(['launchctl', 'bootstrap', `gui/${input.uid}`, input.file], `launchctl bootstrap gui/${input.uid} ${input.file}`)
})

/** Turns the user unit on, and says nothing about the outcome: `start` verifies it before reporting it. */
const enable = Effect.fn('cli enable')(function* (input: { readonly flavor: ServiceFlavor; readonly file: string }) {
  if (input.flavor === 'systemd') {
    yield* expectOk(['systemctl', '--user', 'daemon-reload'], 'systemctl --user daemon-reload')
    yield* expectOk(['systemctl', '--user', 'enable', '--now', labelOf(input.flavor)], 'systemctl --user enable --now notrecode-serve.service')
    return
  }
  const uid = (yield* expectOk(['id', '-u'], 'id -u')).trim()
  yield* loadAgent({ uid, label: labelOf(input.flavor), file: input.file })
})

/** Polls a probe until it holds or the attempts run out: the unit's start job and the server's boot both take a moment. */
const waitFor = Effect.fn('for wait')(function* <R>(probe: Effect.Effect<boolean, never, R>, attempts: number): Effect.fn.Return<boolean, never, R> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (yield* probe) return true
    yield* Effect.sleep('250 millis')
  }

  return false
})

/** `true` once the service manager keeps the unit running: systemd's `is-active`, launchd's `print`. */
const activeProbe = (flavor: ServiceFlavor): Effect.Effect<boolean, never, ChildProcessSpawner.ChildProcessSpawner> =>
  flavor === 'systemd'
    ? runProcess(['systemctl', '--user', 'is-active', '--quiet', labelOf(flavor)]).pipe(Effect.map(result => result.code === 0))
    : Effect.gen(function* () {
        const uid = (yield* runProcess(['id', '-u'])).output.trim()
        const printed = yield* runProcess(['launchctl', 'print', `gui/${uid}/com.notrecode.serve`])

        return printed.code === 0
      })

/** Enables the service, then proves it: the unit is active **and** its own server answers before it says "started". */
const start = Effect.fn('cli start')(function* (input: {
  readonly flavor: ServiceFlavor
  readonly file: string
  readonly home: string
  readonly host: string
  readonly port: number
  readonly out: OutputShape
}) {
  yield* enable({ flavor: input.flavor, file: input.file })
  const url = healthUrlFor({ host: input.host, port: input.port })
  const logFile = `${input.home}/logs/serve.log`
  const active = yield* waitFor(activeProbe(input.flavor), 20)
  if (!active) return yield* notStartedFailure({ flavor: input.flavor, url, logFile, problem: 'it is not active' })
  // The server that recorded itself under this unit, never the address alone: another server can answer there.
  const within = yield* (yield* Effect.promise(() => import('./serve-replace.ts'))).readyWithin
  const live = yield* served
    .servingServer(input.home)
    .pipe(
      Effect.map(Option.filter(server => server.unit === labelOf(input.flavor))),
      Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: Option.isSome }),
      Effect.timeoutOption(within),
      Effect.map(Option.flatten),
    )
  if (Option.isNone(live))
    return yield* notStartedFailure({ flavor: input.flavor, url, logFile, problem: `its server did not answer at ${url} within ${Duration.format(within)}` })
  yield* input.out.line(
    `${input.flavor === 'systemd' ? 'systemd: enabled and started' : 'launchd: loaded and running'} ${labelOf(input.flavor)} (pid ${String(live.value.pid)}, ${live.value.url}/health answers 200)`,
  )
})

const disable = Effect.fn('cli disable')(function* (input: { readonly flavor: ServiceFlavor; readonly out: OutputShape }) {
  if (input.flavor === 'systemd') {
    const stopped = yield* runProcess(['systemctl', '--user', 'disable', '--now', labelOf(input.flavor)])
    if (stopped.code !== 0) yield* input.out.status(`systemd: disable answered ${stopped.code}: ${stopped.output.trim()}`)
    else yield* input.out.line(`systemd: disabled and stopped ${labelOf(input.flavor)}`)
    return
  }
  const uid = yield* runProcess(['id', '-u'])
  const booted = yield* runProcess(['launchctl', 'bootout', `gui/${uid.output.trim()}/com.notrecode.serve`])
  if (booted.code !== 0) yield* input.out.status(`launchd: bootout answered ${booted.code}: ${booted.output.trim()}`)
  else yield* input.out.line('launchd: unloaded com.notrecode.serve')
})

/** The failure `install --remove` exits with when the detached supervisor outlived the unit it started under. */
const supervisorNotStoppedFailure = (result: { readonly code: number; readonly output: string }) =>
  failure(
    `notre serve install --remove removed the unit, but the process supervisor is still running (exit ${result.code}): ${result.output.trim()}`,
    'Stop it with `notre processes shutdown --yes` in this home, then check the list with `notre ps`.',
  )

/** `notre processes shutdown --yes` through this binary: the detached supervisor outlives `notre serve` (F2's fix). */
const stopSupervisor = Effect.fn('supervisor stop')(function* (input: { readonly host: HostShape; readonly out: OutputShape }) {
  const command = currentCommand(input.host, ['processes', 'shutdown', '--yes'])
  const result = yield* runProcess([command.executable, ...command.args])
  if (result.code !== 0) return yield* supervisorNotStoppedFailure(result)
  yield* input.out.line('supervisor: stopped every process it ran')
})

const expectOk = Effect.fn('expect ok')(function* (argv: ReadonlyArray<string>, display: string) {
  const result = yield* runProcess(argv)
  if (result.code === 0) return result.output
  return yield* failure(
    `\`${display}\` failed (exit ${result.code}): ${result.output.trim()}`,
    'Run it yourself to see the full error; on a machine without a user systemd manager, pass --dir to write the unit only.',
  )
})

/** The unit text and the paths it lives at: pure, so the tests name the same functions the command writes with. */
export const serveUnit = {
  flavorOf,
  fileNameOf,
  unitsDirectory,
  searchPathFor,
  keptEnvironment,
  systemdUnit,
  launchdAgent,
  loadAgent,
  lingerCommand,
  commandFor: currentCommand,
  healthUrlFor,
  notStartedFailure,
  supervisorNotStoppedFailure,
} as const
