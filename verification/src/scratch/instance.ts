import { Host } from '@notrecode/host'
import { makeOwners } from '@notrecode/leftovers'
import { Clock, Deferred, Duration, Effect, FileSystem, Option, Path, Runtime, Schedule, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * One scratch notrecode instance for verification: the real web dev entry (`apps/web/src/dev.ts`, kernel + transport +
 * Vite) on `--port 0` with its own `NOTRECODE_HOME`, the scripted model and a sealed environment, so it can never read the
 * user's home, accounts or keys and never spends a token. It runs detached in its own process group; `down` signals that
 * group, removes the scratch directory and proves nothing that names it is left. `up` records an owner (the process that
 * asked for it) and a lease every scratch command renews.
 *
 * Nothing outlives its owner even when nobody runs `down` or `gc`: the group carries a watchdog (`watch.ts`) that stops the
 * dev entry once the owner is gone, the lease ran out, or a boot never finished (`boot.json`), and `gc`, and every `up`,
 * reap what a watchdog could not reach (2026-12-22: three scratch servers on this Mac had been running 14 to 36 hours
 * with their parent gone).
 */
export class ScratchFailure extends Schema.TaggedError<ScratchFailure>()('ScratchFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false
}

/** Who an instance belongs to: a pid and the command line it ran, so a recycled pid is not mistaken for the owner. */
const ScratchOwner = Schema.Struct({ pid: Schema.Number, command: Schema.String })
type ScratchOwner = typeof ScratchOwner.Type

/**
 * How long an instance lives after its last scratch command, unless `up --lease-minutes` set another: the bound the
 * watchdog in its process group enforces, and the one `gc` reads.
 */
export const defaultLeaseMs = 2 * 60 * 60_000

export const ScratchState = Schema.Struct({
  dir: Schema.String,
  home: Schema.String,
  project: Schema.String,
  user: Schema.String,
  scriptFile: Schema.String,
  log: Schema.String,
  evidence: Schema.String,
  url: Schema.String,
  wsUrl: Schema.String,
  devPid: Schema.Number,
  startedAt: Schema.String,
  /** Absent on an instance started before owners were recorded: its lease alone decides. */
  owner: Schema.optionalKey(ScratchOwner),
  leaseMs: Schema.optionalKey(Schema.Number),
})
export type ScratchState = typeof ScratchState.Type

/**
 * What the watchdog needs between the spawn and READY, when no state file exists yet: the dev entry it was started beside
 * (the pid `up` spawned, which `exec` made the group leader), that instance's owner, and the moment `up` gives up on the
 * boot. Without it a `up` killed before READY (kill -9, a crashed harness) left the dev entry and the watchdog both running.
 */
const ScratchBoot = Schema.Struct({
  devPid: Schema.Number,
  home: Schema.String,
  owner: ScratchOwner,
  startedAt: Schema.String,
  /** Epoch ms: after this, a dev entry that never printed READY is stopped instead of left behind. */
  deadlineAt: Schema.Number,
})

const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(ScratchState))
const decodeBoot = Schema.decodeUnknownEffect(Schema.fromJsonString(ScratchBoot))
const Ready = Schema.fromJsonString(Schema.Struct({ url: Schema.String, wsUrl: Schema.String, home: Schema.String }))

/** Scripted turns, answered in order by whichever process asks; no turn calls a provider. */
const scriptedTurns = Array.from({ length: 8 }, (_, index) => ({
  text: [`Scratch reply ${index + 1}: the scripted model answered without spending a token.`],
  usage: { inputTokens: 12, outputTokens: 14 },
}))

/** The shape `--turns` takes: a bare JSON array, as `NOTRECODE_SCRIPTED_MODEL` reads it. */
const ScriptFile = Schema.fromJsonString(Schema.Array(Schema.Unknown))

/**
 * Writes the script the sealed model reads. `--turns` names a JSON array of turns to replay instead of the default
 * replies: a `toolCalls` turn makes the agent draw a real tool row, which fixed text cannot. The named file is copied
 * byte for byte once it decodes.
 */
const prepareScript = Effect.fn('scratch script')(function* (options: { readonly turns: string | undefined; readonly scriptFile: string }) {
  const fs = yield* FileSystem.FileSystem
  if (options.turns === undefined) {
    yield* fs
      .writeFileString(options.scriptFile, `${JSON.stringify(scriptedTurns, null, 2)}\n`)
      .pipe(Effect.mapError(platformError('could not write the scripted turns', 'Check the scratch directory, then retry.')))
    return
  }
  const text = yield* fs
    .readFileString(options.turns)
    .pipe(
      Effect.mapError(() =>
        fail(
          `--turns ${options.turns} does not exist (or cannot be read)`,
          'Pass a JSON file of scripted turns, an array like [{"toolCalls":[{"name":"read","params":{"path":"README.md"}}]},{"text":["Done."]}], or drop --turns for the default replies.',
        ),
      ),
    )
  yield* Schema.decodeUnknownEffect(ScriptFile)(text).pipe(
    Effect.mapError(error =>
      fail(
        `--turns ${options.turns} is not a JSON array of turns: ${error.message}`,
        'Write a JSON array of {"text": [...]} and/or {"toolCalls": [...]} objects (see `NOTRECODE_SCRIPTED_MODEL`), or drop --turns for the default replies.',
      ),
    ),
  )
  yield* fs
    .copyFile(options.turns, options.scriptFile)
    .pipe(Effect.mapError(platformError(`could not copy --turns ${options.turns}`, 'Check both paths and their permissions, then retry.')))
})

/** The repository layout the scratch instance drives; resolved once from this module's location. */
const repoLayout = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = path.resolve(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..', '..', '..')

  return {
    root,
    webDirectory: path.join(root, 'apps', 'web'),
    dev: path.join(root, 'apps', 'web', 'src', 'dev.ts'),
    cli: path.join(root, 'apps', 'cli', 'src', 'main.ts'),
    results: path.join(root, 'verification', 'results', 'scratch'),
    featureMap: path.join(root, '.agents', 'skills', 'verify-notrecode', 'references', 'feature-map.md'),
  }
})

const fail = (message: string, hint: string) => new ScratchFailure({ message, hint })

const platformError =
  (what: string, hint = 'Check the path and permissions, then retry.') =>
  (error: { readonly message: string }) =>
    fail(`${what}: ${error.message}`, hint)

/**
 * The only environment a scratch process sees: no provider key, no `~/.notrecode`, no signed-in CLI profile. `HOME` is a
 * directory inside the scratch dir, so a CLI login probe finds nothing to adopt.
 */
const sealedEnvironment = Effect.fn('sealed environment')(function* (state: Pick<ScratchState, 'home' | 'user' | 'scriptFile'>) {
  const env = yield* (yield* Host).env

  const inherited = ['PATH', 'TMPDIR', 'LANG', 'TERM'].flatMap(name => {
    const value = env[name]
    return value === undefined ? [] : [[name, value] as const]
  })
  return {
    ...Object.fromEntries(inherited),
    HOME: state.user,
    NOTRECODE_HOME: state.home,
    NOTRECODE_SCRIPTED_MODEL: state.scriptFile,
    NOTRECODE_OPEN: '0',
    // A fresh home's first visit would open `?setup` by itself; a verification drives the app, and `--pass-env
    // NOTRECODE_WEB_SETUP_OPENS` with `first-visit` brings the setup page back.
    NOTRECODE_WEB_SETUP_OPENS: 'never',
    NO_COLOR: '1',
    CI: '1',
  }
})

/** What the seal sets itself: a pass may not replace them, or an instance could read a real home or a real login. */
const sealedNames: ReadonlySet<string> = new Set([
  'PATH',
  'TMPDIR',
  'LANG',
  'TERM',
  'HOME',
  'NOTRECODE_HOME',
  'NOTRECODE_SCRIPTED_MODEL',
  'NOTRECODE_OPEN',
  'NO_COLOR',
  'CI',
])

/**
 * `up --pass-env NAME[,NAME…]`: the caller's variables the server also gets, read from this shell. `secret:ALIAS` is
 * `NOTRECODE_SECRET_ALIAS`, the variable the server resolves that reference from. Values are never printed: a refusal
 * names the variable only.
 */
/**
 * The dev entry's arguments: an ephemeral port, the scratch home, and the project when `--project` named one (without
 * it the dev entry boots with no project, so the project-scoped built-ins, the file and shell tools, load nothing).
 */
const devArguments = (options: {
  readonly dev: string
  readonly home: string
  readonly keepConfig: boolean
  readonly project: string | undefined
  readonly host?: string | undefined
}) => [
  options.dev,
  '--port',
  '0',
  '--home',
  options.home,
  ...(options.keepConfig ? ['--keep-config'] : []),
  ...(options.project === undefined ? [] : ['--project', options.project]),
  ...(options.host === undefined ? [] : ['--host', options.host]),
]

const passedEnvironment = Effect.fn('scratch pass env')(function* (options: {
  readonly names: string | undefined
  readonly env: Readonly<Record<string, string | undefined>>
}) {
  const passed: Record<string, string> = {}
  const names = (options.names ?? '')
    .split(',')
    .map(name => name.trim())
    .filter(name => name !== '')
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the first refusal names its variable
  for (const name of names) {
    const variable = name.startsWith('secret:') ? `NOTRECODE_SECRET_${name.slice('secret:'.length).toUpperCase()}` : name
    if (sealedNames.has(variable))
      return yield* fail(
        `--pass-env ${variable}: the scratch seal sets it itself`,
        'Drop it from --pass-env: the instance keeps its own home, HOME and scripted model.',
      )
    const value = options.env[variable]
    if (value === undefined || value === '')
      return yield* fail(`--pass-env ${variable} is not set in this shell`, `Run \`export ${variable}=…\` (or drop it from --pass-env), then retry \`up\`.`)
    passed[variable] = value
  }

  return passed
})

/** `error: …` and `hint: …`, the two lines a refused `notre` command prints on stderr. */
const refusalLine = (output: string, label: string) =>
  output
    .split('\n')
    .find(line => line.startsWith(`${label}: `))
    ?.slice(label.length + 2)

/**
 * `up --config key=value` (repeatable): each setting goes through `notre config set` on the scratch home before the
 * server boots, so it is decoded by that setting's own Schema (a digit-only id stays text, a port becomes a number) and a
 * plugin configured at boot starts with it. The first unknown key or invalid value is refused by key. No value is ever
 * printed, since a value may be a secret reference: a refusal masks it.
 */
const seedConfig = Effect.fn('scratch seed config')(function* (options: {
  readonly entries: ReadonlyArray<string>
  readonly state: Pick<ScratchState, 'home' | 'user' | 'scriptFile' | 'project'>
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const layout = yield* repoLayout
  const env = yield* sealedEnvironment(options.state)
  const settings: Array<string> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one config file: writes stay in order, the first refusal stops
  for (const entry of options.entries) {
    const equals = entry.indexOf('=')
    const key = equals === -1 ? entry.trim() : entry.slice(0, equals).trim()
    if (equals <= 0 || key === '')
      return yield* fail(
        `--config ${key === '' ? '<missing key>' : key} is not key=value`,
        'Pass --config <key>=<value>, like --config chat-bridge.discordGuild=123456789012345678.',
      )
    const value = entry.slice(equals + 1)
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(host.execPath, [layout.cli, 'config', 'set', key, value], { cwd: options.state.project, env, extendEnv: false, stdin: 'ignore' }),
        )
        const [exitCode, stderr] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stderr)), Stream.runDrain(handle.stdout)], {
          concurrency: 'unbounded',
        })

        return { exitCode: Number(exitCode), stderr }
      }),
    ).pipe(Effect.mapError(platformError(`--config ${key}: could not run \`notre config set\``, 'Run `pnpm install`, then retry `up`.')))
    if (result.exitCode !== 0) {
      const masked = (text: string) => (value === '' ? text : text.replaceAll(value, '<value>'))
      const reason = refusalLine(result.stderr, 'error') ?? `notre config set exited ${result.exitCode}`
      return yield* fail(
        `--config ${key} was refused: ${masked(reason)}`,
        masked(refusalLine(result.stderr, 'hint') ?? `Check it with \`notre config search ${key}\`, then retry \`up\`.`),
      )
    }
    settings.push(key)
  }

  return settings
})

const stateFile = (dir: string) => Effect.map(Path.Path, path => path.join(dir, 'state.json'))

/** `owned:scratch/<dir>`: the leftover id an abandoned scratch home is listed under. */
const scratchOwnershipId = (dir: string) => `owned:scratch/${dir}`

/** The marker inside a scratch home carrying that id: the ledger deletes a folder only while it holds one. */
const scratchMarkerFile = (dir: string) => `${dir}/owner`

/** The installation ledger a scratch home is recorded in: `NOTRECODE_HOME`, else `$HOME/.notrecode`, else none. */
const ledgerHome = Effect.gen(function* () {
  const env = yield* (yield* Host).env

  const explicit = env['NOTRECODE_HOME']
  if (explicit !== undefined && explicit !== '') return Option.some(explicit)
  const home = env['HOME']
  return home === undefined || home === '' ? Option.none<string>() : Option.some(`${home}/.notrecode`)
})

/**
 * Records the scratch home in the installation's ownership ledger, under the pid of this verifier: an instance nobody
 * took down (a crashed run, a killed shell) then shows up in `notre leftovers` as an owned scratch directory carrying its
 * marker, instead of sitting in the temporary folder unnoticed. Started inside a thread's turn (`NOTRE_THREAD_ID`), the
 * record names that thread as its owner, so it stays while the thread is open and goes with the thread once archived. Removal deletes the folder only while that marker still
 * names the record. Only a caller with no installation at all (`NOTRECODE_HOME` and `HOME` both unset) has nowhere to
 * record; a home that exists but cannot be written is a failure the start rolls back, never a logged line.
 */
const recordOwnership = Effect.fn('scratch record ownership')(function* (state: { readonly dir: string; readonly devPid: number; readonly home?: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const thread = (yield* host.env)['NOTRE_THREAD_ID']
  const resolved = state.home === undefined ? yield* ledgerHome : Option.some(state.home)
  if (Option.isNone(resolved)) return Option.none<string>()
  const owners = makeOwners({ fs, path, home: resolved.value })
  const id = scratchOwnershipId(state.dir)
  const marker = scratchMarkerFile(state.dir)
  yield* fs
    .writeFileString(marker, `${id}\n`)
    .pipe(Effect.mapError(platformError(`could not write the ownership marker ${marker}`, 'Check that the scratch directory is writable, then retry.')))
  yield* owners
    .record({
      kind: 'scratch',
      key: state.dir,
      title: `scratch instance ${path.basename(state.dir)}`,
      detail: `a verification scratch notrecode instance at ${state.dir} (dev process group ${state.devPid})`,
      owner: {
        thread: thread === undefined || thread === '' ? null : thread,
        by: { id: 'verification', kind: 'service' },
        test: true,
        pid: host.pid,
        since: WallClock.currentTimeMillis(),
      },
      pid: null,
      command: null,
      path: state.dir,
      marker,
      processGroup: state.devPid,
    })
    .pipe(Effect.mapError(error => fail(error.message, error.hint ?? 'Check that the installation home is writable, then retry.')))

  return Option.some(id)
})

/** Drops the record of a scratch home this command took down, so a clean teardown leaves nothing in the ledger. */
const disown = (dir: string, home?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const resolved = home === undefined ? yield* ledgerHome : Option.some(home)
    if (Option.isNone(resolved)) return
    const owners = makeOwners({ fs, path, home: resolved.value })
    yield* owners.forget(scratchOwnershipId(dir))
  }).pipe(Effect.ignore)

const readState = Effect.fn('state read')(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const file = yield* stateFile(dir)
  const text = yield* fs
    .readFileString(file)
    .pipe(
      Effect.mapError(() =>
        fail(`no scratch instance at ${dir} (${file} is missing)`, 'Start one with `node verification/src/scratch/main.ts up`, or pass the --dir it printed.'),
      ),
    )
  return yield* decodeState(text).pipe(
    Effect.mapError(error => fail(`${file} is not a scratch state: ${error.message}`, 'Run `down --dir` on it, then `up` again.')),
  )
})

/** Where `up` records the instance before it can write a state: <dir>/boot.json. */
const bootFile = (dir: string) => `${dir}/boot.json`

const readBoot = Effect.fn('scratch boot read')(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const file = bootFile(dir)
  const text = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(() => fail(`no boot record at ${file}`, 'Start the instance again with `up`: the file is written before the dev entry starts.')))

  return yield* decodeBoot(text).pipe(
    Effect.mapError(error => fail(`${file} is not a scratch boot record: ${error.message}`, 'Remove it and start the instance again with `up`.')),
  )
})

/** How long past `--ready-timeout-ms` a boot may take before the watchdog stops the dev entry `up` never saw READY from. */
const bootMarginMs = 60_000

const tailOf = (text: string, lines = 15) => text.trim().split('\n').slice(-lines).join('\n')

/**
 * What the spawned shell runs: the watchdog in the background, then the dev entry in the foreground, `exec`'d so it stays
 * the process group leader whose pid the state records. The watchdog shares the group, so `down`'s group signal stops it
 * with the server, and it stops the server on its own once this instance is abandoned (`watch.ts`).
 */
const launchScript = '"$1" "$2" </dev/null >/dev/null 2>&1 & shift 2; exec "$@" >"$NOTRECODE_VERIFY_LOG" 2>&1'

/**
 * Starts the dev entry detached (its own process group, output in `dev.log`) and resolves once it printed `READY`. The
 * wait is on the log file's change events, raced against the process exiting.
 */
const up = Effect.fn('scratch up')(function* (options: {
  readonly evidence: string | undefined
  readonly readyTimeoutMs: number
  /** A JSON array of turns to replay instead of the default replies, so a tool call can be scripted. */
  readonly turns: string | undefined
  /** `--pass-env NAME[,NAME…]`: variables (or `secret:ALIAS`) from this shell the server also gets, never printed. */
  readonly passEnv?: string | undefined
  /** `--config key=value`, repeatable: settings written into the scratch home through `notre config set` before boot. */
  readonly config?: ReadonlyArray<string> | undefined
  /** `--owner <pid>`: the process the instance belongs to; defaults to the nearest caller that is not a `sh -c` wrapper. */
  readonly owner?: number | undefined
  /** `--lease-minutes`: how long the instance lives after its last scratch command. */
  readonly leaseMs?: number | undefined
  /** `--project <dir>`: the folder the dev entry boots on, so the project-scoped built-ins load. */
  readonly project?: string | undefined
  /** `--host <address>`: the address the instance binds instead of loopback, e.g. this machine's Tailscale IP. */
  readonly host?: string | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const layout = yield* repoLayout
  const owner = yield* ownerOf({ explicit: options.owner })
  const project = options.project === undefined ? undefined : path.resolve(options.project)
  if (project !== undefined && !(yield* fs.exists(project).pipe(Effect.orElseSucceed(() => false))))
    return yield* new ScratchFailure({ message: `--project ${options.project} does not exist`, hint: 'Name an existing folder: the server boots on it.' })
  // Canonical path: on macOS `/var/…` and `/private/var/…` name the same directory but compare differently.
  const created = yield* fs.makeTempDirectory({ prefix: 'notrecode-verify-' }).pipe(Effect.mapError(platformError('could not create the scratch directory')))
  const dir = yield* fs.realPath(created).pipe(Effect.mapError(platformError('could not resolve the scratch directory')))
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const partial = {
    dir,
    home: path.join(dir, 'home'),
    project: path.join(dir, 'project'),
    user: path.join(dir, 'user'),
    scriptFile: path.join(dir, 'turns.json'),
    log: path.join(dir, 'dev.log'),
    evidence: path.resolve(options.evidence ?? path.join(layout.results, stamp)),
  }
  const prepare = Effect.gen(function* () {
    for (const directory of [partial.home, partial.project, partial.user, partial.evidence]) yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(partial.log, '')
  }).pipe(Effect.mapError(platformError(`could not prepare ${dir}`)))
  // A bad --turns file fails here, before the dev entry starts; the half-made scratch dir never outlives the attempt.
  yield* prepare.pipe(
    Effect.andThen(prepareScript({ turns: options.turns, scriptFile: partial.scriptFile })),
    Effect.onError(() => fs.remove(dir, { recursive: true }).pipe(Effect.ignore)),
  )

  const ready = yield* Deferred.make<typeof Ready.Type>()
  const scan = fs.readFileString(partial.log).pipe(
    Effect.map(text => text.split('\n').find(line => line.startsWith('READY '))),
    Effect.flatMap(line =>
      line === undefined
        ? Effect.void
        : Schema.decodeUnknownEffect(Ready)(line.slice('READY '.length)).pipe(Effect.flatMap(value => Deferred.succeed(ready, value))),
    ),
    Effect.ignore,
  )
  yield* fs.watch(partial.log).pipe(
    Stream.runForEach(() => scan),
    Effect.ignore,
    Effect.forkScoped,
  )

  const passed = yield* passedEnvironment({ names: options.passEnv, env: yield* host.env }).pipe(
    Effect.tap(() => seedConfig({ entries: options.config ?? [], state: partial })),
    Effect.tapError(() => fs.remove(dir, { recursive: true }).pipe(Effect.ignore)),
  )
  const env = { ...(yield* sealedEnvironment(partial)), ...passed }
  // The start runs in its own scope: on success `unref` hands the instance over, so closing it kills nothing, and on any
  // failure closing it stops the group this attempt spawned instead of detaching a process nobody can name.
  return yield* Effect.scoped(
    Effect.gen(function* () {
      // `exec` makes node the group leader whose pid we record; the shell only starts the watchdog beside it (same
      // process group, so `down` stops both) and redirects the dev entry's output to the log.
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(
            '/bin/sh',
            [
              '-c',
              launchScript,
              'sh',
              host.execPath,
              path.join(import.meta.dirname, 'watch.ts'),
              host.execPath,
              ...devArguments({ dev: layout.dev, home: partial.home, keepConfig: (options.config ?? []).length > 0, project, host: options.host }),
            ],
            {
              cwd: layout.webDirectory,
              env: { ...env, NOTRECODE_VERIFY_LOG: partial.log, NOTRECODE_SCRATCH_DIR: dir },
              extendEnv: false,
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
              detached: true,
            },
          ),
        )
        .pipe(Effect.mapError(platformError('could not start the dev entry', 'Run `node apps/web/src/dev.ts --port 0 --home <dir>` by hand to see why.')))
      const devPid = Number(handle.pid)
      // Before READY there is no state to read: the watchdog gets the leader, the owner and the boot bound here, so a
      // `up` that dies in this window leaves nothing running.
      const bootedAt = yield* Clock.currentTimeMillis
      yield* fs
        .writeFileString(
          bootFile(dir),
          `${JSON.stringify(
            {
              devPid,
              home: partial.home,
              owner,
              startedAt: new Date(bootedAt).toISOString(),
              deadlineAt: bootedAt + options.readyTimeoutMs + bootMarginMs,
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        )
        .pipe(Effect.mapError(platformError(`could not write the boot record ${bootFile(dir)}`, 'Check that the scratch directory is writable, then retry.')))
      const body = Effect.gen(function* () {
        yield* scan
        const started = yield* Effect.raceFirst(
          Deferred.await(ready).pipe(Effect.map(value => Option.some(value))),
          handle.exitCode.pipe(
            Effect.map(() => Option.none<typeof Ready.Type>()),
            Effect.orElseSucceed(() => Option.none<typeof Ready.Type>()),
          ),
        ).pipe(
          // A cold Vite start on a loaded machine (12 agents) takes tens of seconds; the bound only catches a hung start.
          Effect.timeoutOption(`${options.readyTimeoutMs} millis`),
          Effect.map(Option.flatten),
        )
        if (Option.isNone(started)) {
          const log = yield* fs.readFileString(partial.log).pipe(Effect.orElseSucceed(() => ''))
          return yield* fail(
            `the dev entry did not print READY within ${options.readyTimeoutMs} ms. Last log lines:\n${tailOf(log)}`,
            'Fix what the log names (a missing dependency: `pnpm install`), or raise --ready-timeout-ms on a loaded machine.',
          )
        }
        const state: ScratchState = {
          ...partial,
          url: started.value.url,
          wsUrl: started.value.wsUrl,
          devPid,
          startedAt: new Date().toISOString(),
          owner,
          leaseMs: options.leaseMs ?? defaultLeaseMs,
        }
        // State and ownership are written before `unref` detaches the process: an instance no state file and no ledger
        // row names is one `down` can never find again, so a publication failure rolls the attempt back.
        yield* fs
          .writeFileString(yield* stateFile(dir), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
          .pipe(Effect.mapError(platformError('could not write the state file')))
        yield* renew({ dir })
        yield* recordOwnership({ dir, devPid })
        // The instance must outlive this command: `unref` keeps the scope's release from killing its process group.
        yield* handle.unref

        return state
      })
      return yield* body.pipe(
        Effect.catchTag('ScratchFailure', error =>
          Effect.gen(function* () {
            const { stopped } = yield* stopGroup(devPid)
            // Roll back only what this attempt made: the directory goes only once its process group is proven gone,
            // otherwise the log stays as the diagnosis for the process that is still running.
            if (stopped) yield* fs.remove(dir, { recursive: true }).pipe(Effect.ignore)
            return yield* fail(
              stopped
                ? `${error.message} (this attempt was rolled back: process group ${devPid} stopped, ${dir} removed)`
                : `${error.message} (this attempt could not be rolled back: process group ${devPid} is still running, ${dir} and its log are kept)`,
              error.hint,
            )
          }),
        ),
      )
    }),
  )
})

interface ProcessLine {
  readonly pid: number
  readonly ppid: number
  readonly command: string
}

/** `ps -axo pid=,ppid=,command=` output, one entry per process. */
const parseProcesses = (listing: string): ReadonlyArray<ProcessLine> =>
  listing.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line)
    return match === null ? [] : [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] ?? '' }]
  })

const shellWrapper = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+(?:-\S+\s+)*-c\s/u

/**
 * The processes a teardown must find gone: every one whose command line names `dir`, except the verifier itself, the
 * shells that launched it (`bash -c "… down --dir <dir>"` names the dir too), what it spawned (`ps`), and any
 * `sh -c` wrapper, which only names the dir in its script text; whatever such a wrapper started is still listed.
 */
const strayProcesses = (options: { readonly processes: ReadonlyArray<ProcessLine>; readonly self: number; readonly dir: string }) => {
  const parentOf = new Map(options.processes.map(entry => [entry.pid, entry.ppid] as const))
  const own = new Set<number>([options.self])
  for (let pid = parentOf.get(options.self); pid !== undefined && pid > 1 && !own.has(pid); pid = parentOf.get(pid)) own.add(pid)
  const descendsFromSelf = (pid: number): boolean => {
    for (let current: number | undefined = pid; current !== undefined && current > 1; current = parentOf.get(current)) if (current === options.self) return true
    return false
  }
  return options.processes.filter(
    entry => entry.command.includes(options.dir) && !own.has(entry.pid) && !descendsFromSelf(entry.pid) && !shellWrapper.test(entry.command),
  )
}

/**
 * `ps -axo pid=,ppid=,command=` output, one entry per process. Its exit status is part of the answer: an empty listing
 * from a `ps` that failed proves nothing, and no teardown may read it as "nothing is left".
 */
const listProcesses = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner
    .spawn(ChildProcess.make('ps', ['-axo', 'pid=,ppid=,command='], { stdin: 'ignore' }))
    .pipe(Effect.mapError(platformError('could not list processes', 'Check that `ps` is on PATH, then retry.')))
  const [code, listing] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 2 })
  if (Number(code) !== 0)
    return yield* fail(
      `could not list processes: \`ps\` exited ${code}`,
      'Check that `ps -axo pid=,ppid=,command=` works here, then retry: a scan that cannot be read proves nothing.',
    )

  return parseProcesses(listing)
}).pipe(Effect.scoped)

/**
 * A killed leader stays in `ps` until its parent reaps it, with no command line left: `[node] <defunct>` where the kernel
 * writes one, `(node)` on macOS. It runs nothing, so it is gone for every caller that would signal it.
 */
const defunct = (command: string) => command.includes('<defunct>') || /^\([^)]*\)$/u.test(command.trim())

/** Why the recorded leader is not provably this scratch's dev entry, or `undefined` when it is. */
const leaderDoubt = (options: { readonly processes: ReadonlyArray<ProcessLine>; readonly devPid: number; readonly dev: string; readonly home: string }) => {
  const leader = options.processes.find(entry => entry.pid === options.devPid)
  if (leader === undefined || defunct(leader.command)) return `recorded dev process ${options.devPid} is gone`
  // The exact `--home <dir>` pair, not a prefix: a recycled pid, another scratch's dev entry or a stand-in is not this
  // instance, and signalling one of those is how a teardown takes down somebody else's server.
  const args = leader.command.split(/\s+/u)
  const at = args.indexOf('--home')
  if (!leader.command.includes(options.dev) || at === -1 || args[at + 1] !== options.home)
    return `recorded dev process ${options.devPid} no longer runs ${options.dev} --home ${options.home}`
  return undefined
}

/** Process lines that name `dir`, apart from this verifier's own: what a complete teardown must leave empty. */
const leftovers = Effect.fn('scratch leftovers')(function* (dir: string) {
  const processes = yield* listProcesses

  return strayProcesses({ processes, self: (yield* Host).pid, dir }).map(entry => `${entry.pid} ${entry.command}`)
})

/** A group this command did not start has no exit signal to await: poll it, bounded. */
const waitGroupGone = Effect.fn('scratch group gone')(function* (pid: number, timeout: Duration.Input) {
  const host = yield* Host
  return yield* host
    .isGroupAlive(pid)
    .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: running => !running }), Effect.timeoutOption(timeout), Effect.map(Option.isSome))
})

/**
 * Stops one process group: SIGTERM, wait, SIGKILL what is left, wait again. Both the start's rollback and `down` use it,
 * so a group is only ever reported stopped once nothing answers for it.
 */
const stopGroup = Effect.fn('scratch stop group')(function* (pid: number) {
  const host = yield* Host
  const signalled = yield* host.isGroupAlive(pid)
  if (signalled) yield* host.signalGroup({ pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
  const polite = yield* waitGroupGone(pid, '15 seconds')
  if (!polite) yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
  const stopped = polite || (yield* waitGroupGone(pid, '10 seconds'))

  return { signalled, killed: !polite, stopped }
})

interface DownReport {
  readonly dir: string
  readonly signalled: boolean
  readonly killed: boolean
  readonly removed: boolean
  readonly leftovers: ReadonlyArray<string>
}

/**
 * Stops the process group, proves nothing naming the directory survives, then removes it. Every refusal keeps the state
 * file and the ledger row, so the same `down --dir` retries it; nothing is ever signalled because a scan found it.
 */
const down = Effect.fn('scratch down')(function* (options: { readonly dir: string; readonly dryRun: boolean }) {
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  const layout = yield* repoLayout
  const state = yield* readState(options.dir)
  if (options.dryRun) return { dir: state.dir, signalled: false, killed: false, removed: false, leftovers: [] } satisfies DownReport
  if (yield* host.isGroupAlive(state.devPid)) {
    const doubt = leaderDoubt({ processes: yield* listProcesses, devPid: state.devPid, dev: layout.dev, home: state.home })
    if (doubt !== undefined)
      return yield* fail(
        `refusing to stop ${state.dir}: ${doubt}`,
        `Nothing was signalled and the scratch state was kept. List what names ${state.dir} with \`ps -axo pid=,ppid=,command=\`, stop exactly those PIDs by hand (never by pattern), then run \`down --dir ${state.dir}\` again.`,
      )
  }
  const { signalled, killed, stopped } = yield* stopGroup(state.devPid)
  if (!stopped)
    return yield* fail(
      `the dev process group ${state.devPid} survived SIGTERM and SIGKILL`,
      `Find it with \`ps -axo pid=,ppid=,command=\`, stop it by hand, then run \`down --dir ${state.dir}\` again: its state and ledger row are kept.`,
    )
  // Attribution before deletion: a survivor keeps the state and the ledger row that the next `down` needs.
  const left = yield* leftovers(state.dir)
  if (left.length > 0)
    return yield* fail(
      `teardown left ${left.length} process(es) or the directory behind:\n${left.join('\n')}`,
      `Stop exactly these PIDs (never by pattern), then run \`down --dir ${state.dir}\` again: its state and ledger row are kept until the teardown is proven.`,
    )
  yield* fs.remove(state.dir, { recursive: true }).pipe(Effect.mapError(platformError(`could not remove ${state.dir}`)))
  const removed = !(yield* fs.exists(state.dir))
  if (!removed)
    return yield* fail(
      `could not remove ${state.dir}`,
      `Check the permissions of ${state.dir}, then run \`down --dir ${state.dir}\` again: its ledger row is kept until the directory is gone.`,
    )
  // Nothing outlives its owner here any more: the ledger row goes with the directory it named.
  yield* disown(state.dir)

  return { dir: state.dir, signalled, killed, removed, leftovers: left } satisfies DownReport
})

/** Callers that only pass a command on and exit with it: `sh -c` wrappers and package-script runners are never the owner. */
const passThrough = /^(?:\S*\/)?(?:(?:ba|z|da|k)?sh\s+(?:-\S+\s+)*-c\s|(?:pnpm|npm|npx|yarn)(?:\s|$)|\S*node\s+--run\s)/u

/**
 * The process an instance belongs to: `explicit` when given, else the nearest ancestor of `self` that is not a
 * pass-through (an agent's tool call is `agent → bash -c → node main.ts up`: the agent owns it).
 */
const ownerFromProcesses = (options: { readonly processes: ReadonlyArray<ProcessLine>; readonly self: number; readonly explicit: number | undefined }) => {
  const byPid = new Map(options.processes.map(entry => [entry.pid, entry] as const))
  if (options.explicit !== undefined) return byPid.get(options.explicit)
  const seen = new Set<number>([options.self])
  for (let entry = byPid.get(byPid.get(options.self)?.ppid ?? 0); entry !== undefined && entry.pid > 1 && !seen.has(entry.pid); entry = byPid.get(entry.ppid)) {
    seen.add(entry.pid)
    if (!passThrough.test(entry.command)) return entry
  }
  return undefined
}

const ownerOf = Effect.fn('scratch owner')(function* (options: { readonly explicit?: number | undefined }) {
  const found = ownerFromProcesses({ processes: yield* listProcesses, self: (yield* Host).pid, explicit: options.explicit })
  if (found === undefined)
    return yield* fail(
      options.explicit === undefined ? 'no caller process to own the scratch instance' : `--owner ${options.explicit} is not a running process`,
      'Pass --owner <pid> of the process that will run `down` (your agent or shell): a crashed owner is how `gc` knows the instance is abandoned.',
    )

  return { pid: found.pid, command: found.command } satisfies ScratchOwner
})

const leaseFile = (dir: string) => `${dir}/lease`

/** Marks the instance as in use now (or at `now`): every scratch command that names it renews the lease. */
const renew = Effect.fn('scratch renew')(function* (options: { readonly dir: string; readonly now?: number }) {
  const fs = yield* FileSystem.FileSystem
  const now = options.now ?? (yield* Clock.currentTimeMillis)
  yield* fs
    .writeFileString(leaseFile(options.dir), `${now}\n`)
    .pipe(Effect.mapError(platformError(`could not renew the lease of ${options.dir}`, 'Check that the scratch directory still exists, then retry.')))

  return now
})

/** Why an instance is abandoned, or `undefined` while its owner runs and its lease holds. */
const abandonment = (options: {
  readonly state: ScratchState
  readonly processes: ReadonlyArray<ProcessLine>
  readonly renewedAt: number | undefined
  readonly now: number
}) => {
  const owner = options.state.owner
  if (owner !== undefined && options.processes.find(entry => entry.pid === owner.pid)?.command !== owner.command)
    return `owner ${owner.pid} (${owner.command.slice(0, 80)}) is gone`
  const leaseMs = options.state.leaseMs ?? defaultLeaseMs
  const renewedAt = options.renewedAt ?? Date.parse(options.state.startedAt)
  const idle = options.now - (Number.isNaN(renewedAt) ? 0 : renewedAt)
  if (idle > leaseMs) return `lease expired (unused for ${Math.round(idle / 60_000)} min, lease ${Math.round(leaseMs / 60_000)} min)`
  return undefined
}

/** Where `up` makes its scratch directories: the temporary folder Node's `os.tmpdir()` reads. */
const tmpRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const env = yield* (yield* Host).env
  const tmp = (env['TMPDIR'] ?? '/tmp').replace(/(.)\/+$/u, '$1')
  return yield* fs.realPath(tmp).pipe(Effect.orElseSucceed(() => tmp))
})

interface Reaped {
  readonly dir: string
  readonly devPid: number
  readonly reason: string
  /** `true` once `down` stopped its group and removed it; a refusal keeps the instance and says why. */
  readonly reaped: boolean
  readonly problem: string | undefined
}

/**
 * Every scratch instance under the temporary folder whose owner is gone or whose lease ran out, taken down through the
 * same `down` (which proves the recorded leader is that instance's dev entry before it signals its group). An instance
 * without a readable state file is not judged: nothing proves what it runs.
 */
const gc = Effect.fn('scratch gc')(function* (options: { readonly tmp?: string | undefined; readonly dryRun: boolean }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = options.tmp ?? (yield* tmpRoot)
  const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const processes = yield* listProcesses
  const now = yield* Clock.currentTimeMillis
  const found: Array<Reaped> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one teardown at a time, each proven before the next
  for (const name of names.filter(each => each.startsWith('notrecode-verify-')).sort()) {
    const dir = path.join(root, name)
    const state = yield* readState(dir).pipe(Effect.option)
    if (Option.isNone(state)) continue
    const renewed = yield* fs.readFileString(leaseFile(dir)).pipe(
      Effect.map(text => Number.parseInt(text.trim(), 10)),
      Effect.orElseSucceed(() => Number.NaN),
    )
    const reason = abandonment({ state: state.value, processes, renewedAt: Number.isNaN(renewed) ? undefined : renewed, now })
    if (reason === undefined) continue
    if (options.dryRun) {
      found.push({ dir, devPid: state.value.devPid, reason, reaped: false, problem: undefined })
      continue
    }
    const result = yield* down({ dir, dryRun: false }).pipe(Effect.result)
    found.push({
      dir,
      devPid: state.value.devPid,
      reason,
      reaped: result._tag === 'Success',
      problem: result._tag === 'Success' ? undefined : 'hint' in result.failure ? `${result.failure.message} → ${result.failure.hint}` : result.failure.message,
    })
  }

  return found
})

interface DoctorLine {
  readonly ok: boolean
  readonly what: string
  readonly fix: string
}

/** Read-only: is the instance up, served, and sealed onto the scripted model? */
const doctor = Effect.fn('scratch doctor')(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  const state = yield* readState(dir)
  const lines: Array<DoctorLine> = []
  const alive = yield* host.isGroupAlive(state.devPid)
  lines.push({ ok: alive, what: `dev process group ${state.devPid} is running`, fix: `Read ${state.log}; run \`down --dir ${dir}\` then \`up\`.` })
  const page = yield* HttpClient.get(state.url).pipe(
    Effect.flatMap(response => Effect.map(response.text, text => response.status === 200 && text.includes('notrecode-ws'))),
    Effect.provide(FetchHttpClient.layer),
    Effect.orElseSucceed(() => false),
  )
  lines.push({ ok: page, what: `${state.url} serves the app with its transport meta tags`, fix: `Read ${state.log}; the Vite server is not answering.` })
  const config = yield* fs.exists(`${state.home}/config.json`).pipe(Effect.orElseSucceed(() => false))
  lines.push({ ok: config, what: `NOTRECODE_HOME ${state.home} holds the dev config`, fix: 'The dev entry did not write its config; restart the instance.' })
  const scripted = (yield* fs.readFileString(state.log).pipe(Effect.orElseSucceed(() => ''))).includes('scripted: true')

  lines.push({
    ok: scripted,
    what: 'the kernel booted on the scripted model (no provider, no tokens)',
    fix: `NOTRECODE_SCRIPTED_MODEL was not read; check ${state.scriptFile}.`,
  })
  return { state, lines }
})

/** One scratch instance's lifecycle and the sealed environment every process it starts runs in. */
export class Scratch {
  static readonly layout = repoLayout
  static readonly scriptedTurns = scriptedTurns
  static readonly prepareScript = prepareScript
  static readonly sealedEnvironment = sealedEnvironment
  static readonly passedEnvironment = passedEnvironment
  static readonly devArguments = devArguments
  static readonly seedConfig = seedConfig
  static readonly stateFile = stateFile
  static readonly readState = readState
  static readonly up = up
  static readonly down = down
  static readonly doctor = doctor
  static readonly gc = gc
  static readonly renew = renew
  static readonly ownerOf = ownerOf
  static readonly ownerFromProcesses = ownerFromProcesses
  static readonly leftovers = leftovers
  static readonly scratchOwnershipId = scratchOwnershipId
  static readonly scratchMarkerFile = scratchMarkerFile
  static readonly recordOwnership = recordOwnership
  static readonly disown = disown
  static readonly parseProcesses = parseProcesses
  static readonly strayProcesses = strayProcesses
  static readonly listProcesses = listProcesses
  static readonly leaderDoubt = leaderDoubt
  static readonly abandonment = abandonment
  static readonly leaseFile = leaseFile
  static readonly launchScript = launchScript
  static readonly bootFile = bootFile
  static readonly readBoot = readBoot
}
