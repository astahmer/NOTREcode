import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host, type HostShape } from '@notrecode/host'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Ref, type Scope, Sink, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { upgradeCommand } from '../src/commands/upgrade.ts'
import { serveRestart } from '../src/commands/serve-restart.ts'
import { bufferedOutput } from '../src/output.ts'

const { managedUnit, receiptLines, restartCommand, restartManagedService } = serveRestart

/**
 * An update must not leave the build it installed unserved: a machine that runs `notre serve` under a launchd agent or a
 * systemd user unit drains, then restarts that unit, and the receipt says so (VISION 34: "an updated machine's managed
 * service is not restarted"). No unit means the receipt names the command instead, never a silent success.
 *
 * The unit file is a fixture in a temp directory, so this runs on any machine and never touches a live service manager;
 * the drain and the external command are passed in, so the test sees the order (drain, then restart) as data.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** One machine's observations, in the order the step produced them: the drain and the command the service manager got. */
const recorded = () => Ref.make<ReadonlyArray<string>>([])

/** The handle an external command resolves to here: exit 0, no output. */
const quietHandle = ChildProcessSpawner.makeHandle({
  pid: ChildProcessSpawner.ProcessId(4321),
  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
  exitStatus: Effect.succeed({ _tag: 'Exited', code: ChildProcessSpawner.ExitCode(0) }),
  isRunning: Effect.succeed(false),
  kill: () => Effect.void,
  stdin: Sink.drain,
  stdout: Stream.empty,
  stderr: Stream.empty,
  all: Stream.empty,
  getInputFd: () => Sink.drain,
  getOutputFd: () => Stream.empty,
  unref: Effect.succeed(Effect.void),
})

/**
 * A spawner that runs nothing: it records the argv of every command and answers exit 0. The update path spawns the
 * install kind's own update command and the service manager, and neither may run on the machine that tests this.
 */
const recordingSpawner = (ran: Ref.Ref<ReadonlyArray<string>>) =>
  ChildProcessSpawner.make(command =>
    Ref.update(ran, seen => [...seen, command._tag === 'StandardCommand' ? [command.command, ...command.args.map(String)].join(' ') : '<piped>']).pipe(
      Effect.as(quietHandle),
    ),
  )

/**
 * A machine that reports itself as an npm install with a managed systemd unit in `home`: `notre upgrade --run --yes` then
 * has one update command to run and one unit that must be restarted, and both go through the recording spawner.
 */
const machine = (host: HostShape, home: string): HostShape => ({
  ...host,
  platform: 'linux',
  execPath: '/usr/bin/node',
  script: '/usr/lib/node_modules/@notrecode/cli/dist/notre.mjs',
  env: Effect.succeed({ HOME: home }),
})

const home = { platform: 'linux', userHome: '/home/alice', xdgConfigHome: undefined }

describe('serve restart after an update', () => {
  it('names the unit the service manager reads, or nothing where notrecode ships no unit', () => {
    assert.deepStrictEqual(managedUnit(home), {
      flavor: 'systemd',
      label: 'notrecode-serve.service',
      file: '/home/alice/.config/systemd/user/notrecode-serve.service',
    })
    assert.deepStrictEqual(
      managedUnit({ platform: 'linux', userHome: '/home/alice', xdgConfigHome: '/srv/xdg' })?.file,
      '/srv/xdg/systemd/user/notrecode-serve.service',
    )
    assert.deepStrictEqual(managedUnit({ platform: 'darwin', userHome: '/Users/alice', xdgConfigHome: undefined }), {
      flavor: 'launchd',
      label: 'com.notrecode.serve',
      file: '/Users/alice/Library/LaunchAgents/com.notrecode.serve.plist',
    })
    assert.isNull(managedUnit({ platform: 'win32', userHome: 'C:\\Users\\alice', xdgConfigHome: undefined }), 'no unit ships for it, so nothing is claimed')
  })

  it('restarts the unit through its own service manager', () => {
    assert.deepStrictEqual(restartCommand({ flavor: 'systemd', uid: '1000' }), ['systemctl', '--user', 'restart', 'notrecode-serve.service'])
    assert.deepStrictEqual(restartCommand({ flavor: 'launchd', uid: '501' }), ['launchctl', 'kickstart', '-k', 'gui/501/com.notrecode.serve'])
  })

  live('drains, then restarts the unit, and the receipt says so', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-restart-' })
      const file = path.join(root, 'notrecode-serve.service')
      yield* fs.writeFileString(file, '[Unit]\nDescription=NOTREcode server\n')
      const order = yield* recorded()
      const receipt = yield* restartManagedService({
        ...home,
        file,
        uid: '1000',
        drain: Ref.update(order, seen => [...seen, 'drain']),
        run: argv => Ref.updateAndGet(order, seen => [...seen, `run:${argv.join(' ')}`]).pipe(Effect.as({ code: 0, output: '' })),
      })
      assert.deepStrictEqual(
        yield* Ref.get(order),
        ['drain', 'run:systemctl --user restart notrecode-serve.service'],
        'fleet work drains before the service manager stops the server',
      )
      assert.strictEqual(receipt._tag, 'Restarted')
      if (receipt._tag !== 'Restarted') return
      assert.strictEqual(receipt.command, 'systemctl --user restart notrecode-serve.service')
      assert.strictEqual(receipt.unit.file, file)
      const lines = receiptLines(receipt)
      assert.include(lines[0], 'restarted notrecode-serve.service (systemd --user) after draining')
      assert.include(lines[1], 'systemctl --user restart notrecode-serve.service')
    }),
  )

  live('a machine with no unit gets the command that installs one, and nothing restarts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-restart-' })
      const order = yield* recorded()
      const receipt = yield* restartManagedService({
        ...home,
        file: path.join(root, 'notrecode-serve.service'),
        uid: '1000',
        drain: Ref.update(order, seen => [...seen, 'drain']),
        run: argv => Ref.updateAndGet(order, seen => [...seen, `run:${argv.join(' ')}`]).pipe(Effect.as({ code: 0, output: '' })),
      })
      assert.strictEqual(receipt._tag, 'NotRestarted')
      assert.deepStrictEqual(yield* Ref.get(order), [], `nothing to drain or restart without a unit: ${receipt._tag === 'NotRestarted' ? receipt.problem : ''}`)
      if (receipt._tag !== 'NotRestarted') return
      assert.strictEqual(receipt.unit, null)
      assert.include(receipt.problem, 'no systemd user unit at')
      assert.include(receipt.hint, 'notre serve install --now')
      const lines = receiptLines(receipt)
      assert.include(lines[0], 'not restarted')
      assert.include(lines[1], 'notre serve install --now')
    }),
  )

  live('a service manager that refuses is reported with the way out, not as a restart', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-restart-' })
      const file = path.join(root, 'com.notrecode.serve.plist')
      yield* fs.writeFileString(file, '<plist version="1.0"></plist>\n')
      const receipt = yield* restartManagedService({
        platform: 'darwin',
        userHome: '/Users/alice',
        xdgConfigHome: undefined,
        file,
        uid: '501',
        drain: Effect.void,
        run: () => Effect.succeed({ code: 3, output: 'Bootstrap failed: 5: Input/output error' }),
      })
      assert.strictEqual(receipt._tag, 'NotRestarted')
      if (receipt._tag !== 'NotRestarted') return
      assert.strictEqual(receipt.unit?.label, 'com.notrecode.serve')
      assert.include(receipt.problem, '`launchctl kickstart -k gui/501/com.notrecode.serve` answered 3')
      assert.include(receipt.problem, 'Bootstrap failed')
      assert.include(receipt.hint, 'launchctl print gui/$(id -u)/com.notrecode.serve')
      assert.include(receiptLines(receipt)[0], 'not restarted')
    }),
  )

  live('notre upgrade --run --yes restarts the unit that serves the machine, and prints the receipt', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-upgrade-service-' })
      const userHome = path.join(root, 'home')
      const unit = path.join(userHome, '.config', 'systemd', 'user', 'notrecode-serve.service')
      yield* fs.makeDirectory(path.dirname(unit), { recursive: true })
      yield* fs.writeFileString(unit, '[Unit]\nDescription=NOTREcode server\n')
      const ran = yield* recorded()
      const buffered = yield* bufferedOutput
      const host = machine(yield* Host, userHome)

      yield* upgradeCommand
        .upgrade({ version: '0.0.1', mode: 'apply', from: Option.none(), source: Option.none(), binaries: false, run: true, yes: true })
        .pipe(
          Effect.provide(buffered.layer),
          Effect.provideService(Host, host),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner(ran)),
        )

      // The install kind's own update command, then the service manager: an update that leaves the unit serving the
      // build it started with is not an update.
      assert.deepStrictEqual(yield* Ref.get(ran), ['npm install --global @notrecode/cli@latest', 'systemctl --user restart notrecode-serve.service'])
      const text = yield* buffered.text
      assert.include(text, 'service      restarted notrecode-serve.service (systemd --user) after draining')
      assert.include(text, 'next         `systemctl --user restart notrecode-serve.service`')
    }),
  )

  live('notre upgrade --run --yes says nothing about a service where no unit manages this machine', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-upgrade-service-' })
      const ran = yield* recorded()
      const buffered = yield* bufferedOutput

      yield* upgradeCommand
        .upgrade({ version: '0.0.1', mode: 'apply', from: Option.none(), source: Option.none(), binaries: false, run: true, yes: true })
        .pipe(
          Effect.provide(buffered.layer),
          Effect.provideService(Host, machine(yield* Host, path.join(root, 'home'))),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner(ran)),
        )

      assert.deepStrictEqual(yield* Ref.get(ran), ['npm install --global @notrecode/cli@latest'], 'nothing restarts: no unit exists')
      assert.notInclude(yield* buffered.text, 'service ', 'a laptop with no managed unit has no service to report on')
    }),
  )
})
