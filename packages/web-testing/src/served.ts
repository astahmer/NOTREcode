import { OwnerAuthorities } from '@notrecode/runtime-contracts/owner-authority'
import { Cause, Deferred, Effect, FileSystem, Option, Path, Queue, Ref, Schema, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { checkout } from './checkout.ts'
import { engine, launchBrowser } from './engine.ts'
import { inventedPersonEnv } from './session-env.ts'
import type { Viewport } from './viewports.ts'
import { servedBundle, spawnNode } from '@notrecode/cli-testing/served'
import { stopSupervisorOnClose } from '@notrecode/serve-testing/scratch-supervisor'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * A real `notre serve` from a built CLI bundle, for the browser proofs that need the owner's own view: the owner signs in
 * with a `web.signIn` link minted from the credential the server wrote, so every owner-only operation answers as it does
 * for the person at their own machine (the dev host's static token is a participant, never the owner).
 */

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
  const base = { ...inventedPersonEnv, ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0' }
  const env = owner === undefined ? base : { ...base, NOTRECODE_TEST_OWNER_PIPE: '1' }
  yield* stopSupervisorOnClose({ home: options.home })
  // The suites written against the Settings dialog keep it (a tab is the default), as the dev sessions do; and they drive
  // the shell, which a fresh home's first visit would leave for `?setup`.
  for (const [key, value] of [
    ['web.settingsOpensIn', 'overlay'],
    ['web.setupOpens', 'never'],
  ] as const) {
    const preference = yield* spawnNode({ args: [options.bundle, 'config', 'set', key, value], cwd: options.cwd, env: base })
    yield* preference.stdout.pipe(Stream.runDrain, Effect.forkScoped)
    yield* preference.stderr.pipe(Stream.runDrain, Effect.forkScoped)
    const preferred = yield* preference.exitCode
    if (Number(preferred) !== 0) return yield* Effect.die(new Error(`notre config set ${key} exited ${preferred}`))
  }
  const child = yield* spawnNode({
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
    // \`spawnNode\` started this launcher with NOTRECODE_TEST_OWNER_PID; the server inherits it here.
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
  yield* stopSupervisorOnClose({ home: options.home })
  const child = yield* spawnNode({
    args: ['--input-type=module', '-e', launcherProgram, options.bundle, options.cwd],
    // The checkout whose `node_modules` the launcher imports `effect` from: a `--input-type=module` script resolves from its cwd.
    cwd: (yield* checkout).root,
    env: { ...inventedPersonEnv, ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_TEST_OWNER_PIPE: '1' },
  })
  yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
  const ready = yield* announced(child, 'READY ')
  if (Option.isNone(ready)) return yield* Effect.die(new Error(`the launcher exited ${yield* child.exitCode} before READY`))
  const [, url = '', pid = ''] = ready.value.split(' ')
  if (url === '' || !Number.isInteger(Number(pid))) return yield* Effect.die(new Error(`the launcher said neither an address nor a pid: ${ready.value}`))

  return { launcher: child, url, serverPid: Number(pid) }
})

/** What `web.signIn` and `invites.create` answer: the one-use link. */
const MintedLink = Schema.fromJsonString(Schema.Struct({ link: Schema.String }))

/**
 * A one-use login link for the served origin, minted with the owner credential `notre serve` wrote to the scratch home's
 * secrets: the owner at their own machine, where `web.signIn` is served to that credential.
 */
export const mintOwnerLink = Effect.fn('owner link mint')(function* (options: { readonly url: string; readonly home: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const token = (yield* fs.readFileString(path.join(options.home, 'secrets', 'SERVER_OWNER'))).trim()
  const response = yield* Effect.tryPromise(() =>
    fetch(`${options.url}/invoke/web.signIn`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    }),
  )
  const body = yield* Effect.tryPromise(() => response.text())
  if (response.status !== 200) return yield* Effect.die(new Error(`web.signIn answered ${response.status}: ${body}`))
  const decoded = Schema.decodeUnknownOption(MintedLink)(body)
  if (Option.isNone(decoded)) return yield* Effect.die(new Error(`web.signIn answered no link: ${body}`))

  return decoded.value.link
})

/**
 * The name a served home's invitations carry: `invites.create` refuses a loopback origin, so the server's public URL names
 * this host and the session's browser maps it back to loopback. Only Chromium has a flag for that: the other engines open
 * `localhost`, where everything but an invitation works.
 */
const publicHost = engine.name === 'chromium' ? 'mates.tail1234.ts.net' : 'localhost'

/** A loopback port the OS hands out and takes back again: `notre serve` then binds that exact port, the invitation's origin. */
const reservePort: Effect.Effect<number> = Effect.scoped(
  NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.map(server => (server.address._tag === 'InetAddressV4' ? server.address.port : 0))),
).pipe(Effect.orDie)

/**
 * One real `notre serve` from the run's shared bundle on a scratch home, with the people a multiplayer proof needs and the
 * browser that shows them. The owner and each guest (`guests: ['mate']`) sign in with a token of their own
 * (`secret:OWNER`, `secret:MATE`); the server binds a reserved port behind a public name the browser resolves to
 * loopback, so an invitation link opens. `plugins` adds builtin plugin config (`enabled: true` turns on one the shipped
 * profile leaves off), `script` a scripted model's turns file (its JSON text; none is a model that never answers). `call` invokes an operation as a participant (its JSON text, or the test
 * dies with the server's answer), `loginLink` mints that participant's sign-in link, and `open` gives a page in a browser
 * context of its own: two people never share a cookie.
 */
export const servedSession = Effect.fn('served session open')(function* (
  options: {
    readonly guests?: ReadonlyArray<string>
    /** Agents with a token of their own (`agents: ['helper']`), for what only a person may do. */
    readonly agents?: ReadonlyArray<string>
    readonly plugins?: Readonly<Record<string, { readonly enabled?: boolean; readonly config: object }>>
    readonly script?: string
    readonly browserArgs?: ReadonlyArray<string>
    /**
     * The owner signs in with the credential `notre serve` mints, so the server knows them as the installation's owner.
     * Without it `owner` is a person with a token of their own, held to `server.expose` like a paired device.
     */
    readonly mintedOwner?: boolean
  } = {},
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-' })
  const home = path.join(scratch, 'serve-home')
  const project = path.join(scratch, 'outside')
  for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
  const agents = options.agents ?? []
  const people = ['owner', ...(options.guests ?? []), ...agents]
  const tokens: Readonly<Record<string, string>> = Object.fromEntries(people.map(id => [id, `${id}-${WallClock.randomId()}`]))
  const secretOf = (id: string) => (id === 'owner' && options.mintedOwner === true ? OwnerAuthorities.tokenAlias : id.toUpperCase().replaceAll('-', '_'))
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
          tokens: people.map(id => ({ token: `secret:${secretOf(id)}`, participant: { id, kind: agents.includes(id) ? 'agent' : 'human' } })),
          expose: ['@default', '@ui', '@admin'],
        },
        plugins: { builtin: { 'web-auth': { config: { publicUrl: `http://${publicHost}:${String(port)}` } }, ...options.plugins } },
      }),
      null,
      2,
    )}\n`,
  )
  const scriptFile = path.join(scratch, 'turns.json')
  yield* fs.writeFileString(scriptFile, options.script ?? '[]')
  const bundle = path.join(yield* servedBundle, 'notre.mjs')
  yield* stopSupervisorOnClose({ home })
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
  const child = yield* Effect.acquireRelease(spawnNode({ args: [bundle, 'serve'], cwd: project, env }), server => server.kill().pipe(Effect.ignore))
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
  const browser = yield* launchBrowser({
    args: [...(engine.name === 'chromium' ? [`--host-resolver-rules=MAP ${publicHost} 127.0.0.1`] : []), ...(options.browserArgs ?? [])],
  })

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
  const loginLink = (participant: string) => Effect.map(call(participant, 'web.signIn', {}), body => Schema.decodeUnknownSync(MintedLink)(body).link)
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

  /** Every page open now, also one a test opened beside its first. */
  const pages = () => browser.contexts().flatMap(context => context.pages())

  return { url, home, project, tokens, call, loginLink, open, pages, pageErrors }
})
