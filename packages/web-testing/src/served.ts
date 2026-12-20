import { Cause, Deferred, type Duration, Effect, FileSystem, Option, Path, Queue, Ref, Result, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner, CommandLine } from 'effect/process'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import type { SerializedTurn } from '@notrecode/models/settings'
import { inject } from 'vitest'
import { checkout } from './checkout.ts'
import { launchBrowser } from './engine.ts'
import { scriptedTurns } from './scripted.ts'
import type { Viewport } from './viewports.ts'
import { stopSupervisorOnClose } from './scratch-supervisor.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

declare module 'vitest' {
  interface ProvidedContext {
    /** The run's directory for the one `notre` bundle the served web proofs share (`servedBundle`), from the system project's `apps/web/test/served-bundle-global.ts`. */
    readonly servedBundleRun: string
  }
}

/**
 * A real `notre serve` from a built CLI bundle, for the browser proofs that need the owner's own view: the owner signs in
 * with a `web.login` link minted from the credential the server wrote, so every owner-only operation answers as it does
 * for the person at their own machine (the dev host's static token is a participant, never the owner).
 */

const spawn = Effect.fn('served child spawn')(function* (options: {
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  /** A private stdin pipe the caller keeps the writer of, or `ignore` for the ordinary closed stdin. */
  readonly stdin?: 'ignore' | { readonly stream: Stream.Stream<Uint8Array>; readonly endOnDone?: boolean }
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(
    ChildProcess.make(globalThis.process.execPath, options.args, {
      cwd: options.cwd,
      env: { ...options.env, NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '' },
      extendEnv: false,
      stdin: options.stdin ?? 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  )
})

/**
 * The first line a child prints that starts with `prefix` — its address, its `READY` line — with its outputs drained for
 * as long as it runs: a child nobody reads blocks on its own pipe once the buffer fills, so a fixture that took the first
 * line and stopped reading would hang the process it launched instead of the assertion that follows.
 */
const announced = Effect.fn('served child announce')(function* (child: ChildProcessSpawner.ChildProcessHandle, prefix: string) {
  const line = yield* Deferred.make<string>()
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(candidate => (candidate.startsWith(prefix) ? Deferred.succeed(line, candidate).pipe(Effect.asVoid) : Effect.void)),
    Effect.forkScoped,
  )
  return yield* Effect.raceFirst(Deferred.await(line).pipe(Effect.map(Option.some)), child.exitCode.pipe(Effect.map(() => Option.none<string>())))
})

class BundleStillBuilding extends Schema.TaggedError<BundleStillBuilding>()('BundleStillBuilding', { directory: Schema.String, hint: Schema.String }) {}

/** The build itself; a failure, a defect or an interruption leaves `failed` so the files waiting on it stop at once. */
const buildInto = (run: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = path.join(run, 'home')
    yield* fs.makeDirectory(home)
    const child = yield* spawn({
      args: [(yield* checkout).cliBuild, '--no-binaries', '--out-dir', path.join(run, 'bundle')],
      cwd: home,
      env: { HOME: home, NOTRECODE_HOME: home, NOTRECODE_OPEN: '0' },
    })
    yield* child.stdout.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const stderr = yield* child.stderr.pipe(Stream.decodeText, Stream.mkString)
    const code = Number(yield* child.exitCode)
    if (code !== 0) return yield* Effect.die(new Error(`the CLI bundle build exited ${code}: ${stderr}`))
    yield* fs.writeFileString(path.join(run, 'ready'), '')
  }).pipe(
    Effect.scoped,
    Effect.onError(cause =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.writeFileString(path.join(run, 'failed'), Cause.pretty(cause))
      }).pipe(Effect.ignore),
    ),
  )

/**
 * The bundle every served proof of this run serves, built once: `--no-web` would drop the UI, so a passing serve proves the
 * assets rode along. Each file used to build its own copy, and every build embeds the web UI behind the one
 * `apps/web/dist` lock (`apps/cli/web-assets.ts`): two files in parallel queued on it, and a loaded machine ran the second
 * past the lock's minute and failed it. The system project's `globalSetup` (`served-bundle-global.ts`) gives the run one
 * directory outside the checkout; the first file to claim its `build` (`mkdir`) builds there, the others wait for its
 * `ready`, or its `failed` with the build's error. A project without that setup builds into this test's own scratch.
 * Returns the directory that holds `notre.mjs`.
 */
export const servedBundle = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const shared = Option.fromNullishOr(inject('servedBundleRun'))
  const run = path.join(Option.isSome(shared) ? shared.value : yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-bundle-' }), 'build')
  const bundle = path.join(run, 'bundle')
  const claimed = yield* fs.makeDirectory(run).pipe(
    Effect.as(true),
    Effect.catchIf(
      error => error.reason._tag === 'AlreadyExists',
      () => Effect.succeed(false),
    ),
  )
  if (claimed) {
    yield* buildInto(run)
    return bundle
  }
  const settled = Effect.gen(function* () {
    if (yield* fs.exists(path.join(run, 'failed')))
      return yield* Effect.die(new Error(`the run's CLI bundle build failed in another test file: ${yield* fs.readFileString(path.join(run, 'failed'))}`))
    if (!(yield* fs.exists(path.join(run, 'ready'))))
      return yield* new BundleStillBuilding({
        directory: run,
        hint: 'Wait for the test file building the CLI bundle to finish, or remove the run folder it left.',
      })
  })
  // Five minutes bounds a build queued behind other web builds on a loaded machine, inside the proofs' seven-minute budget.
  yield* settled.pipe(
    Effect.retry({ while: error => error._tag === 'BundleStillBuilding', schedule: Schedule.spaced('200 millis'), times: 1500 }),
    Effect.catchTag('BundleStillBuilding', error => Effect.die(new Error(`no test file finished building the run's CLI bundle in ${error.directory}`))),
  )

  return bundle
})

/** `vite build` of this tree into `outDir`, as `NOTRECODE_WEB_DIST` serves one. */
export const buildWeb = Effect.fn('web bundle build')(function* (outDir: string) {
  const child = yield* ChildProcess.make(globalThis.process.execPath, [(yield* checkout).webBuild, '--out-dir', outDir], {
    extendEnv: true,
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const code = yield* child.exitCode
  if (Number(code) !== 0) return yield* Effect.die(new Error(`the web build exited ${String(code)}`))
})

/**
 * A served home's config whose first visit stays on the app (`web.setupOpens: never`): a brand-new installation would
 * open the setup page by itself, and these suites drive the shell. `setup-first-visit.system.test.ts` proves the default.
 */
export const setupLeft = <C extends object>(config: C & { readonly plugins?: { readonly builtin?: object } }) => ({
  ...config,
  plugins: { ...config.plugins, builtin: { ...config.plugins?.builtin, web: { config: { setupOpens: 'never' } } } },
})

/**
 * `notre serve` prints its address on stdout once bound; stderr is drained so the server never blocks on a pipe.
 *
 * `ownerPipe` asks for the test-only owner pipe (`NOTRECODE_TEST_OWNER_PIPE=1`, `apps/cli/src/commands/serve.ts`): this
 * fixture then hands the server a private stdin pipe whose writer it keeps, and `closeOwnerPipe` closes it the way the
 * dying test worker's file descriptor would. Without it the server gets the ordinary closed stdin, unchanged.
 */
export const startServe = Effect.fn('serve start')(function* (options: {
  readonly bundle: string
  readonly home: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly ownerPipe?: boolean
}) {
  // The queue the pipe reads from: ending it is what a dying launcher's file descriptor does to the server's stdin.
  const owner =
    options.ownerPipe === true
      ? yield* Effect.map(Queue.unbounded<Uint8Array, Cause.Done>(), queue => ({ queue, close: Queue.end(queue).pipe(Effect.asVoid) }))
      : undefined
  const base = { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0' }
  const env = owner === undefined ? base : { ...base, NOTRECODE_TEST_OWNER_PIPE: '1' }
  yield* stopSupervisorOnClose({ home: options.home, cli: options.bundle })
  // The suites written against the Settings dialog keep it (a tab is the default), as the dev sessions do; and they drive
  // the shell, which a fresh home's first visit would leave for `?setup`.
  for (const [key, value] of [
    ['web.settingsOpensIn', 'overlay'],
    ['web.setupOpens', 'never'],
  ] as const) {
    const preference = yield* spawn({ args: [options.bundle, 'config', 'set', key, value], cwd: options.cwd, env: base })
    yield* preference.stdout.pipe(Stream.runDrain, Effect.forkScoped)
    yield* preference.stderr.pipe(Stream.runDrain, Effect.forkScoped)
    const preferred = yield* preference.exitCode
    if (Number(preferred) !== 0) return yield* Effect.die(new Error(`notre config set ${key} exited ${preferred}`))
  }
  const child = yield* spawn({
    args: [options.bundle, 'serve', '--port', '0'],
    cwd: options.cwd,
    env,
    stdin: owner === undefined ? 'ignore' : { stream: Stream.fromQueue(owner.queue), endOnDone: true },
  })
  yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
  const line = yield* announced(child, 'http://')
  if (Option.isNone(line)) return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address`))

  return { child, url: line.value, closeOwnerPipe: owner?.close ?? Effect.void }
})

/**
 * The launcher a bundle proof spawns so it can die on its own: a subprocess that holds the server's stdin pipe and
 * prints `READY <url> <pid>`. Its environment is passed down to the server unchanged, so the caller sets
 * `NOTRECODE_TEST_OWNER_PIPE=1` and the fixture's own home there. Killing it closes the write end of that pipe, exactly as
 * a dying test worker would, while the server keeps its own pid (nothing here matches processes or guesses ports).
 */
const launcherProgram = `
import { Deferred, Effect, Queue, Stream } from 'effect'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { ChildProcess } from 'effect/process'

const [bundle, serverCwd] = process.argv.slice(1)
const program = Effect.gen(function* () {
  const pipe = yield* Queue.unbounded()
  const child = yield* ChildProcess.make(process.execPath, [bundle, 'serve', '--port', '0'], {
    cwd: serverCwd,
    env: { ...process.env },
    extendEnv: false,
    stdin: { stream: Stream.fromQueue(pipe), endOnDone: true },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const endpoint = yield* Deferred.make()
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(endpoint, line).pipe(Effect.asVoid) : Effect.void)),
    Effect.forkScoped,
  )
  const first = yield* Effect.raceFirst(
    Deferred.await(endpoint).pipe(Effect.map(line => ({ line, exited: false }))),
    child.exitCode.pipe(Effect.map(code => ({ line: 'the server exited ' + String(code), exited: true }))),
  )
  if (first.exited) {
    console.error(first.line)
    process.exit(1)
  }
  console.log('READY ' + first.line + ' ' + String(child.pid))
  yield* Effect.never
})

Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer))).catch(error => {
  console.error(error)
  process.exit(1)
})
`

/** Starts the launcher above: the returned `child` is the launcher itself, the process that holds the pipe. */
export const startServeThroughLauncher = Effect.fn('serve launcher start')(function* (options: {
  readonly bundle: string
  readonly home: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}) {
  yield* stopSupervisorOnClose({ home: options.home, cli: options.bundle })
  const child = yield* spawn({
    args: ['--input-type=module', '-e', launcherProgram, options.bundle, options.cwd],
    // The checkout whose `node_modules` the launcher imports `effect` from: a `--input-type=module` script resolves from its cwd.
    cwd: (yield* checkout).root,
    env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_TEST_OWNER_PIPE: '1' },
  })
  yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
  const ready = yield* announced(child, 'READY ')
  if (Option.isNone(ready)) return yield* Effect.die(new Error(`the launcher exited ${yield* child.exitCode} before READY`))
  const [, url = '', pid = ''] = ready.value.split(' ')
  if (url === '' || !Number.isInteger(Number(pid))) return yield* Effect.die(new Error(`the launcher said neither an address nor a pid: ${ready.value}`))

  return { launcher: child, url, serverPid: Number(pid) }
})

/** What `web.login` and `invites.create` answer: the one-use link. */
const MintedLink = Schema.fromJsonString(Schema.Struct({ link: Schema.String }))

/**
 * A one-use login link for the served origin, minted with the owner credential `notre serve` wrote to the scratch home's
 * secrets: the owner at their own machine, where `web.login` is served to that credential.
 */
export const mintOwnerLink = Effect.fn('owner link mint')(function* (options: { readonly url: string; readonly home: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const token = (yield* fs.readFileString(path.join(options.home, 'secrets', 'SERVER_OWNER'))).trim()
  const response = yield* Effect.tryPromise(() =>
    fetch(`${options.url}/invoke/web.login`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    }),
  )
  const body = yield* Effect.tryPromise(() => response.text())
  if (response.status !== 200) return yield* Effect.die(new Error(`web.login answered ${response.status}: ${body}`))
  const decoded = Schema.decodeUnknownOption(MintedLink)(body)
  if (Option.isNone(decoded)) return yield* Effect.die(new Error(`web.login answered no link: ${body}`))

  return decoded.value.link
})

/** Whether `pid` still runs: signal 0 checks without delivering anything. */
const alive = (pid: number): boolean => {
  try {
    globalThis.process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** `<home>/servers/serve.lock`: the pid of the one `notre serve` a home runs. */
export const Lock = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

/**
 * `notre <args>` from the bundle against the scratch home; its exit code and both outputs. `env` reaches what it starts: the
 * successor a `notre serve --restart` starts runs with this command's environment.
 */
export const runNotre = Effect.fn('notre run')(function* (options: {
  readonly bundle: string
  readonly home: string
  readonly cwd: string
  readonly args: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}) {
  const child = yield* ChildProcess.make(globalThis.process.execPath, [options.bundle, ...options.args], {
    cwd: options.cwd,
    env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_SHARED_SERVER: 'off' },
    extendEnv: true,
    stdin: 'ignore',
  })
  const [stdout, stderr, code] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
    { concurrency: 'unbounded' },
  )

  return { code: Number(code), stdout, stderr }
})

/**
 * `notre serve --port 0` from the bundle behind the test owner pipe, with `cat` holding the pipe's other end: Node closes a
 * child's stdin when that child exits, so a pipe written straight to the old server would end with it and take the
 * successor (which inherits it) down too. Here the pipe lives until the test closes the queue `cat` reads, the way a
 * launcher that owns a server and its successor would. Its stderr is kept for a failure message. For the proofs that
 * restart a server under a client (`notre serve --restart`).
 */
export const startOwnedServe = Effect.fn('owned serve start')(function* (options: {
  readonly bundle: string
  readonly home: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  /** Flags after `serve --port <port>` (`--hot`). */
  readonly args?: ReadonlyArray<string>
  /** A server started again on the port its predecessor bound keeps the page's origin, and so its browser storage. Default `0`. */
  readonly port?: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* stopSupervisorOnClose({ home: options.home, cli: options.bundle })
  const owner = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const lockFile = path.join(options.home, 'servers', 'serve.lock')
  /** The server this call booted: a stopping server removes its lock before it exits, so the lock alone can miss it. */
  const booted = yield* Ref.make<Option.Option<number>>(Option.none())
  // Closing the pipe ends whichever server holds the home by then (a restart's successor too); the scratch directory
  // goes only once they exited, or their last writes (a compile cache flushed at exit) race the removal.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Queue.end(owner)
      const lock = yield* fs.readFileString(lockFile).pipe(
        Effect.map(Schema.decodeUnknownOption(Lock)),
        Effect.orElseSucceed(() => Option.none()),
      )
      const pids = [...new Set([...Option.toArray(lock).map(each => each.pid), ...Option.toArray(yield* Ref.get(booted))])]
      const exited = (within: Duration.Input) =>
        Effect.sync(() => pids.some(alive)).pipe(
          Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: running => running }),
          Effect.timeoutOption(within),
          Effect.map(Option.isSome),
        )
      if (yield* exited('30 seconds')) return
      // A successor `notre serve --restart` started from a one-shot CLI holds no owner pipe: it serves this test's scratch
      // home, so it is this test's to stop.
      yield* Effect.sync(() => pids.filter(alive).forEach(pid => globalThis.process.kill(pid, 'SIGTERM')))
      yield* exited('15 seconds')
    }),
  )
  const command = Result.getOrThrow(
    CommandLine.join([globalThis.process.execPath, options.bundle, 'serve', '--port', String(options.port ?? 0), ...(options.args ?? [])], { format: 'posix' }),
  )
  const child = yield* ChildProcess.make(`cat | ${command}`, {
    shell: '/bin/sh',
    cwd: options.cwd,
    env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_TEST_OWNER_PIPE: '1' },
    extendEnv: true,
    stdin: { stream: Stream.fromQueue(owner), endOnDone: true },
  })
  const stderr = yield* Ref.make('')
  yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.runForEach(text => Ref.update(stderr, all => all + text)),
    Effect.forkScoped,
  )
  const url = yield* Deferred.make<string>()
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(url, line).pipe(Effect.asVoid) : Effect.void)),
    Effect.forkScoped,
  )
  const bound = yield* Deferred.await(url).pipe(Effect.timeoutOption('120 seconds'))
  if (Option.isNone(bound)) return yield* Effect.die(new Error(`notre serve printed no address:\n${yield* Ref.get(stderr)}`))
  const lock = Schema.decodeUnknownSync(Lock)(yield* fs.readFileString(path.join(options.home, 'servers', 'serve.lock')))
  yield* Ref.set(booted, Option.some(lock.pid))

  return { url: bound.value, pid: lock.pid, stderr: Ref.get(stderr), closeOwnerPipe: Queue.end(owner) }
})

/**
 * The name a served home's invitations carry: `invites.create` refuses a loopback origin, so the server's public URL names
 * this host and the session's browser maps it back to loopback.
 */
const tailnetHost = 'mates.tail1234.ts.net'

/** A loopback port the OS hands out and takes back again: `notre serve` then binds that exact port, the invitation's origin. */
const reservePort: Effect.Effect<number> = Effect.scoped(
  NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.map(server => (server.address._tag === 'InetAddressV4' ? server.address.port : 0))),
).pipe(Effect.orDie)

/**
 * One real `notre serve` from the run's shared bundle on a scratch home, with the people a multiplayer proof needs and the
 * browser that shows them. The owner and each guest (`guests: ['mate']`) sign in with a token of their own
 * (`secret:OWNER`, `secret:MATE`); the server binds a reserved port behind a public name the browser resolves to
 * loopback, so an invitation link opens. `plugins` adds builtin plugin config (`enabled: true` turns on one the shipped
 * profile leaves off), `turns` a scripted model. `call` invokes an operation as a participant (its JSON text, or the test
 * dies with the server's answer), `loginLink` mints that participant's sign-in link, and `open` gives a page in a browser
 * context of its own: two people never share a cookie.
 */
export const servedSession = Effect.fn('served session open')(function* (
  options: {
    readonly guests?: ReadonlyArray<string>
    readonly plugins?: Readonly<Record<string, { readonly enabled?: boolean; readonly config: object }>>
    readonly turns?: ReadonlyArray<SerializedTurn>
    readonly browserArgs?: ReadonlyArray<string>
  } = {},
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-' })
  const home = path.join(scratch, 'serve-home')
  const project = path.join(scratch, 'outside')
  for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
  const people = ['owner', ...(options.guests ?? [])]
  const tokens: Readonly<Record<string, string>> = Object.fromEntries(people.map(id => [id, `${id}-${WallClock.randomId()}`]))
  const secretOf = (id: string) => id.toUpperCase().replaceAll('-', '_')
  const port = yield* reservePort
  yield* fs.writeFileString(
    path.join(home, 'config.json'),
    `${JSON.stringify(
      setupLeft({
        participant: { id: 'owner', kind: 'human' },
        // A multiplayer proof: the people plugins load even with the owner alone, whom a guest joins by an invitation.
        sharing: true,
        server: {
          host: '127.0.0.1',
          port,
          tokens: people.map(id => ({ token: `secret:${secretOf(id)}`, participant: { id, kind: 'human' } })),
          expose: ['@default', '@ui', '@admin'],
        },
        plugins: { builtin: { 'web-auth': { config: { publicUrl: `http://${tailnetHost}:${String(port)}` } }, ...options.plugins } },
      }),
      null,
      2,
    )}\n`,
  )
  // No turns is a model that never answers: a person's message to the thread starts no reply.
  const scriptFile = path.join(scratch, 'turns.json')
  yield* fs.writeFileString(scriptFile, scriptedTurns(options.turns ?? []))
  const bundle = path.join(yield* servedBundle, 'notre.mjs')
  yield* stopSupervisorOnClose({ home, cli: bundle })
  const env = {
    ...Object.fromEntries(people.map(id => [`NOTRECODE_SECRET_${secretOf(id)}`, tokens[id] ?? ''])),
    NOTRECODE_SCRIPTED_MODEL: scriptFile,
    PATH: globalThis.process.env['PATH'] ?? '',
    HOME: home,
    NOTRECODE_HOME: home,
    NOTRECODE_PROJECT: project,
    NOTRECODE_OPEN: '0',
    // A scratch home is removed under the still-shutting-down process: its compile cache would race that removal.
    NOTRECODE_COMPILE_CACHE: 'off',
  }
  const child = yield* Effect.acquireRelease(spawn({ args: [bundle, 'serve'], cwd: project, env }), server => server.kill().pipe(Effect.ignore))
  // The server's own words when it refuses to start: a config it rejects names itself here, not as a bare exit code.
  const said = yield* Ref.make('')
  yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.runForEach(text => Ref.update(said, all => all + text)),
    Effect.forkScoped,
  )
  const line = yield* announced(child, 'http://')
  if (Option.isNone(line))
    return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address: ${(yield* Ref.get(said)).slice(-1500)}`))
  const url = line.value
  const browser = yield* launchBrowser({ args: [`--host-resolver-rules=MAP ${tailnetHost} 127.0.0.1`, ...(options.browserArgs ?? [])] })

  const call = (participant: string, operation: string, body: Schema.Json) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise(() =>
        fetch(`${url}/invoke/${operation}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tokens[participant] ?? ''}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
      const text = yield* Effect.tryPromise(() => response.text())
      if (response.status !== 200) return yield* Effect.die(new Error(`${operation} as ${participant} answered ${response.status}: ${text}`))

      return text
    }).pipe(Effect.orDie)
  const loginLink = (participant: string) => Effect.map(call(participant, 'web.login', {}), body => Schema.decodeUnknownSync(MintedLink)(body).link)
  const pageErrors: Array<string> = []
  const open = (viewport: Viewport, label: string) =>
    Effect.gen(function* () {
      const context = yield* Effect.acquireRelease(
        Effect.promise(() =>
          browser.newContext({
            viewport: { width: viewport.width, height: viewport.height },
            reducedMotion: 'reduce',
            hasTouch: viewport.touch ?? false,
            isMobile: viewport.touch ?? false,
          }),
        ),
        opened => Effect.promise(() => opened.close()),
      )
      const page = yield* Effect.promise(() => context.newPage())
      page.on('pageerror', error => pageErrors.push(`${label}: ${error.message}`))
      page.setDefaultTimeout(60_000)

      return page
    })

  return { url, home, project, tokens, call, loginLink, open, pageErrors }
})
