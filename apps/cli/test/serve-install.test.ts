import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { serveUnit, type ServiceCommand } from '../src/commands/serve-install.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { heapFlags } from '../src/node-flags.ts'

/**
 * `notre serve install` writes the no-root VPS path: a systemd **user** unit (a launchd agent on macOS) that runs this
 * binary's `serve` on the installation's host/port. The VPS trial hand-wrote that unit and found two defects only the
 * unit can carry: systemd's default `KillMode=control-group` kills the detached process supervisor on restart (F2), and a
 * unit without linger stops at logout and never starts at boot (F10). `SuccessExitStatus=130` was the workaround for F4
 * and must not come back: `notre serve` now exits 0 on a signal.
 *
 * The unit text is asserted from a temp directory, so this runs on any machine. The real `systemctl --user` steps only
 * run with `NOTRECODE_SERVE_INSTALL_LIVE=1`, on Linux, and clean up after themselves.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const command: ServiceCommand = { executable: '/usr/bin/node', args: ['/opt/notre/notre.mjs', 'serve', '--host', '100.64.12.34', '--port', '7340'] }

const unit = () =>
  serveUnit.systemdUnit({ command, home: '/home/alice/.notrecode', workingDirectory: '/home/alice/.notrecode', host: '100.64.12.34', port: 7340 })

describe('notre serve install', () => {
  it('systemd: runs this binary on its address, survives a restart, and needs no SuccessExitStatus', () => {
    const text = unit()
    assert.include(text, 'ExecStart=/usr/bin/node /opt/notre/notre.mjs serve --host 100.64.12.34 --port 7340')
    assert.include(text, 'Environment=NOTRECODE_HOME=/home/alice/.notrecode')
    assert.include(text, 'Restart=on-failure')
    assert.include(text, 'KillMode=process')
    assert.include(text, 'WantedBy=default.target')
    assert.notInclude(text, 'SuccessExitStatus', 'notre serve exits 0 on SIGTERM/SIGINT, so the 130 workaround is gone')
    // A home directory is a poor project: it reads the whole home and warns about an untrusted `~/.notrecode` on every start.
    assert.include(text, 'WorkingDirectory=/home/alice/.notrecode')
    assert.include(text, 'Environment=NOTRECODE_PROJECT=/home/alice/.notrecode')
    assert.notInclude(text, 'WorkingDirectory=%h', 'the whole home is neither the project nor a safe working directory')
    // A user unit, not a system one: no User=, no root-owned state.
    assert.notInclude(text, 'User=')
  })

  it('systemd: a takeover keeps the server under the unit', () => {
    const text = unit()
    // The server records the unit it runs under, so `notre serve` asks it to start the next server inside the unit.
    assert.include(text, 'Environment=NOTRECODE_SERVE_UNIT=notrecode-serve.service')
    // The old server, the main process until then, hands the main pid to the next one through systemd-notify.
    assert.include(text, 'NotifyAccess=all')
  })

  it('launchd: runs the same command, restarts on failure and starts at login', () => {
    const text = serveUnit.launchdAgent({
      command,
      home: '/Users/alice/.notrecode',
      workingDirectory: '/Users/alice/.notrecode',
      host: '127.0.0.1',
      port: 7340,
    })
    assert.include(text, '<key>Label</key>')
    assert.include(text, '<string>com.notrecode.serve</string>')
    assert.include(text, '<string>/opt/notre/notre.mjs</string>')
    assert.include(text, '<string>serve</string>')
    assert.include(text, '<string>--port</string>')
    assert.include(text, '<key>WorkingDirectory</key>')
    assert.include(text, '<key>NOTRECODE_PROJECT</key>')
    assert.include(text, '<key>RunAtLoad</key>')
    assert.include(text, '<key>SuccessfulExit</key>')
    assert.notInclude(text, 'KillMode', 'that is a systemd-only setting')
    // The server records the agent it runs under, so `notre serve` restarts the agent instead of leaving it.
    assert.include(text, '<key>NOTRECODE_SERVE_UNIT</key>\n    <string>com.notrecode.serve</string>')
  })

  it('quotes an argument that systemd would otherwise split', () => {
    const text = serveUnit.systemdUnit({
      command: { executable: '/opt/notre home/notre', args: ['serve', '--host', '127.0.0.1'] },
      home: '/home/alice/.notrecode',
      workingDirectory: '/home/alice/.notrecode',
      host: '127.0.0.1',
      port: 7340,
    })
    assert.include(text, 'ExecStart="/opt/notre home/notre" serve --host 127.0.0.1')
  })

  it('units: writes where the service manager reads, never under NOTRECODE_HOME', () => {
    // The installation home moves with NOTRECODE_HOME; the service manager only reads the *OS user's* config directory. The
    // VPS trial wrote `$NOTRECODE_HOME/.config/systemd/user` and `systemctl --user enable` answered "Unit does not exist".
    assert.strictEqual(serveUnit.unitsDirectory({ flavor: 'systemd', userHome: '/home/alice', xdgConfigHome: undefined }), '/home/alice/.config/systemd/user')
    assert.strictEqual(serveUnit.unitsDirectory({ flavor: 'systemd', userHome: '/home/alice', xdgConfigHome: '/srv/xdg' }), '/srv/xdg/systemd/user')
    assert.strictEqual(
      serveUnit.unitsDirectory({ flavor: 'launchd', userHome: '/Users/alice', xdgConfigHome: '/Users/alice/.config' }),
      '/Users/alice/Library/LaunchAgents',
    )
  })

  it('command: a compiled binary runs as its own executable, with no $bunfs script argument', () => {
    // A Bun-compiled binary's argv[1] is `/$bunfs/root/notre-<target>`, never a script. Passing it to the unit made the
    // service die with `Unrecognized flag: --host` while `install --now` still printed "enabled and started".
    const compiled = serveUnit.commandFor({ execPath: '/opt/notre/notre', script: '/$bunfs/root/notre' }, ['serve', '--port', '7340'])
    assert.deepStrictEqual(compiled, { executable: '/opt/notre/notre', args: ['serve', '--port', '7340'] })
    const bundle = serveUnit.commandFor({ execPath: '/usr/bin/node', script: '/opt/notre/dist/notre.mjs' }, ['serve'])
    assert.deepStrictEqual(bundle, { executable: '/usr/bin/node', args: [...heapFlags, '/opt/notre/dist/notre.mjs', 'serve'] })
    const source = serveUnit.commandFor({ execPath: '/usr/bin/node', script: '/src/apps/cli/src/main.ts' }, ['serve'])
    assert.deepStrictEqual(source, { executable: '/usr/bin/node', args: [...heapFlags, '/src/apps/cli/src/main.ts', 'serve'] })
  })

  it('health: probes an address this machine can open, even for a wildcard bind', () => {
    assert.strictEqual(serveUnit.healthUrlFor({ host: '0.0.0.0', port: 7340 }), 'http://127.0.0.1:7340/health')
    assert.strictEqual(serveUnit.healthUrlFor({ host: '::', port: 7340 }), 'http://[::1]:7340/health')
    assert.strictEqual(serveUnit.healthUrlFor({ host: '100.64.0.5', port: 7340 }), 'http://100.64.0.5:7340/health')
  })

  it('started: a unit that is not active fails with the journal command, not "started"', () => {
    const inactive = serveUnit.notStartedFailure({
      flavor: 'systemd',
      url: 'http://127.0.0.1:7340/health',
      logFile: '/home/alice/.notrecode/logs/serve.log',
      problem: 'it is not active',
    })
    assert.strictEqual(inactive.code, 'not_applied')
    assert.include(inactive.message, 'not active')
    assert.include(inactive.hint, 'journalctl --user -u notrecode-serve.service -n 50')
    assert.include(inactive.hint, 'systemctl --user status notrecode-serve.service')
    const silent = serveUnit.notStartedFailure({
      flavor: 'systemd',
      url: 'http://127.0.0.1:7340/health',
      logFile: '/home/alice/.notrecode/logs/serve.log',
      problem: 'http://127.0.0.1:7340/health did not answer 200',
    })
    assert.strictEqual(silent.code, 'not_applied')
    assert.include(silent.message, 'did not answer 200')
    const agent = serveUnit.notStartedFailure({
      flavor: 'launchd',
      url: 'http://127.0.0.1:7340/health',
      logFile: '/Users/alice/.notrecode/logs/serve.log',
      problem: 'it is not loaded',
    })
    assert.include(agent.hint, 'launchctl print gui/$(id -u)/com.notrecode.serve')
    assert.include(agent.hint, '/Users/alice/.notrecode/logs/serve.log')
  })

  it('remove: a supervisor that survives is a failure, not a status line', () => {
    // The trial's `--remove` printed `supervisor: not stopped (exit 2)` and exited 0 after a documented removal: the
    // detached `__supervisor` kept running inside the removed unit's cgroup.
    const survived = serveUnit.supervisorNotStoppedFailure({ code: 2, output: 'error: Unexpected positional arguments: "processes", "shutdown"' })
    assert.strictEqual(survived.code, 'not_applied')
    assert.include(survived.message, 'still running')
    assert.include(survived.message, 'exit 2')
    assert.include(survived.message, 'Unexpected positional arguments')
    assert.include(survived.hint, 'notre processes shutdown --yes')
    assert.include(survived.hint, 'notre ps')
  })

  live(
    'credentials: only a bind nobody can reach warns about empty server.tokens',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const directory = path.join(dirs.root, 'units')
        const installed = (host: string) =>
          runCliIn({ home: dirs.home, project: dirs.project, args: ['serve', 'install', '--dir', directory, '--host', host, '--port', '9000'] })

        // Loopback and the tailnet mint `secret:SERVER_OWNER` on the first start (`prepareServe`), so the warning that the
        // unit would "refuse the bind" is false there. A public bind does refuse, and the warning names the fix.
        const loopback = yield* installed('127.0.0.1')
        assert.isTrue(loopback.success, loopback.output)
        assert.notInclude(loopback.stderr, 'server.tokens is empty')
        const tailnet = yield* installed('100.64.0.5')
        assert.isTrue(tailnet.success, tailnet.output)
        assert.notInclude(tailnet.stderr, 'server.tokens is empty')
        assert.match(tailnet.stdout, /(?:unit|agent): wrote/u)
        const publicBind = yield* installed('203.0.113.5')
        assert.isTrue(publicBind.success, publicBind.output)
        assert.include(publicBind.stderr, 'server.tokens is empty')
        assert.include(publicBind.stderr, 'neither loopback nor a tailnet address')
      }),
    60_000,
  )

  live(
    'working directory: a fresh installation home exists before the unit starts in it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A first install on a new machine (the VPS, 2026-12-12): nothing had created `~/.notrecode` yet, so systemd failed
        // every start at step CHDIR (`status=200/CHDIR`) while the unit named that directory as its WorkingDirectory.
        const home = path.join(dirs.root, 'fresh-home')
        const installed = yield* runCliIn({
          home,
          project: dirs.project,
          args: ['serve', 'install', '--dir', path.join(dirs.root, 'units'), '--host', '127.0.0.1', '--port', '9000'],
        })
        assert.isTrue(installed.success, installed.output)
        assert.isTrue(yield* fs.exists(home), 'the unit’s WorkingDirectory exists')
      }),
    60_000,
  )

  live(
    'working directory: the installation home, or the project the user named, never the whole home',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const flavor = serveUnit.flavorOf(globalThis.process.platform ?? 'unknown')
        assert.isTrue(flavor !== undefined, 'this platform has a service flavor')
        if (flavor === undefined) return
        const directory = path.join(dirs.root, 'units')
        const file = path.join(directory, serveUnit.fileNameOf(flavor))
        const read = () => fs.readFileString(file)
        const install = (...args: ReadonlyArray<string>) =>
          runCliIn({ home: dirs.home, project: dirs.project, args: ['serve', 'install', '--dir', directory, '--host', '127.0.0.1', '--port', '9000', ...args] })

        // No --project: the installation home is the project. `WorkingDirectory=%h` made the whole home the project, so
        // every remote thread recorded it and each start warned about the untrusted `~/.notrecode` it found there.
        const fallback = yield* install()
        assert.isTrue(fallback.success, fallback.output)
        const fallbackText = yield* read()
        assert.notInclude(fallbackText, 'WorkingDirectory=%h')
        if (flavor === 'systemd') {
          assert.include(fallbackText, `WorkingDirectory=${dirs.home}`)
          assert.include(fallbackText, `Environment=NOTRECODE_PROJECT=${dirs.home}`)
        } else {
          assert.strictEqual(workingDirectoryOf(fallbackText), dirs.home)
          assert.include(fallbackText, `<key>NOTRECODE_PROJECT</key>\n    <string>${dirs.home}</string>`)
        }

        const chosen = yield* install('--project', dirs.project)
        assert.isTrue(chosen.success, chosen.output)
        const text = yield* read()
        if (flavor === 'systemd') {
          assert.include(text, `WorkingDirectory=${dirs.project}`)
          assert.include(text, `Environment=NOTRECODE_PROJECT=${dirs.project}`)
        } else {
          assert.strictEqual(workingDirectoryOf(text), dirs.project)
          assert.include(text, `<key>NOTRECODE_PROJECT</key>\n    <string>${dirs.project}</string>`)
        }
      }),
    60_000,
  )

  live(
    'writes the unit to a directory and removes it, and --now is what touches the service manager',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const flavor = serveUnit.flavorOf(globalThis.process?.platform ?? 'unknown')
        assert.isTrue(flavor !== undefined, 'this platform has a service flavor')
        if (flavor === undefined) return
        const directory = path.join(dirs.root, 'units')
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const written = yield* notre('serve', 'install', '--dir', directory, '--host', '100.64.12.34', '--port', '9000')
        assert.isTrue(written.success, written.output)
        assert.include(written.stdout, `wrote ${path.join(directory, serveUnit.fileNameOf(flavor))}`)
        // No service manager ran: `--dir` is the inspection path, and `--now` was not passed.
        assert.notInclude(written.stdout, 'enabled and started')
        assert.notInclude(written.stdout, 'loaded com.notrecode.serve')
        const text = yield* fs.readFileString(path.join(directory, serveUnit.fileNameOf(flavor)))
        if (flavor === 'systemd') {
          assert.include(text, 'ExecStart=')
          assert.include(text, 'serve --host 100.64.12.34 --port 9000')
          assert.include(text, `Environment=NOTRECODE_HOME=${dirs.home}`)
          assert.include(text, 'KillMode=process')
          assert.notInclude(text, 'SuccessExitStatus')
        } else {
          assert.include(text, '<key>ProgramArguments</key>')
          assert.include(text, '<string>100.64.12.34</string>')
          assert.include(text, `<string>${dirs.home}</string>`, 'the agent pins the installation home it was installed from')
        }
        // Linger is Linux-only knowledge and is always reported: on, off with the exact command, or not applicable.
        if (flavor === 'systemd') assert.match(written.stderr, /linger: (?:on|off)/u)
        else assert.include(written.stderr, 'linger: not applicable')

        const removed = yield* notre('serve', 'install', '--remove', '--dir', directory)
        assert.isTrue(removed.success, removed.output)
        assert.include(removed.stdout, `removed ${path.join(directory, serveUnit.fileNameOf(flavor))}`)
        assert.isFalse(yield* fs.exists(path.join(directory, serveUnit.fileNameOf(flavor))), 'the unit file is gone')
        // `--dir --remove` never reaches the supervisor: nothing it could stop belongs to this scratch home.
        assert.notInclude(removed.stdout, 'supervisor: stopped')
      }),
    // Three in-process `notre` boots, each loading the full CLI profile.
    60_000,
  )

  live(
    'profile: --profile writes the name into the unit, and an unknown one is refused before the unit is touched',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const flavor = serveUnit.flavorOf(globalThis.process?.platform ?? 'unknown')
        assert.isTrue(flavor !== undefined, 'this platform has a service flavor')
        if (flavor === undefined) return
        const directory = path.join(dirs.root, 'units')
        const file = path.join(directory, serveUnit.fileNameOf(flavor))
        const install = (...args: ReadonlyArray<string>) =>
          runCliIn({ home: dirs.home, project: dirs.project, args: ['serve', 'install', '--dir', directory, '--host', '127.0.0.1', '--port', '9000', ...args] })

        // A profile stored for this installation, as `notre profile use` would have one.
        yield* fs.makeDirectory(path.join(dirs.home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.home, 'profiles', 'mine.json'),
          JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'mine', config: { plugins: { builtin: { backlog: { enabled: true } } } } }),
        )

        const written = yield* install('--profile', 'mine')
        assert.isTrue(written.success, written.output)
        assert.include(written.stdout, 'profile: serve starts with --profile mine')
        const text = yield* fs.readFileString(file)
        if (flavor === 'systemd') assert.match(text, /ExecStart=.*serve --host 127\.0\.0\.1 --port 9000 --profile mine/u)
        else assert.include(text, '<string>--profile</string>\n    <string>mine</string>')

        // A built-in name needs no file: the unit starts on the defaults-to-full switch the installation ships.
        const builtin = yield* install('--profile', 'full')
        assert.isTrue(builtin.success, builtin.output)
        const rebuilt = yield* fs.readFileString(file)
        if (flavor === 'systemd') assert.include(rebuilt, '--port 9000 --profile full')
        else assert.include(rebuilt, '<string>full</string>')

        // An unknown name would make every start fail: refuse it here, and leave the unit as it was.
        const unknown = yield* install('--profile', 'nope')
        assert.isFalse(unknown.success)
        assert.include(unknown.failure?.message, 'no profile is named nope')
        assert.include(unknown.failure?.hint, 'notre profile list')
        if (flavor === 'systemd') assert.include(yield* fs.readFileString(file), '--profile full')
      }),
    60_000,
  )

  it.live.skipIf((globalThis.process?.env.NOTRECODE_SERVE_INSTALL_LIVE ?? '') !== '1' || globalThis.process?.platform !== 'linux')(
    'the real systemctl --user path, behind NOTRECODE_SERVE_INSTALL_LIVE=1',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const root = path.resolve(import.meta.dirname, '..', '..', '..')
        const notre = (...args: ReadonlyArray<string>) =>
          spawner.string(
            ChildProcess.make(globalThis.process.execPath, [path.join(import.meta.dirname, '..', 'src', 'main.ts'), ...args], {
              cwd: root,
              env: {
                HOME: dirs.home,
                NOTRECODE_HOME: dirs.home,
                NOTRECODE_OPEN: '0',
                NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '',
              },
              extendEnv: false,
              stdin: 'ignore',
              stdout: 'pipe',
              stderr: 'pipe',
            }),
          )
        const systemctl = (...args: ReadonlyArray<string>) => spawner.string(ChildProcess.make('systemctl', ['--user', ...args], { stdin: 'ignore' }))
        // Never leave a unit behind, even when the assertions below fail.
        yield* Effect.addFinalizer(() => notre('serve', 'install', '--remove').pipe(Effect.ignore))
        yield* notre('serve', 'install', '--now', '--port', '7340')
        assert.strictEqual((yield* systemctl('is-enabled', 'notrecode-serve.service')).trim(), 'enabled')
        yield* notre('serve', 'install', '--remove')
        assert.isFalse(yield* fs.exists(path.join(dirs.home, '.config', 'systemd', 'user', 'notrecode-serve.service')))
        yield* Effect.ignore(systemctl('is-enabled', 'notrecode-serve.service'))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    120_000,
  )
})

describe('linger', () => {
  it('names the exact root step', () => {
    assert.strictEqual(serveUnit.lingerCommand, 'sudo loginctl enable-linger $USER')
  })
})

/** `darwin-arm64`, `linux-x64`: the asset naming of `build.ts --targets`, from this machine's own answers. */
const hostTarget = `${globalThis.process.platform}-${globalThis.process.arch === 'x64' ? 'x64' : globalThis.process.arch}`
const projectRoot = new URL('../../../', import.meta.url)

/** The first directory on this process's own `PATH` that holds `binary`, never the `ConfigProvider`'s. */
const onPath = (binary: string): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directories = (globalThis.process.env.PATH ?? '').split(':').filter(directory => directory.length > 0)
    const found = yield* Effect.forEach(directories, directory =>
      fs.exists(`${directory}/${binary}`).pipe(
        Effect.orElseSucceed(() => false),
        Effect.map(exists => (exists ? `${directory}/${binary}` : undefined)),
      ),
    )

    return found.find(candidate => candidate !== undefined)
  }).pipe(Effect.provide(NodeServices.layer))

/** Runs one command from this repository and collects its exit code and both streams. */
const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

const unescapeArgument = (value: string): string => value.replace(/\\(["\\])/gu, '$1')

/** systemd's ExecStart, split the way the unit wrote it: double-quoted arguments first, then plain words. */
const systemdArguments = (text: string): ReadonlyArray<string> => {
  const line = text.split('\n').find(candidate => candidate.startsWith('ExecStart='))
  assert.isDefined(line, 'the unit has an ExecStart line')
  return [...(line ?? '').slice('ExecStart='.length).matchAll(/"(?:\\.|[^"])*"|\S+/gu)].map(match =>
    match[0].startsWith('"') ? unescapeArgument(match[0].slice(1, -1)) : match[0],
  )
}

const unescapeXml = (value: string): string =>
  value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&')

/** launchd's ProgramArguments, which is the same command in plist form. */
const launchdArguments = (text: string): ReadonlyArray<string> => {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(text)?.[1] ?? ''
  return [...array.matchAll(/<string>([^<]*)<\/string>/gu)].map(match => unescapeXml(match[1] ?? ''))
}

/** The exact argv the generated unit, or agent, runs. */
/** The `WorkingDirectory` a launchd agent names, which is the project the server acts on. */
const workingDirectoryOf = (text: string): string | undefined => /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]

const unitArguments = (text: string, flavor: 'systemd' | 'launchd'): ReadonlyArray<string> =>
  flavor === 'systemd' ? systemdArguments(text) : launchdArguments(text)

// `apps/cli/build.ts` compiles with Bun (`bun build --compile`), so the real binary this test installs and boots needs the
// Bun toolchain: the unit job on a bare runner has none, and the skip says so instead of timing out in a compile.
const bun = await Effect.runPromise(onPath('bun'))
const withoutBun = bun === undefined ? 'the real release binary needs Bun (apps/cli/build.ts compiles with it) and no `bun` is on PATH' : false

describe.skipIf(withoutBun)(`the built release binary installs itself (bun: ${bun ?? 'none on PATH'})`, () => {
  it.live(
    'writes a unit whose command is the named binary, and that binary answers --version',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(projectRoot)
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-install-' })
          const dist = path.join(root, 'dist')
          const home = path.join(root, 'home')
          const units = path.join(root, 'units')
          yield* fs.makeDirectory(home, { recursive: true })

          // `--no-web`: the claim is about the unit and the binary's boot, and the embedded UI has its own proof
          // (`build-web-assets.system.test.ts`), so this build skips the web build it would never serve.
          const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--out-dir', dist, '--targets', hostTarget, '--no-web'], {
            cwd: project,
          })
          assert.strictEqual(built.exitCode, 0, built.stderr)
          const binary = path.join(dist, `notre-${hostTarget}`)
          const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, HOME: home, NO_COLOR: '1' }
          const installed = yield* run(binary, ['serve', 'install', '--dir', units, '--host', '127.0.0.1', '--port', '7340'], {
            cwd: root,
            env,
          })
          assert.strictEqual(installed.exitCode, 0, installed.stderr)

          const flavor = serveUnit.flavorOf(globalThis.process.platform ?? 'unknown')
          assert.isTrue(flavor !== undefined, 'this platform has a service flavor')
          if (flavor === undefined) return
          const text = yield* fs.readFileString(path.join(units, serveUnit.fileNameOf(flavor)))
          const argv = unitArguments(text, flavor)
          // The compiled binary's argv[1] is its `$bunfs` entry; the unit must run the binary alone. `realPath` absorbs
          // macOS's `/var` → `/private/var` alias, which `process.execPath` already resolved.
          assert.strictEqual(yield* fs.realPath(argv[0] ?? ''), yield* fs.realPath(binary))
          assert.deepStrictEqual(argv.slice(1), ['serve', '--host', '127.0.0.1', '--port', '7340'])
          for (const argument of argv) assert.notInclude(argument, '/$bunfs/', 'the unit must not pass the compiled binary a script')

          // The binary the unit names is the one that runs: `--version` boots it and names the CLI version, its build
          // stamp included when the checkout had Git metadata to read.
          const version = yield* run(argv[0] ?? binary, ['--version'], { cwd: root, env })
          assert.strictEqual(version.exitCode, 0, version.stderr)
          assert.match(version.stdout, /^notre \d+\.\d+\.\d+( \(source [0-9a-f]{12}\))?\s*$/mu)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One Bun cross-compile of the host target (~130 MiB, plus the runtime download on a cold cache) and two binary boots.
    240_000,
  )
})
