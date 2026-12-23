import { assert, describe, it } from '@effect/vitest'
import { SshScripts, sshComputePlugin } from '@notrecode/compute-ssh'
import { Effect, FileSystem, Path, Redacted } from 'effect'
import { computeAdapterCreate, computeAdapterDestroy, computeAdapterStart, computeProvision } from '@notrecode/compute/contracts'
import { boot, coordinator, platformLayer, type Scratch, scratch } from '@notrecode/compute/testing'

const live = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.scoped(body).pipe(Effect.provide(platformLayer))

const workerMain = Effect.flatMap(Path.Path, path => path.fromFileUrl(new URL(import.meta.resolve('@notrecode/fleet/worker-main'))))

/** Writes an executable shell script; it uses builtins and absolute paths only. */
const script = (dir: Scratch, name: string, body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(dir.root, name)
    yield* fs.writeFileString(file, `#!/bin/sh\n${body}\n`)
    yield* fs.chmod(file, 0o755)

    return file
  })

/**
 * The fake ssh of `adapters.system.test.ts`: logs its arguments, then runs the last one (the remote script) here with
 * this shell, stdin included. Job control gives the worker its own process group, as on a remote host.
 */
const fakeSsh = (dir: Scratch, argvLog: string) =>
  script(dir, 'ssh', `printf '%s\n' "$*" >> '${argvLog}'\nwhile [ "$#" -gt 1 ]; do shift; done\nexec /bin/sh -c "set -m\n$1"`)

describe('compute-ssh prepares the machine inside the journaled start', () => {
  /**
   * 11.19: `create` used to make the directory and run the install over ssh, then fail without answering a handle — so a
   * failed install left a directory no compensation could name. `create` now only answers the handle, and the directory
   * and the install belong to `start`, inside the provisioning run whose failed saga destroys the machine by it.
   */
  it.live(
    'a failed install leaves no directory behind: the journaled create is compensated by its handle',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const argvLog = path.join(dir.root, 'ssh-argv.log')
          const sshPath = yield* fakeSsh(dir, argvLog)
          const home = path.join(dir.homes, 'ssh-bad')
          const kernel = yield* boot({
            dir,
            coordinator: yield* coordinator,
            adapters: [
              sshComputePlugin({
                sshPath,
                hosts: [
                  {
                    name: 'box',
                    target: 'me@box',
                    homeRoot: dir.homes,
                    // A one-line install that always fails, the way a missing package or a bad mirror does.
                    installCommand: "echo 'no network on the box' >&2; exit 17",
                    workerCommand: [process.execPath, yield* workerMain, '--url', '{url}'],
                  },
                ],
              }),
            ],
          })
          const error = yield* Effect.flip(kernel.invoke(computeProvision, { provider: 'ssh', machineId: 'ssh-bad', spec: {} }))
          assert.strictEqual(error._tag, 'ComputeFailure')
          // The install is what failed, not something before or after it: its exit code is the ssh call's exit code, and
          // its own message is on ssh's stderr, where the user reads it.
          assert.match(error.message, /exited 17: /)
          assert.include(error.message, 'no network on the box')
          // The directory this machine alone owns is gone: the compensation had a handle to destroy.
          assert.isFalse(yield* fs.exists(home))
          // And nothing above it was touched: the host's machine root is not one machine's to remove.
          assert.isTrue(yield* fs.exists(dir.homes))
        }),
      ),
    // 15 s: a few fake-ssh round trips, no worker process.
    15_000,
  )

  it.live(
    'create names the machine without reaching the host, and a replayed start installs once, before it launches',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const argvLog = path.join(dir.root, 'ssh-argv.log')
          const sshPath = yield* fakeSsh(dir, argvLog)
          const home = path.join(dir.homes, 'ssh-replay')
          const kernel = yield* boot({
            dir,
            coordinator: yield* coordinator,
            adapters: [
              sshComputePlugin({
                sshPath,
                hosts: [
                  {
                    name: 'box',
                    target: 'me@box',
                    homeRoot: dir.homes,
                    // Its own redirect writes the marker; the adapter adds none, so the install's output stays on ssh's stderr.
                    installCommand: `printf 'install\n' >> marker.txt`,
                    // Nothing enrolls here: the launch leaves at once, so no process outlives this test.
                    workerCommand: ['/bin/sh', '-c', 'exit 0'],
                  },
                ],
              }),
            ],
          })
          const created = yield* kernel.invoke(computeAdapterCreate, { provider: 'ssh', machineId: 'ssh-replay', spec: {} })
          // The handle is deterministic and costs nothing to make: no ssh call, no directory on the host yet.
          assert.isFalse(yield* fs.exists(argvLog))
          assert.isFalse(yield* fs.exists(home))
          const launch = {
            provider: 'ssh',
            machineId: 'ssh-replay',
            handle: created.handle,
            spec: {},
            coordinatorUrl: 'ws://127.0.0.1:1/join',
            token: Redacted.make('enrollment-token-for-the-test', { label: 'enrollment token' }),
          }
          yield* kernel.invoke(computeAdapterStart, launch)
          yield* kernel.invoke(computeAdapterStart, launch)
          // The install ran in the first start and its stamp — inside this machine's own directory — skipped it later.
          assert.strictEqual(yield* fs.readFileString(path.join(home, 'marker.txt')), 'install\n')
          assert.isTrue(yield* fs.exists(path.join(home, 'install.ok')))
          yield* kernel.invoke(computeAdapterDestroy, { provider: 'ssh', machineId: 'ssh-replay', handle: created.handle })
          assert.isFalse(yield* fs.exists(home))
        }),
      ),
    // 15 s: two fake-ssh round trips that start no long-lived process.
    15_000,
  )

  it('the start script prepares the directory and installs before it reads the token or launches the worker', () => {
    const script = SshScripts.start({
      home: '/srv/m1',
      command: ['notre', 'worker', 'join', 'ws://h:1'],
      flags: ['--id', 'm1'],
      install: 'curl -fsSL https://example.invalid/notre | sh',
    })
    const lines = script.split('\n')
    const at = (pattern: RegExp) => lines.findIndex(line => pattern.test(line))
    const mkdir = at(/^\/bin\/mkdir -p /)
    const cd = at(/^cd /)
    const stampGuard = at(/^if \[ ! -f install\.ok \]; then$/)
    const install = at(/^curl /)
    const stamp = at(/^printf '%s\\n' installed > install\.ok$/)
    const read = at(/^IFS= read -r NOTRECODE_ENROLLMENT_TOKEN/)
    const exec = at(/^\( trap '' HUP; exec /)
    assert.deepStrictEqual([mkdir, cd, stampGuard, install, stamp, read, exec], [0, 1, 3, 4, 5, 7, 9])
    assert.deepStrictEqual(lines[6], 'fi')
    // The install is not a route for the token: it reads no stdin, and only the read and the export name the variable.
    assert.include(lines[4] ?? '', '</dev/null || exit 1')
    assert.deepStrictEqual(
      lines.filter(line => line.includes('NOTRECODE_ENROLLMENT_TOKEN')),
      ['IFS= read -r NOTRECODE_ENROLLMENT_TOKEN || exit 1', 'export NOTRECODE_ENROLLMENT_TOKEN'],
    )
  })
})
