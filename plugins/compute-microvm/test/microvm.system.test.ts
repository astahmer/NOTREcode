import { assert, describe, it } from '@effect/vitest'
import { microvmComputePlugin, type MicrovmComputeOptions, microvmExposures, microvmProbe } from '@notrecode/compute-microvm'
import { fleetEnroll, fleetRun, fleetWorkers } from '@notrecode/fleet'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { healthList, healthReport } from '@notrecode/health/contracts'
import { healthPlugin } from '@notrecode/health'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { Cause, Config, Deferred, Effect, Fiber, FileSystem, Option, Path, Queue, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Shell } from '@notrecode/compute/shell'
import { computeFork, computeGet, computeList, computeProvision, computeRelease } from '@notrecode/compute/contracts'
import { computeRender } from '@notrecode/compute'
import { boot, coordinator, platformLayer, ratePerHour, type Scratch, scratch } from '@notrecode/compute/testing'

/** The parts of the Firecracker config file the test reads. */
const VmConfig = Schema.Struct({
  'boot-source': Schema.Struct({ boot_args: Schema.String }),
  'machine-config': Schema.Struct({ vcpu_count: Schema.Number, mem_size_mib: Schema.Number }),
  'network-interfaces': Schema.Array(Schema.Struct({ host_dev_name: Schema.String })),
})

/** A Node worker process boots in about 1 s idle but more than the harness's 5 s under heavy load. */
const enrollTimeoutMs = 30_000

const live = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.scoped(body).pipe(Effect.provide(platformLayer))

/** Remembers each enrollment token, so a test can look for it where it must not be. */
const tokenTap = (tokens: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'token-tap',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(fleetEnroll).observe({
        name: 'tokens',
        tap: event => (event._tag === 'Succeeded' ? Ref.update(tokens, all => [...all, event.output.token]) : Effect.void),
      }),
    ]),
  })

/** Resolves with the reason of the first successful release (the idle reaper's, in the gVisor test). */
const releaseTap = (released: Deferred.Deferred<string>) =>
  definePlugin({
    id: 'release-tap',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(computeRelease).observe({
        name: 'released',
        tap: event => (event._tag === 'Succeeded' ? Effect.asVoid(Deferred.succeed(released, event.output.reason ?? '')) : Effect.void),
      }),
    ]),
  })

/** Every `health.report` that was stored, in order. */
const healthTap = (reports: Queue.Queue<typeof healthReport.input.Type>) =>
  definePlugin({
    id: 'health-tap',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(healthReport).observe({
        name: 'reports',
        tap: event => (event._tag === 'Succeeded' ? Effect.asVoid(Queue.offer(reports, event.input)) : Effect.void),
      }),
    ]),
  })

const mkfifo = (file: string) =>
  Shell.run({ command: '/usr/bin/mkfifo', args: [file], timeoutMs: 10_000, what: 'mkfifo', hint: 'needs /usr/bin/mkfifo' }).pipe(
    Effect.flatMap(outcome => Shell.requireSuccess(outcome, 'mkfifo', 'needs /usr/bin/mkfifo')),
  )

const workerMain = Effect.flatMap(Path.Path, path => path.fromFileUrl(new URL(import.meta.resolve('@notrecode/fleet/worker-main'))))

/**
 * Whether this host's `/bin/sh` gives a background job a process group of its own, which is what the fake host's `ssh`
 * asks for with `set -m`: a process on a remote host is not a child of ssh, and `Shell.run` kills the ssh client's
 * process group when it returns, so a guest left in that group dies with the client. `dash`, Ubuntu's `/bin/sh`, refuses
 * job control without a terminal (`set: can't access tty; job control turned off`), so the guest stays in ssh's group and
 * never enrolls — the GitHub runner's `worker vm-1 did not join within 30000 ms`. bash, on macOS and Linux, moves the
 * job into its own group. Measured by starting one `sleep` the way the fake host starts a guest and reading both ids back.
 */
const guestProcessGroup = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const script =
    'set -m; sleep 5 >/dev/null 2>&1 & child=$!; child_group=$(ps -o pgid= -p "$child" | tr -d " "); shell_group=$(ps -o pgid= -p $$ | tr -d " "); kill "$child" 2>/dev/null; printf "%s %s\n" "$child_group" "$shell_group"'
  const spawned = yield* spawner.spawn(ChildProcess.make('/bin/sh', ['-c', script], { stdin: 'ignore' }))
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(spawned.stdout)), Stream.mkString(Stream.decodeText(spawned.stderr)), spawned.exitCode],
    { concurrency: 'unbounded' },
  )

  const [childGroup, shellGroup] = stdout.trim().split(' ')
  const said = `${stdout}${stderr}`.trim()
  if (childGroup === undefined || shellGroup === undefined || childGroup === '' || shellGroup === '')
    return { ok: false, reason: `/bin/sh exited ${Number(exitCode)} without naming the process groups: ${said || 'no output'}` }
  if (childGroup === shellGroup)
    return {
      ok: false,
      reason: `a background job stays in /bin/sh's own process group here (${said || 'no job control'}), so the guest would die with the ssh client`,
    }
  return { ok: true, reason: '' }
})

/**
 * Whether this host runs the guest the microVM tests stand in for: a real `@notrecode/fleet/worker-main` process enrolling
 * on a real coordinator, exactly what the fake host's fake Firecracker, docker and smolvm start. A host where it never
 * enrolls proves nothing about the microVM lifecycle (the worker needs a language runtime it can load, a loopback socket
 * it may dial, and a process group that outlives the ssh client), so the file skips there with the reason instead of
 * failing the suite for the host's shape — and runs everywhere else. Measured here: enrolled in ~1 s, so 30 s is the
 * bound for a host that never will.
 */
const guestWorker = Effect.gen(function* () {
  const groups = yield* guestProcessGroup
  if (!groups.ok) return groups
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fleet = yield* coordinator
  const token = yield* fleet.issueEnrollmentToken(60_000)
  const home = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-guest-' }), 'home')
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const spawned = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [yield* workerMain, '--url', fleet.url, '--id', 'guest-probe', '--token', token, '--home', home, '--slots', '1'], {
      extendEnv: true,
    }),
  )
  const output = yield* Effect.all([Stream.mkString(Stream.decodeText(spawned.stdout)), Stream.mkString(Stream.decodeText(spawned.stderr))], {
    concurrency: 'unbounded',
  }).pipe(Effect.forkScoped)
  const joined = yield* fleet.awaitWorker('guest-probe').pipe(Effect.timeoutOption('30 seconds'))
  yield* spawned.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)
  if (Option.isSome(joined)) return { ok: true, reason: '' }
  const [stdout, stderr] = yield* Fiber.join(output)

  return { ok: false, reason: `${stdout}${stderr}`.trim() || 'the worker exited without printing a reason' }
})

const guest = await Effect.runPromise(
  Effect.scoped(guestWorker).pipe(
    Effect.provide(platformLayer),
    Effect.catchCause(cause => Effect.succeed({ ok: false, reason: Cause.pretty(cause) })),
  ),
)
/** Named in the suite title, so a skipped run says why without a log nobody reads. */
const guestSkip = guest.ok ? undefined : `skipped: this host cannot run the fixture's guest worker (${guest.reason.split('\n')[0] ?? ''})`

/**
 * A fake host: `ssh` runs the remote script here with a PATH whose first entry holds fake `firecracker`, `curl`, `ip`,
 * `iptables`, `sudo`, `sysctl`, `docker` and `runsc`. Each logs its argv to one file. The fake firecracker plays the
 * guest: it opens its "API socket", waits on a FIFO until the fake curl delivered the MMDS document, then reads the
 * token out of that document and execs the real fleet worker, as the guest init does inside a real microVM.
 */
const fakeHost = (dir: Scratch, input: { readonly runsc: boolean; readonly smolvm?: boolean; readonly firecracker?: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = path.join(dir.root, 'host-bin')
    const log = path.join(dir.root, 'host.log')
    const pidFile = path.join(dir.root, 'container.pid')
    const claimGate = path.join(dir.root, 'claim-gate')
    yield* fs.makeDirectory(bin, { recursive: true })
    const node = process.execPath
    const worker = yield* workerMain
    const tool = (name: string, body: string) =>
      Effect.gen(function* () {
        const file = path.join(bin, name)
        yield* fs.writeFileString(file, `#!/bin/sh\nprintf '%s %s\\n' ${name} "$*" >> '${log}'\n${body}\n`)
        yield* fs.chmod(file, 0o755)

        return file
      })
    yield* tool(
      input.firecracker === false ? 'no-firecracker' : 'firecracker',
      [
        '/usr/bin/mkfifo mmds.fifo',
        ': > fc.sock',
        'read -r _ < mmds.fifo',
        'IFS= read -r doc < mmds.json',
        `field() { value=\${doc#*\\"$1\\":\\"}; printf '%s' "\${value%%\\"*}"; }`,
        'NOTRECODE_ENROLLMENT_TOKEN=$(field token)',
        'export NOTRECODE_ENROLLMENT_TOKEN',
        'labels=$(field labels)',
        `exec '${node}' '${worker}' --url "$(field coordinatorUrl)" --id "$(field machineId)" --home "$PWD/guest" --slots "$(field slots)" --tools "$(field tools)" \${labels:+--labels "$labels"}`,
      ].join('\n'),
    )
    // The Firecracker API as the scripts use it: the MMDS document releases the fake guest; a snapshot saves the VM's
    // `prepared` file as its "memory", and loading one brings it back in the copy.
    yield* tool(
      'curl',
      [
        `url=''; for arg; do case "$arg" in http*) url=$arg;; esac; done`,
        'case "$url" in',
        `  */mmds) IFS= read -r document; printf '%s\\n' "$document" > mmds.json; printf 'go\\n' > mmds.fifo;;`,
        '  */snapshot/create) if [ -f prepared ]; then /bin/cp prepared snap.mem; else : > snap.mem; fi; : > snap.vmstate;;',
        // A restore that loads the batch releases the claim gate, once: a sibling may still be held there.
        `  */snapshot/load) /bin/cp snap.mem prepared; if /bin/mkdir "${claimGate}.released" 2>/dev/null; then echo go > "${claimGate}"; fi;;`,
        'esac',
      ].join('\n'),
    )
    // The only `wc -l` in the generated scripts counts a batch's claims. When the fork test puts a FIFO at `claim-gate`,
    // the first restore to count holds there with its claim published; the copy that reaches `snapshot/load` releases it,
    // so two restores always overlap at the claim/count boundary instead of racing by chance.
    yield* tool(
      'wc',
      [
        `if [ -p "${claimGate}" ] && /bin/mkdir "${claimGate}.taken" 2>/dev/null; then`,
        `  : > "${claimGate}.reached"`,
        `  read -r _ < "${claimGate}"`,
        'fi',
        'exec /usr/bin/wc "$@"',
      ].join('\n'),
    )
    yield* tool('ip', 'if [ "$1" = link ] && [ "$2" = show ]; then exit 1; fi')
    yield* tool('iptables', 'case " $* " in *" -C "*) exit 1;; esac')
    yield* tool('sysctl', '')
    // The host is Linux whatever runs the test, so Firecracker's OS requirement holds.
    yield* tool('uname', 'case "$1" in -m) echo x86_64;; *) echo Linux;; esac')
    yield* tool('sudo', 'if [ "$1" = -n ]; then shift; fi\nexec "$@"')
    yield* tool(
      'docker',
      [
        `if [ "$1" = info ]; then printf 'io.containerd.runc.v2 runc ${input.runsc ? 'runsc ' : ''}\\n'; exit 0; fi`,
        `if [ "$1" = rm ]; then if [ -f '${pidFile}' ]; then read -r pid < '${pidFile}'; kill "$pid" 2>/dev/null; /bin/rm -f '${pidFile}'; fi; exit 0; fi`,
        `if [ -n "$NOTRECODE_ENROLLMENT_TOKEN" ]; then printf 'docker token-env=set\\n' >> '${log}'; fi`,
        'while [ "$#" -gt 0 ] && [ "$1" != fake-image ]; do shift; done',
        'shift',
        // The image's command is `notre worker join {url}`; here the real worker entry stands in for `notre`.
        'shift 3',
        'set -m',
        `'${node}' '${worker}' --url "$@" </dev/null >/dev/null 2>&1 &`,
        `printf '%s\\n' "$!" > '${pidFile}'`,
      ].join('\n'),
    )
    if (input.runsc) yield* tool('runsc', '')
    const smolvmState = path.join(dir.root, 'smolvm-state')
    if (input.smolvm)
      // A machine is a directory; `exec` runs the command in it (a detached one in its own process group, like a guest
      // process), with --secret-env copied from this environment and NOTRECODE_GUEST_RUN standing in for the guest's /tmp.
      // `branch` copies the parent's `prepared` file: the state a real branch shares copy-on-write.
      yield* tool(
        'smolvm',
        [
          `STATE='${smolvmState}'`,
          'shift',
          'command=$1',
          'shift',
          "name=''; from=''; detach=''; secret=''; prefix=''; count=1",
          'while [ "$#" -gt 0 ]; do',
          '  case "$1" in',
          '    --name) name=$2; shift 2;;',
          '    --from) from=$2; shift 2;;',
          '    --name-prefix) prefix=$2; shift 2;;',
          '    --count) count=$2; shift 2;;',
          '    --image|--cpus|--mem) shift 2;;',
          '    --detach) detach=1; shift;;',
          '    --secret-env) secret=$2; shift 2;;',
          '    --) shift; break;;',
          '    *) shift;;',
          '  esac',
          'done',
          'clone() { /bin/mkdir -p "$STATE/$1"; if [ -f "$STATE/$from/prepared" ]; then /bin/cp "$STATE/$from/prepared" "$STATE/$1/prepared"; fi; }',
          'case "$command" in',
          '  status) [ -d "$STATE/$name" ]; exit $?;;',
          '  create) /bin/mkdir -p "$STATE/$name"; exit 0;;',
          '  start) exit 0;;',
          // A warm-pool branch fails while `pool-fail` exists and waits for a line on the `pool-gate` FIFO while it exists.
          `  branch) if [ -n "$prefix" ]; then i=0; while [ "$i" -lt "$count" ]; do clone "$prefix-$i"; i=$((i + 1)); done; exit 0; fi; case "$name" in notrecode-pool-*) if [ -f '${dir.root}/pool-fail' ]; then echo 'no memory left for another branch' >&2; exit 1; fi; if [ -p '${dir.root}/pool-gate' ]; then read -r _ < '${dir.root}/pool-gate'; fi;; esac; clone "$name"; exit 0;;`,
          '  branch-release) [ -d "$STATE/$name" ]; exit $?;;',
          '  delete) if [ -f "$STATE/$name/notrecode-worker.pid" ]; then read -r pid < "$STATE/$name/notrecode-worker.pid"; kill "$pid" 2>/dev/null; fi; /bin/rm -rf "$STATE/$name"; exit 0;;',
          'esac',
          'NOTRECODE_GUEST_RUN="$STATE/$name"',
          'export NOTRECODE_GUEST_RUN',
          'if [ -n "$secret" ]; then guest=${secret%%=*}; source=${secret#*=}; eval "value=\\$$source"; export "$guest=$value"; fi',
          'cd "$STATE/$name" || exit 1',
          'if [ -n "$detach" ]; then set -m; "$@" </dev/null >worker.log 2>&1 & exit 0; fi',
          'exec "$@"',
        ].join('\n'),
      )
    const sshArgv = path.join(dir.root, 'ssh-argv.log')
    // Job control gives the guest its own process group, as a process on a remote host is not a child of ssh.
    const ssh = yield* tool(
      'ssh',
      `printf '%s\\n' "$*" >> '${sshArgv}'\nwhile [ "$#" -gt 1 ]; do shift; done\nPATH='${bin}:/usr/bin:/bin:/usr/sbin:/sbin'\nexport PATH\nexec /bin/sh -c "set -m\n$1"`,
    )
    const kernel = path.join(dir.root, 'vmlinux')
    const rootfs = path.join(dir.root, 'rootfs.ext4')
    yield* fs.writeFileString(kernel, 'kernel')
    yield* fs.writeFileString(rootfs, 'rootfs')
    const kvm = path.join(dir.root, 'kvm')
    yield* fs.writeFileString(kvm, '')

    const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
    return { ssh, log, sshArgv, kernel, rootfs, kvm, smolvmState, worker, readLog: read(log), readSshArgv: read(sshArgv) }
  })

const hostOptions = (dir: Scratch, host: Effect.Success<ReturnType<typeof fakeHost>>, extra: Partial<MicrovmComputeOptions>): MicrovmComputeOptions => ({
  sshPath: host.ssh,
  hosts: [
    {
      name: 'box',
      target: 'me@box',
      homeRoot: dir.homes,
      costMicrosPerHour: ratePerHour,
      kernelImage: host.kernel,
      rootfsImage: host.rootfs,
      image: 'fake-image',
    },
  ],
  ...extra,
})

/** What a channel prints for one call: the exposure's render spec over the real output. */
const printed = (operation: string, output: Schema.Json | undefined, input: Schema.Json | undefined) => {
  const spec = operation === microvmProbe.id ? (microvmExposures[0]?._tag === 'Tool' ? microvmExposures[0].render : undefined) : computeRender(operation)
  const rendered = spec === undefined ? undefined : renderOutput({ spec, output, input })
  return (rendered?.lines ?? []).map(line => (line.status ? `! ${line.text}` : line.text)).join('\n')
}

/** Recorded CLI output (golden rule 9), written only with `NOTRECODE_SCREENSHOTS=1`. */
const record = (name: string, text: string) =>
  Effect.gen(function* () {
    const enabled = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
    if (enabled !== '1') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.resolve(import.meta.dirname, '..', 'artifacts', name), text)
  })

describe.skipIf(guestSkip !== undefined)(guestSkip === undefined ? 'compute-microvm on a fake host' : `compute-microvm on a fake host (${guestSkip})`, () => {
  it.live(
    'with KVM: a Firecracker microVM gets its token through MMDS, joins, runs a command and is torn down with its tap and NAT',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* fakeHost(dir, { runsc: false })
          const tokens = yield* Ref.make<ReadonlyArray<string>>([])
          const kernel = yield* boot({
            dir,
            coordinator: yield* coordinator,
            compute: { enrollTimeoutMs },
            extra: [tokenTap(tokens)],
            adapters: [microvmComputePlugin(hostOptions(dir, host, { kvmDevice: host.kvm }))],
          })
          const probed = yield* kernel.invoke(microvmProbe, {})
          assert.deepStrictEqual(
            probed.map(entry => [entry.os, entry.kvm, entry.engine, entry.isolation?.kind, entry.canFork]),
            [['Linux', 'yes', 'firecracker', 'microvm', true]],
          )

          const provisionInput = { provider: 'microvm', machineId: 'vm-1', spec: { labels: ['microvm'], cpu: 2, memoryMb: 256 } }
          const machine = yield* kernel.invoke(computeProvision, provisionInput)
          assert.deepStrictEqual(
            [machine.state, machine.workerId, machine.isolation],
            ['ready', 'vm-1', { kind: 'microvm', via: 'firecracker', warning: null }],
          )
          const ran = yield* kernel.invoke(fleetRun, {
            command: 'IFS= read -r line < hello.txt; printf "%s\\n" "$line"',
            labels: ['microvm'],
            workspace: dir.workspace,
          })
          // The run names the workspace: `fleet.run` ships no snapshot without one (the coordinator's cwd may hold the
          // installation), so `hello.txt` would not be there to read and the shell would print an empty line.
          assert.deepStrictEqual([ran.result.ranOn, ran.result.stdout], ['vm-1', 'hello from the workspace\n'])

          const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(VmConfig))(
            yield* fs.readFileString(path.join(dir.homes, 'vm-1', 'vm', 'vm.json')),
          )
          assert.deepStrictEqual(
            [config['machine-config'], config['network-interfaces'][0]?.host_dev_name, config['boot-source'].boot_args.includes('ip=172.30.1.2::172.30.1.1')],
            [{ vcpu_count: 2, mem_size_mib: 256 }, 'mvm1', true],
          )
          assert.isTrue(yield* fs.exists(path.join(dir.homes, 'slots', '1')))
          const listed = yield* kernel.invoke(computeList, {})
          const shown = yield* kernel.invoke(computeGet, { machineId: 'vm-1' })

          const released = yield* kernel.invoke(computeRelease, { machineId: 'vm-1', confirm: true })
          assert.strictEqual(released.state, 'released')
          assert.isAbove(released.costMicros, 0)
          assert.isFalse((yield* kernel.invoke(fleetWorkers, {})).some(worker => worker.id === 'vm-1'))
          assert.isFalse(yield* fs.exists(path.join(dir.homes, 'vm-1')))
          assert.isFalse(yield* fs.exists(path.join(dir.homes, 'slots', '1')))
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
          assert.deepStrictEqual(
            usage.groups.filter(group => group.key === 'microvm').map(group => [group.calls, group.costMicros]),
            [[1, released.costMicros]],
          )

          const log = yield* host.readLog
          assert.include(log, 'firecracker --api-sock fc.sock --config-file vm.json')
          assert.include(log, 'ip tuntap add dev mvm1 mode tap')
          assert.include(log, 'iptables -t nat -A POSTROUTING -s 172.30.1.0/24 -j MASQUERADE')
          assert.include(log, 'iptables -t nat -D POSTROUTING -s 172.30.1.0/24 -j MASQUERADE')
          assert.include(log, 'ip link del mvm1')
          const sshArgv = yield* host.readSshArgv
          assert.include(sshArgv, '-o BatchMode=yes')
          const token = (yield* Ref.get(tokens))[0] ?? 'missing'
          assert.notInclude(log, token)
          assert.notInclude(sshArgv, token)

          yield* record(
            'compute-microvm-session.txt',
            `${[
              ['notre compute microvm probe', printed(microvmProbe.id, probed, {})],
              [
                'notre compute provision --provider microvm --id vm-1 --labels microvm --cpu 2 --memory-mb 256',
                printed(computeProvision.id, machine, provisionInput),
              ],
              ['notre compute list', printed(computeList.id, listed, {})],
              ['notre compute show vm-1', printed(computeGet.id, shown, { machineId: 'vm-1' })],
              ['notre compute release vm-1 --confirm', printed(computeRelease.id, released, { machineId: 'vm-1' })],
            ]
              .map(([command, text]) => `$ ${command}\n${text}`)
              .join('\n\n')}\n`,
          )
        }),
      ),
    // 90 s: six host scripts (each a shell plus fake tools) and one Node worker that joins over a real socket; measured
    // 34 s at load average 115, over 60 s when a real microVM boots beside it.
    90_000,
  )

  it.live(
    'Firecracker fork: one snapshot of the paused source, two restored copies each on its own tap with a fresh MMDS token and address, the source keeps running',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* fakeHost(dir, { runsc: false })
          const tokens = yield* Ref.make<ReadonlyArray<string>>([])
          const kernel = yield* boot({
            dir,
            coordinator: yield* coordinator,
            compute: { enrollTimeoutMs },
            extra: [tokenTap(tokens)],
            adapters: [microvmComputePlugin(hostOptions(dir, host, { kvmDevice: host.kvm, jailer: false }))],
          })
          const base = yield* kernel.invoke(computeProvision, { provider: 'microvm', machineId: 'base', spec: { labels: ['fc'] } })
          assert.strictEqual(base.state, 'ready')
          // What the source had prepared: in a real VM its memory and disk; here a file the fake snapshot carries over.
          yield* fs.writeFileString(path.join(dir.homes, 'base', 'vm', 'prepared'), 'tools installed\n')

          // Both restores must overlap: the FIFO holds the first one at its claim count until the other has loaded the
          // snapshot and removed the batch, so a copy that counts its claims after a sibling cleaned up is exercised
          // every run rather than by chance.
          const gate = path.join(dir.root, 'claim-gate')
          yield* mkfifo(gate)
          const copies = yield* kernel.invoke(computeFork, { machineId: 'base', count: 2 })
          yield* fs.remove(gate).pipe(Effect.ignore)
          assert.isTrue(yield* fs.exists(`${gate}.reached`))
          assert.deepStrictEqual(
            copies.map(copy => [copy.state, copy.forkedFrom, copy.workerId === copy.id, copy.isolation?.via]),
            [
              ['ready', 'base', true, 'firecracker'],
              ['ready', 'base', true, 'firecracker'],
            ],
          )
          const Mmds = Schema.fromJsonString(Schema.Struct({ notrecode: Schema.Struct({ machineId: Schema.String, network: Schema.String }) }))
          for (const copy of copies) {
            const root = path.join(dir.homes, copy.id, 'vm')
            assert.strictEqual(yield* fs.readFileString(path.join(root, 'prepared')), 'tools installed\n')
            const slot = (yield* fs.readFileString(path.join(dir.homes, copy.id, 'slot'))).trim()
            const mmds = yield* Schema.decodeUnknownEffect(Mmds)(yield* fs.readFileString(path.join(root, 'mmds.json')))
            assert.deepStrictEqual(mmds.notrecode, { machineId: copy.id, network: `172.30.${slot}.2/24 172.30.${slot}.1` })
          }
          const workers = (yield* kernel.invoke(fleetWorkers, {})).map(worker => worker.id).sort()
          assert.deepStrictEqual(workers, ['base', ...copies.map(copy => copy.id)].sort())
          // The last copy to restore removed the batch snapshot.
          assert.deepStrictEqual(yield* fs.readDirectory(path.join(dir.homes, 'base', 'snapshots')), [])

          const log = yield* host.readLog
          // The fake tools' own lines (the ssh line carries whole scripts): what each host command was called with.
          const calls = log.split('\n').filter(line => /^(?:curl|firecracker) /.test(line))
          const at = (needle: string) => calls.findIndex(line => line.includes(needle))
          assert.strictEqual(calls.filter(line => line.includes('http://localhost/snapshot/create')).length, 1)
          assert.isBelow(at('{"state":"Paused"}'), at('http://localhost/snapshot/create'))
          assert.isBelow(at('http://localhost/snapshot/create'), at('{"state":"Resumed"}'))
          for (const slot of ['2', '3']) assert.include(log, `"network_overrides":[{"iface_id":"eth0","host_dev_name":"mvm${slot}"}]`)
          assert.strictEqual(calls.filter(line => line.startsWith('firecracker --api-sock fc.sock') && !line.includes('--config-file')).length, 2)
          for (const token of yield* Ref.get(tokens)) assert.notInclude(log, token)

          for (const machine of [...copies, base]) yield* kernel.invoke(computeRelease, { machineId: machine.id, confirm: true })
          assert.deepStrictEqual(yield* fs.readDirectory(dir.homes).pipe(Effect.map(entries => entries.filter(entry => entry !== 'slots'))), [])
          assert.deepStrictEqual(yield* fs.readDirectory(path.join(dir.homes, 'slots')), [])
        }),
      ),
    // 90 s: three Node workers join over real sockets through a dozen host scripts on a heavily loaded machine.
    90_000,
  )

  it.live(
    'without KVM: a gVisor container (docker --runtime runsc) is chosen, said so with a warning, and released by the idle reaper',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* fakeHost(dir, { runsc: true })
          const tokens = yield* Ref.make<ReadonlyArray<string>>([])
          const released = yield* Deferred.make<string>()
          const kernel = yield* boot({
            dir,
            coordinator: yield* coordinator,
            compute: { idleCheckMs: 100, enrollTimeoutMs },
            extra: [tokenTap(tokens), releaseTap(released)],
            adapters: [
              microvmComputePlugin(hostOptions(dir, host, { kvmDevice: path.join(dir.root, 'no-kvm'), workerHome: path.join(dir.root, 'container-home') })),
            ],
          })
          const provisionInput = { provider: 'microvm', machineId: 'ct-1', spec: { labels: ['sandboxed'], idleTtlMs: 1 } }
          const machine = yield* kernel.invoke(computeProvision, provisionInput)
          assert.deepStrictEqual([machine.state, machine.isolation?.kind, machine.isolation?.via], ['ready', 'gvisor', 'docker+runsc'])
          assert.include(machine.isolation?.warning ?? '', 'no microVM engine is usable (firecracker: missing KVM')
          assert.match(yield* Deferred.await(released), /^idle for \d+ ms \(TTL 1 ms\)$/)
          assert.isFalse(yield* fs.exists(path.join(dir.homes, 'ct-1')))

          const log = yield* host.readLog
          assert.include(
            log,
            'docker run --detach --name notrecode-ct-1 --label notrecode.compute=ct-1 --env NOTRECODE_ENROLLMENT_TOKEN --runtime runsc fake-image',
          )
          assert.include(log, 'docker token-env=set')
          assert.include(log, 'docker rm --force notrecode-ct-1')
          assert.notInclude(log, 'firecracker --api-sock')
          assert.notInclude(log, (yield* Ref.get(tokens))[0] ?? 'missing')
          yield* record(
            'compute-microvm-gvisor.txt',
            `$ notre compute provision --provider microvm --id ct-1 --labels sandboxed --idle-ttl-ms 1\n${printed(computeProvision.id, machine, provisionInput)}\n`,
          )
        }),
      ),
    // 60 s: four host scripts and one Node worker that joins over a real socket, then the idle reaper (100 ms) releases
    // it; measured 9 s at load average 85.
    60_000,
  )

  it.live(
    'smolvm: a libkrun microVM gets its token through --secret-env, and compute.fork copies it into two machines that each enroll on their own',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* fakeHost(dir, { runsc: false, smolvm: true, firecracker: false })
          const tokens = yield* Ref.make<ReadonlyArray<string>>([])
          const kernel = yield* boot({
            dir,
            coordinator: yield* coordinator,
            compute: { enrollTimeoutMs },
            extra: [tokenTap(tokens)],
            adapters: [
              microvmComputePlugin(
                hostOptions(dir, host, {
                  kvmDevice: host.kvm,
                  // The fake smolvm runs each machine in its own directory: a relative worker home stays per machine.
                  workerHome: 'worker-home',
                  workerCommand: [process.execPath, host.worker, '--url', '{url}'],
                }),
              ),
            ],
          })
          const [probed] = yield* kernel.invoke(microvmProbe, {})
          assert.deepStrictEqual([probed?.engine, probed?.canFork], ['smolvm', true])
          const parent = yield* kernel.invoke(computeProvision, { provider: 'microvm', machineId: 'base', spec: { labels: ['prepared'] } })
          assert.deepStrictEqual([parent.state, parent.isolation?.via], ['ready', 'smolvm (libkrun)'])
          // What a user would have prepared in the base machine: installed tools, a warm cache.
          yield* fs.writeFileString(path.join(host.smolvmState, 'notrecode-base', 'prepared'), 'tools installed\n')

          const copies = yield* kernel.invoke(computeFork, { machineId: 'base', count: 2 })
          assert.deepStrictEqual(
            copies.map(copy => [copy.state, copy.forkedFrom, copy.workerId === copy.id, copy.spec.labels]),
            [
              ['ready', 'base', true, ['prepared']],
              ['ready', 'base', true, ['prepared']],
            ],
          )
          for (const copy of copies)
            assert.strictEqual(yield* fs.readFileString(path.join(host.smolvmState, `notrecode-${copy.id}`, 'prepared')), 'tools installed\n')
          const workers = (yield* kernel.invoke(fleetWorkers, {})).map(worker => worker.id).sort()
          assert.deepStrictEqual(workers, ['base', ...copies.map(copy => copy.id)].sort())

          for (const machine of [...copies, parent])
            assert.strictEqual((yield* kernel.invoke(computeRelease, { machineId: machine.id, confirm: true })).state, 'released')
          assert.deepStrictEqual(yield* fs.readDirectory(host.smolvmState), [])
          const log = yield* host.readLog
          assert.include(log, 'smolvm machine start --name notrecode-base --branchable')
          assert.match(log, /smolvm machine branch --from notrecode-base --name-prefix notrecode-base-f[0-9a-f]{3} --count 2 --no-wait-ready/)
          assert.include(log, '--secret-env NOTRECODE_ENROLLMENT_TOKEN=NOTRECODE_ENROLLMENT_TOKEN')
          const issued = yield* Ref.get(tokens)
          assert.strictEqual(issued.length, 3)
          for (const token of issued) assert.notInclude(log, token)
          yield* record(
            'compute-microvm-fork.txt',
            `$ notre compute microvm probe\n${printed(microvmProbe.id, probed === undefined ? [] : [probed], {})}\n\n$ notre compute fork base --count 2\n${printed(computeFork.id, copies, { machineId: 'base', count: 2 })}\n`,
          )
        }),
      ),
    // 90 s: three Node workers join over real sockets through a dozen host scripts; the gVisor case took 9 s at load 85.
    90_000,
  )

  it.live(
    'smolvm warm pool: forks return before the refill, a failed refill is reported to health and recovers, the next fork is handed the held slot, releasing the source waits for the refill and deletes the pool',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* fakeHost(dir, { runsc: false, smolvm: true, firecracker: false })
          const reports = yield* Queue.unbounded<typeof healthReport.input.Type>()
          const kernel = yield* boot({
            dir,
            coordinator: yield* coordinator,
            compute: { enrollTimeoutMs },
            extra: [healthPlugin(), healthTap(reports)],
            adapters: [
              microvmComputePlugin(
                hostOptions(dir, host, {
                  kvmDevice: host.kvm,
                  warmPool: 1,
                  workerHome: 'worker-home',
                  workerCommand: [process.execPath, host.worker, '--url', '{url}'],
                }),
              ),
            ],
          })
          yield* kernel.invoke(computeProvision, { provider: 'microvm', machineId: 'base' })
          const pool = path.join(dir.homes, 'pool', 'notrecode-base')
          const failFlag = path.join(dir.root, 'pool-fail')
          const gate = path.join(dir.root, 'pool-gate')

          // 1. The refill after the first fork fails: the fork still succeeds, and the failure reaches health.
          yield* fs.writeFileString(failFlag, '')
          const [first] = yield* kernel.invoke(computeFork, { machineId: 'base' })
          const failed = yield* Queue.take(reports)
          assert.deepStrictEqual(
            [failed.source, failed.status, failed.problem],
            ['compute-microvm.warm-pool', undefined, 'the warm pool of notrecode-base on box could not be refilled'],
          )
          assert.include(failed.error ?? '', 'no memory left for another branch')
          const listed = yield* kernel.invoke(healthList, { source: 'compute-microvm.warm-pool' })
          assert.deepStrictEqual(
            listed.entries.map(entry => entry.state),
            ['failing'],
          )

          // 2. With the refill held at the gate, the fork has already returned and nothing is in the pool yet.
          yield* fs.remove(failFlag)
          yield* mkfifo(gate)
          const [second] = yield* kernel.invoke(computeFork, { machineId: 'base' })
          assert.deepStrictEqual([second?.state, yield* fs.readDirectory(pool)], ['ready', []])
          yield* fs.writeFileString(gate, 'go\n')
          yield* fs.remove(gate)
          const recovered = yield* Queue.take(reports)
          assert.deepStrictEqual([recovered.problem, recovered.status], [failed.problem, 'recovered'])
          const held = yield* fs.readDirectory(pool)
          assert.strictEqual(held.length, 1)
          assert.match(held[0] ?? '', /^notrecode-pool-base-\d+-0$/)

          // 3. The next fork is handed the held slot; its own refill runs on while the machines are released.
          const [warm] = yield* kernel.invoke(computeFork, { machineId: 'base' })
          assert.deepStrictEqual([first?.state, warm?.state, warm?.forkedFrom], ['ready', 'ready', 'base'])
          assert.notInclude(yield* fs.readDirectory(pool), held[0])
          const log = yield* host.readLog
          assert.include(log, `smolvm machine branch --from notrecode-base --name ${held[0]} --branchable --no-wait-ready`)

          for (const machine of [warm, second, first]) if (machine !== undefined) yield* kernel.invoke(computeRelease, { machineId: machine.id, confirm: true })
          // Releasing the source waits for the refill still running, so no slot outlives it.
          yield* kernel.invoke(computeRelease, { machineId: 'base', confirm: true })
          assert.deepStrictEqual(yield* fs.readDirectory(host.smolvmState), [])
          assert.isFalse(yield* fs.exists(pool))
        }),
      ),
    // 90 s: three Node workers join over real sockets through the fake host's scripts on a heavily loaded machine.
    90_000,
  )
})
