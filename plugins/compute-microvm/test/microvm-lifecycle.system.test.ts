import { assert, describe, it } from '@effect/vitest'
import { microvmComputePlugin } from '@notrecode/compute-microvm'
import { fleetRun, fleetWorkers } from '@notrecode/fleet'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Config, Duration, Effect } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { computeAdapterDestroy, computeFork, computeProvision, computeRelease } from '@notrecode/compute/contracts'
import { Shell } from '@notrecode/compute/shell'
import { boot, platformLayer, scratch } from '@notrecode/compute/testing'
import { makeTestCoordinator } from '@notrecode/fleet/testing'

/**
 * Before a machine is destroyed, logs the tail of its serial console and relay logs (IPv4 addresses masked), so a
 * guest that never joined leaves evidence in the periodic report instead of a bare timeout.
 */
const consoleTail = (input: { readonly ssh: string; readonly target: string; readonly dir: string }) =>
  definePlugin({
    id: 'console-tail',
    version: '1.0.0',
    setup: Effect.map(Effect.context<ChildProcessSpawner.ChildProcessSpawner>(), services => [
      contribute(computeAdapterDestroy).around({
        name: 'console-tail',
        band: 'outermost',
        wrap: next => destroy =>
          Effect.andThen(
            Shell.run({
              command: input.ssh,
              args: [
                '-4',
                '-o',
                'BatchMode=yes',
                input.target,
                `cd ${Shell.quote(`${input.dir}/machines/${destroy.machineId}/vm`)} 2>/dev/null && for log in firecracker.log relay-in.log relay-out.log; do echo "== $log"; grep -v '^20[0-9][0-9]-' "$log" 2>/dev/null | tail -n 30; done`,
              ],
              timeoutMs: 30_000,
              what: 'read the guest console',
              hint: 'none',
            }).pipe(
              Effect.flatMap(outcome =>
                Effect.log(`fc-real console of ${destroy.machineId}:\n${outcome.stdout.replaceAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/gu, 'x.x.x.x')}`),
              ),
              Effect.ignore,
              Effect.provideContext(services),
            ),
            next(destroy),
          ),
      }),
    ]),
  })

/**
 * A real Firecracker microVM on a real host, through the `microvm` provider over ssh: provision (rootless network:
 * tap in a user namespace, coordinator through the host relay) → the worker inside the VM enrolls from MMDS → fleet.run
 * runs in the guest → release stops the VM and its relays. The periodic check `compute/microvm-lifecycle`
 * (verification/src/checks/microvm.ts, ledger CP6) prepares the host under a temporary directory, sets these
 * variables and removes everything afterwards; `pnpm test` never runs it.
 */
const settings = Config.all({
  enabled: Config.String('NOTRECODE_VERIFY_FC').pipe(Config.withDefault('')),
  ssh: Config.String('NOTRECODE_SSH_PATH').pipe(Config.withDefault('/usr/bin/ssh')),
  target: Config.String('NOTRECODE_VERIFY_FC_TARGET').pipe(Config.withDefault('')),
  callbackHost: Config.String('NOTRECODE_VERIFY_FC_CALLBACK_HOST').pipe(Config.withDefault('')),
  /** The prepared directory on the host (absolute): firecracker, vmlinux, rootfs.ext4, relay.mjs. */
  dir: Config.String('NOTRECODE_VERIFY_FC_DIR').pipe(Config.withDefault('')),
  /** Node on the host, for the relay. */
  node: Config.String('NOTRECODE_VERIFY_FC_NODE').pipe(Config.withDefault('')),
  /** `1`: also fork the VM from a snapshot. Off by default: on aarch64 (the Pi) a restored guest's timer never fires
   * again (firecracker-microvm/firecracker#6313), so the copy cannot join there. */
  fork: Config.String('NOTRECODE_VERIFY_FC_FORK').pipe(Config.withDefault('')),
})

describe('microvm provider: a real Firecracker microVM', () => {
  it.live(
    'boots a rootless Firecracker VM over ssh, its worker enrolls through MMDS, runs fleet.run in the guest, and release removes it',
    () =>
      Effect.gen(function* () {
        const env = yield* settings
        if (env.enabled !== '1') return
        const fleet = yield* makeTestCoordinator({ host: '0.0.0.0', leaseTtlMs: 10_000, heartbeatMs: 1_000 })
        const coordinator = { ...fleet, url: fleet.url.replace('0.0.0.0', env.callbackHost) }
        const dir = yield* scratch
        const kernel = yield* boot({
          dir,
          coordinator,
          compute: { enrollTimeoutMs: 120_000 },
          extra: [consoleTail({ ssh: env.ssh, target: env.target, dir: env.dir })],
          adapters: [
            microvmComputePlugin({
              sshPath: env.ssh,
              connectTimeoutSeconds: 10,
              engines: ['firecracker'],
              isolation: 'microvm',
              firecrackerNetwork: 'rootless',
              hosts: [
                {
                  name: 'real',
                  target: env.target,
                  homeRoot: `${env.dir}/machines`,
                  binaries: { firecracker: `${env.dir}/firecracker` },
                  kernelImage: `${env.dir}/vmlinux`,
                  rootfsImage: `${env.dir}/rootfs.ext4`,
                  relayCommand: [env.node, `${env.dir}/relay.mjs`],
                },
              ],
            }),
          ],
        })
        const machine = yield* kernel.invoke(computeProvision, {
          provider: 'microvm',
          machineId: 'fc-real',
          spec: { cpu: 1, memoryMb: 512, labels: ['firecracker'] },
        })
        assert.deepStrictEqual([machine.state, machine.isolation?.via], ['ready', 'firecracker (rootless)'])
        // The scratch workspace, named explicitly: a `fleet.run` that names none ships the empty snapshot, so the guest
        // would read a directory holding no `hello.txt` and print `||1` instead of the file's line.
        const ran = yield* kernel.invoke(fleetRun, {
          command: 'IFS= read -r line < hello.txt; printf "%s|%s|%s\\n" "$line" "$(uname -r)" "$(cat /proc/cpuinfo | grep -c ^processor)"',
          labels: ['firecracker'],
          workspace: dir.workspace,
        })
        assert.match(ran.result.stdout, /^hello from the workspace\|6\.1\.\d+\+?\|1\n$/)
        // The guest answers, not this machine: the placement and the exit both name the worker the VM enrolled as.
        assert.deepStrictEqual([ran.placement.chosen, ran.placement.workerId, ran.result.ranOn], ['remote', 'fc-real', 'fc-real'])
        assert.strictEqual(ran.result.stdout.split('|')[0] ?? '', 'hello from the workspace')
        // Printed so the periodic report records what the guest was.
        yield* Effect.log(`fc-real ran in guest kernel ${ran.result.stdout.trim().split('|')[1] ?? ''} on ${ran.result.ranOn}`)

        // Fork: what the source prepared in memory (a tmpfs file) is in the copy restored from its snapshot; the copy
        // enrolls with its own token on its own port, and the source keeps serving.
        if (env.fork === '1') {
          yield* kernel.invoke(fleetRun, { command: 'echo prepared-in-memory > /tmp/notrecode-prepared', workerId: 'fc-real' })
          const [forkTime, [copy]] = yield* Effect.timed(kernel.invoke(computeFork, { machineId: 'fc-real' }))
          const forkMs = Duration.toMillis(forkTime)
          assert.deepStrictEqual([copy?.state, copy?.forkedFrom, copy?.isolation?.via], ['ready', 'fc-real', 'firecracker (rootless)'])
          const inCopy = yield* kernel.invoke(fleetRun, { command: 'cat /tmp/notrecode-prepared', workerId: copy?.id ?? '' })
          assert.strictEqual(inCopy.result.stdout, 'prepared-in-memory\n')
          const inSource = yield* kernel.invoke(fleetRun, { command: 'echo still-here', workerId: 'fc-real' })
          assert.strictEqual(inSource.result.stdout, 'still-here\n')
          yield* Effect.log(`fc-real forked from a snapshot in ${forkMs} ms (snapshot, restore, enroll); the copy kept the source's memory`)
          if (copy !== undefined) assert.strictEqual((yield* kernel.invoke(computeRelease, { machineId: copy.id, confirm: true })).state, 'released')
        }

        const released = yield* kernel.invoke(computeRelease, { machineId: 'fc-real', confirm: true })
        assert.deepStrictEqual([released.id, released.state], ['fc-real', 'released'])
        assert.isFalse((yield* kernel.invoke(fleetWorkers, {})).some(worker => worker.id.startsWith('fc-real')))
      }).pipe(Effect.scoped, Effect.provide(platformLayer)),
    // 400 s: ssh round trips, rootfs copies (and with the fork a memory snapshot) on an SD card, microVM boots and Node
    // worker starts on a Raspberry Pi.
    400_000,
  )
})
