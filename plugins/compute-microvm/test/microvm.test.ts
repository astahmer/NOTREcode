import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { computePlugin, computeProviders, computeProvision } from '@notrecode/compute'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { microvmComputePlugin, type MicrovmComputeOptions, type MicrovmHost, MicrovmScripts, microvmProbe } from '../src/index.ts'

const host: MicrovmHost = { name: 'pi', target: 'me@pi', kernelImage: '/srv/vmlinux', rootfsImage: '/srv/rootfs.ext4', image: 'ghcr.io/me/notre:1' }

/** A Linux host with everything Firecracker needs; each case removes what it is about. */
const complete = MicrovmScripts.parseProbe({
  host,
  stdout: [
    'kvm=yes',
    'os=Linux',
    'arch=aarch64',
    'firecracker=/usr/local/bin/firecracker',
    'jailer=/usr/local/bin/jailer',
    'smolvm=',
    'microsandbox=',
    'docker=/usr/bin/docker',
    'runsc=',
    'curl=/usr/bin/curl',
    'ip=/usr/sbin/ip',
    'iptables=/usr/sbin/iptables',
    'kernel=yes',
    'rootfs=yes',
    'sudo=yes',
  ].join('\n'),
})
type Probe = typeof complete
const noKvm: Probe = { ...complete, kvm: 'no', sudo: null }
const mac: Probe = { ...noKvm, os: 'Darwin', arch: 'arm64', binaries: { ...noKvm.binaries, firecracker: null, smolvm: '/opt/smolvm/smolvm' } }
const decide = (probe: Probe, options: MicrovmComputeOptions = {}, image: string | undefined = host.image) =>
  MicrovmScripts.decide({ probe, host, options, image })
const chosen = (decision: ReturnType<typeof decide>) =>
  decision._tag === 'Chosen' ? { engine: decision.engine, ...decision.isolation } : { engine: 'refused', kind: '', via: '', warning: decision.hint }

describe('microvm engine choice', () => {
  it('reads the probe lines, keeping only absolute paths as found binaries', () => {
    assert.deepStrictEqual(
      [complete.os, complete.kvm, complete.binaries.firecracker, complete.binaries.smolvm, complete.sudo],
      ['Linux', 'yes', '/usr/local/bin/firecracker', null, true],
    )
  })

  it('prefers a jailed Firecracker microVM on a complete Linux KVM host, and runs it unjailed with jailer: false', () => {
    assert.deepStrictEqual(chosen(decide(complete)), { engine: 'firecracker', kind: 'microvm', via: 'firecracker+jailer', warning: null })
    assert.strictEqual(chosen(decide(complete, { jailer: false })).via, 'firecracker')
  })

  it('on Apple Silicon picks smolvm (libkrun, no /dev/kvm), and microsandbox when smolvm is absent', () => {
    assert.deepStrictEqual(chosen(decide(mac)), { engine: 'smolvm', kind: 'microvm', via: 'smolvm (libkrun)', warning: null })
    const msb = decide({ ...mac, binaries: { ...mac.binaries, smolvm: null, microsandbox: '/opt/msb' } })
    assert.strictEqual(chosen(msb).engine, 'microsandbox')
    assert.deepStrictEqual(
      decide(mac)
        .reports.find(report => report.engine === 'firecracker')
        ?.missing.slice(0, 2),
      ['Linux (Firecracker runs only on Linux with KVM)', 'the firecracker binary'],
    )
  })

  it('without a microVM engine falls back to gVisor when docker has runsc, and says why in a warning', () => {
    const gvisor = chosen(decide({ ...noKvm, binaries: { ...noKvm.binaries, runsc: '/usr/local/bin/runsc' }, dockerRuntimes: ['runc', 'runsc'] }))
    assert.deepStrictEqual([gvisor.engine, gvisor.kind, gvisor.via], ['gvisor', 'gvisor', 'docker+runsc'])
    assert.include(gvisor.warning ?? '', 'no microVM engine is usable (firecracker: missing KVM')
  })

  it('refuses plain docker by default with a hint naming gVisor and the opt-in, and runs it only with allowPlainDocker: true and a WEAK ISOLATION warning', () => {
    const refused = decide(noKvm)
    assert.strictEqual(refused._tag, 'Refused')
    const hint = refused._tag === 'Refused' ? refused.hint : ''
    assert.include(hint, 'docker: missing allowPlainDocker: true')
    assert.include(hint, 'install gVisor')
    assert.include(hint, 'allowPlainDocker: true.')
    const plain = chosen(decide(noKvm, { allowPlainDocker: true }))
    assert.deepStrictEqual([plain.engine, plain.kind], ['docker', 'container'])
    assert.include(plain.warning ?? '', 'WEAK ISOLATION')
    assert.include(plain.warning ?? '', 'gvisor.dev')
    const unregistered = chosen(decide({ ...noKvm, binaries: { ...noKvm.binaries, runsc: '/usr/bin/runsc' } }, { allowPlainDocker: true }))
    assert.include(unregistered.warning ?? '', 'runsc install')
  })

  it('names every missing Firecracker piece, refuses with isolation: microvm, keeps to containers with isolation: container, honours engines order', () => {
    const bare: Probe = {
      ...complete,
      kvm: 'denied',
      binaries: { ...complete.binaries, firecracker: null, curl: null, iptables: null },
      kernelImage: false,
      sudo: false,
    }
    const refused = decide(bare, { isolation: 'microvm' })
    assert.strictEqual(refused._tag, 'Refused')
    assert.deepStrictEqual(
      refused.reports.map(report => report.engine),
      ['firecracker', 'smolvm', 'microsandbox'],
    )
    assert.deepStrictEqual(refused.reports[0]?.missing, [
      'access to /dev/kvm for the user (add it to the kvm group)',
      'the firecracker binary',
      'the kernel image /srv/vmlinux',
      'curl (to hand the token over through MMDS)',
      'a network: iptables (NAT for the guest), passwordless sudo for the tap device and NAT (sudo -n); or rootless: unshare (util-linux), relayCommand (the bundled relay on the machine)',
    ])
    assert.strictEqual(chosen(decide(complete, { isolation: 'container', allowPlainDocker: true })).engine, 'docker')
    assert.strictEqual(chosen(decide(complete, { engines: ['docker', 'firecracker'], allowPlainDocker: true })).engine, 'docker')
    const imageless = MicrovmScripts.decide({ probe: mac, host, options: {}, image: undefined })
    assert.include(imageless.reports.find(report => report.engine === 'smolvm')?.missing.join() ?? '', 'an OCI image with notre')
  })
})

describe('microvm rootless Firecracker', () => {
  const noSudo: Probe = { ...complete, sudo: false, userns: true, binaries: { ...complete.binaries, iptables: null, unshare: '/usr/bin/unshare' } }
  const relayHost: MicrovmHost = { ...host, relayCommand: ['/opt/node', '/opt/relay.mjs'] }

  it('without passwordless sudo runs Firecracker rootless (user namespace, no jailer) when unshare, user namespaces and a relay exist', () => {
    const decision = MicrovmScripts.decide({ probe: noSudo, host: relayHost, options: {}, image: undefined })
    assert.deepStrictEqual(decision._tag === 'Chosen' && [decision.engine, decision.network, decision.jailed, decision.isolation.via], [
      'firecracker',
      'rootless',
      false,
      'firecracker (rootless)',
    ])
    const sudoOnly = MicrovmScripts.decide({ probe: noSudo, host: relayHost, options: { firecrackerNetwork: 'sudo' }, image: undefined })
    assert.include(sudoOnly.reports[0]?.missing.join() ?? '', 'passwordless sudo')
    const neither = MicrovmScripts.decide({ probe: { ...noSudo, userns: false }, host, options: {}, image: undefined })
    assert.include(
      neither.reports[0]?.missing.join() ?? '',
      'or rootless: unprivileged user namespaces (sysctl kernel.unprivileged_userns_clone=1), relayCommand',
    )
  })

  it('creates no slot, tap or NAT on the host, and starts firecracker inside unshare with the inner relay as its only way out', () => {
    const create = MicrovmScripts.createFirecracker({
      homeRoot: '/h',
      machineId: 'vm-1',
      host,
      jailed: false,
      cpu: 1,
      memoryMb: 256,
      networkPrefix: '172.30',
      network: 'rootless',
    })
    assert.include(create, 'slot=0')
    assert.notMatch(create, /sudo|iptables|slots/)
    const start = MicrovmScripts.startFirecracker({
      root: '/h/vm-1/vm',
      home: '/h/vm-1',
      machineId: 'vm-1',
      firecracker: '/fc/firecracker',
      jailer: null,
      curl: '/usr/bin/curl',
      coordinatorUrl: 'ws://172.30.0.1:7341/fleet',
      slots: 1,
      tools: ['node'],
      labels: [],
      rootless: { relay: ['/opt/node', '/opt/relay.mjs'], coordinator: 'tcp:192.168.1.10:7341', tapAddress: '172.30.0.1', port: 7341 },
      restore: null,
    })
    assert.include(start, `exec '/opt/node' '/opt/relay.mjs' --listen unix:"$PWD"/relay.sock --connect 'tcp:192.168.1.10:7341'`)
    assert.include(start, 'exec unshare --user --map-root-user --net /bin/sh -c')
    assert.include(start, `--listen tcp:172.30.0.1:7341 --connect unix:"$PWD"/relay.sock`)
    assert.notInclude(start, 'sudo -n ip')
    assert.strictEqual(start.split('$token').length, 2)
    const destroy = MicrovmScripts.destroyFirecracker({ home: '/h/vm-1', root: '/h/vm-1/vm', slots: '/h/slots', jailed: false, networkPrefix: '172.30' })
    assert.include(destroy, `for relay in '/h/vm-1/vm/relay-in.pid' '/h/vm-1/vm/relay-out.pid'; do`)
  })
})

describe('microvm host scripts', () => {
  it('the probe only reads: uname, test and command -v, plus docker info and sudo -n true behind their conditions', () => {
    const probe = MicrovmScripts.probe({ kvmDevice: '/dev/kvm', host: { ...host, binaries: { smolvm: '/opt/smolvm/smolvm' } } })
    assert.include(probe, `if [ -e '/dev/kvm' ]; then if [ -r '/dev/kvm' ] && [ -w '/dev/kvm' ]`)
    assert.include(probe, `t_smolvm=''; if [ -x '/opt/smolvm/smolvm' ]; then t_smolvm='/opt/smolvm/smolvm'; fi`)
    assert.include(probe, 't_microsandbox=$(command -v msb 2>/dev/null)')
    assert.include(probe, `if [ -f '/srv/vmlinux' ]; then echo kernel=yes; fi`)
    assert.include(probe, 'if [ -n "$t_runsc" ] && [ -n "$t_docker" ]; then')
    assert.include(probe, 'if [ "$kvm" = yes ] && [ -n "$t_firecracker" ]; then if sudo -n true')
    assert.notMatch(probe, /\b(?:rm|mkdir|ip link|iptables -|install|apt)\b/)
  })

  it('Firecracker: the token reaches MMDS through the printf builtin and curl stdin only; the jailer chroots firecracker', () => {
    const script = MicrovmScripts.startFirecracker({
      root: "/srv/it's/vm",
      home: "/srv/it's",
      machineId: 'vm-1',
      firecracker: '/usr/local/bin/firecracker',
      jailer: '/usr/local/bin/jailer',
      curl: '/usr/bin/curl',
      coordinatorUrl: 'ws://10.0.0.2:7341',
      slots: 2,
      tools: ['node'],
      labels: ['a"b'],
      rootless: null,
      restore: null,
    })
    assert.include(script, `cd '/srv/it'"'"'s/vm' || exit 1`)
    assert.include(script, 'IFS= read -r token || exit 1')
    assert.include(script, `exec sudo -n '/usr/local/bin/jailer' --id 'vm-1' --exec-file '/usr/local/bin/firecracker' --uid "$(id -u)" --gid "$(id -g)"`)
    assert.include(script, `'"a\\"b"' "$network" "$token" | '/usr/bin/curl' --silent --show-error --fail --unix-socket fc.sock -X PUT`)
    assert.notInclude(script, 'NOTRECODE_ENROLLMENT_TOKEN')
    assert.strictEqual(MicrovmScripts.vmRoot({ home: '/h/vm-1', machineId: 'vm-1', jailed: true }), '/h/vm-1/jail/firecracker/vm-1/root')
  })

  it('Firecracker fork: the source resumes whatever the snapshot did; a copy hard-links the memory, loads paused on its own tap, gets its MMDS document, then resumes', () => {
    const snapshot = MicrovmScripts.snapshotFirecracker({
      sourceHome: '/h/base',
      sourceRoot: '/h/base/vm',
      curl: '/usr/bin/curl',
      tag: 'batch-notrecode-base-fabc',
      count: 3,
    })
    const take = snapshot.split('\n').find(line => line.includes('{"state":"Paused"}')) ?? ''
    // Paused, then the resume trap is armed before the snapshot and the disk copy can fail.
    assert.isBelow(take.indexOf('{"state":"Paused"}'), take.indexOf(`trap '`))
    assert.isBelow(take.indexOf(`trap '`), take.indexOf('snapshot/create'))
    assert.include(take, `{"state":"Resumed"}`)
    assert.include(take, `printf '%s\\n' 3 > "$snap/count"`)
    assert.include(snapshot, 'if /bin/mkdir "$snap.lock" 2>/dev/null; then')

    const fork = MicrovmScripts.forkFirecracker({
      homeRoot: '/h',
      machineId: 'base-fabc-1',
      jailed: false,
      networkPrefix: '172.30',
      network: 'sudo',
      sourceHome: '/h/base',
      sourceRoot: '/h/base/vm',
      curl: '/usr/bin/curl',
      batchTag: 'batch-notrecode-base-fabc',
    })
    assert.include(fork, `snap='/h/base/snapshots/batch-notrecode-base-fabc'`)
    // Without the batch snapshot the copy takes its own.
    assert.include(fork, `pwd)/'own-base-fabc-1'`)
    assert.include(fork, '/bin/ln -f "$snap/snap.mem" "$root/snap.mem"')
    assert.include(fork, 'if [ "$claimed" -ge "$want" ]; then /bin/rm -rf "$snap" "$snap.claims"; fi')
    assert.include(fork, 'sudo -n ip tuntap add dev "$tap" mode tap')

    const start = MicrovmScripts.startFirecracker({
      root: '/h/base-fabc-1/vm',
      home: '/h/base-fabc-1',
      machineId: 'base-fabc-1',
      firecracker: '/fc/firecracker',
      jailer: null,
      curl: '/usr/bin/curl',
      coordinatorUrl: 'ws://10.0.0.2:7341',
      slots: 1,
      tools: ['node'],
      labels: [],
      rootless: null,
      restore: { networkPrefix: '172.30' },
    })
    const lines = start.split('\n')
    const index = (needle: string) => lines.findIndex(line => line.includes(needle))
    assert.include(start, `exec '/fc/firecracker' --api-sock fc.sock )`)
    assert.notInclude(start, '--config-file')
    assert.include(start, 'network="172.30.$slot.2/24 172.30.$slot.1"')
    assert.include(start, `"resume_vm":false,"network_overrides":[{"iface_id":"eth0","host_dev_name":"'"$tap"'"}]`)
    assert.isBelow(index('snapshot/load'), index('http://localhost/mmds'))
    assert.isBelow(index('http://localhost/mmds'), index('{"state":"Resumed"}'))
    assert.strictEqual(start.split('$token').length, 2)
  })

  it('Firecracker destroy removes NAT, tap and slot before the directory, and is a no-op when the directory is gone', () => {
    const script = MicrovmScripts.destroyFirecracker({ home: '/h/vm-1', root: '/h/vm-1/vm', slots: '/h/slots', jailed: false, networkPrefix: '172.30' })
    const lines = script.split('\n')
    assert.strictEqual(lines[1], `if [ ! -d '/h/vm-1' ]; then exit 0; fi`)
    assert.include(script, 'sudo -n iptables -t nat -D POSTROUTING -s 172.30."$slot".0/24 -j MASQUERADE 2>/dev/null')
    assert.isBelow(
      lines.findIndex(line => line.includes('ip link del')),
      lines.findIndex(line => line.startsWith("/bin/rm -rf '/h/vm-1'")),
    )
  })

  it('smolvm: the token goes through --secret-env from the shell environment; a fork stops the worker it inherited', () => {
    const start = MicrovmScripts.startSmolvm({ smolvm: '/opt/smolvm', name: 'notrecode-m1', command: ['notre', 'worker', 'join', 'ws://h:1'] }).split('\n')
    assert.deepStrictEqual(start.slice(0, 2), ['IFS= read -r NOTRECODE_ENROLLMENT_TOKEN || exit 1', 'export NOTRECODE_ENROLLMENT_TOKEN'])
    assert.include(
      start[2] ?? '',
      `machine exec --name 'notrecode-m1' --detach --secret-env NOTRECODE_ENROLLMENT_TOKEN=NOTRECODE_ENROLLMENT_TOKEN -- '/bin/sh' '-c'`,
    )
    const fork = MicrovmScripts.forkSmolvm({
      homeRoot: '/h',
      machineId: 'm1-f1',
      smolvm: '/opt/smolvm',
      parent: 'notrecode-m1',
      name: 'notrecode-m1-f1',
    })
    assert.include(fork, `"$S" machine branch --from 'notrecode-m1' --name "$vm" --branchable --no-wait-ready`)
    assert.include(fork, 'read -r pid < "${NOTRECODE_GUEST_RUN:-/tmp}/notrecode-worker.pid"; kill "$pid"')
    assert.notInclude(fork, '--hold')
  })

  it('smolvm warm pool and batch: a fork claims a pool slot by atomic rename and boots nothing more; the refill is its own script under a mkdir lock with worker-stopped branches; a batch is one branch --count', () => {
    const fork = MicrovmScripts.forkSmolvm({
      homeRoot: '/h',
      machineId: 'm1-f1',
      smolvm: '/opt/smolvm',
      parent: 'notrecode-m1',
      name: 'notrecode-m1-f1',
    })
    assert.include(fork, `pool=$(cd '/h/pool/notrecode-m1' && pwd)`)
    assert.include(fork, '/bin/mv "$slot" slot-claimed 2>/dev/null; then vm=${slot##*/}')
    // The fork itself never refills: that runs after it returned.
    assert.notInclude(fork, '$pool.lock')
    const refill = MicrovmScripts.refillSmolvmPool({ homeRoot: '/h', smolvm: '/opt/smolvm', parent: 'notrecode-m1', poolSize: 2 })
    assert.include(refill, 'if ! /bin/mkdir "$pool.lock" 2>/dev/null; then echo held=busy; exit 0; fi')
    assert.include(refill, '-mmin +10')
    assert.include(refill, 'need=$((2 - have))')
    assert.include(
      refill,
      `machine branch --from 'notrecode-m1' --name "$prefix-$i" --branchable --no-wait-ready >"$pool.log" 2>&1 && "$S" machine exec --name "$prefix-$i"`,
    )
    assert.strictEqual(
      MicrovmScripts.forkBatchSmolvm({ smolvm: '/s', parent: 'notrecode-m1', prefix: 'notrecode-m1-fabc', count: 3 }).split('\n')[2],
      `exec "$S" machine branch --from 'notrecode-m1' --name-prefix 'notrecode-m1-fabc' --count 3 --no-wait-ready`,
    )
    const destroy = MicrovmScripts.destroySmolvm({ smolvm: '/s', name: 'notrecode-m1', home: '/h/m1', pool: '/h/pool/notrecode-m1' }).split('\n')
    assert.isBelow(
      destroy.findIndex(line => line.includes('/h/pool/notrecode-m1')),
      destroy.findIndex(line => line.includes(`delete --name 'notrecode-m1'`)),
    )
    assert.include(MicrovmScripts.forkBatchMicrosandbox({ msb: '/m', parent: 'p', names: ['a-0', 'a-1'] }), `exec "$M" fork 'p' --names 'a-0' 'a-1'`)
  })

  it('microsandbox: the token goes through msb exec stdin into a 0600 guest file the worker shell reads and removes', () => {
    const lines = MicrovmScripts.startMicrosandbox({ msb: '/opt/msb', name: 'notrecode-m1', command: ['notre'] }).split('\n')
    assert.include(lines[1] ?? '', `printf '%s\\n' "$token" | '/opt/msb' exec 'notrecode-m1' -- /bin/sh -c 'umask 077;`)
    assert.include(lines[2] ?? '', 'rm -f /tmp/.notrecode-enrollment; export NOTRECODE_ENROLLMENT_TOKEN')
    // The only use of the token is the printf builtin feeding msb's stdin.
    assert.strictEqual(lines.join('\n').split('$token').length, 2)
  })

  it('containers: the token is in docker’s environment, never its argv', () => {
    const script = MicrovmScripts.startContainer({
      docker: '/usr/bin/docker',
      name: 'notrecode-c1',
      runArguments: ['run', '--env', 'NOTRECODE_ENROLLMENT_TOKEN', '--runtime', 'runsc', 'img'],
    })
    const lines = script.split('\n')
    assert.deepStrictEqual(lines.slice(0, 3), [
      'IFS= read -r NOTRECODE_ENROLLMENT_TOKEN || exit 1',
      'export NOTRECODE_ENROLLMENT_TOKEN',
      `if ! removed=$('/usr/bin/docker' rm --force 'notrecode-c1' 2>&1); then`,
    ])
    assert.strictEqual(lines.at(-1), `exec '/usr/bin/docker' 'run' '--env' 'NOTRECODE_ENROLLMENT_TOKEN' '--runtime' 'runsc' 'img'`)
  })

  it('containers: only a loopback coordinator URL is rewritten to the host alias, and null keeps it', () => {
    assert.strictEqual(MicrovmScripts.containerUrl('ws://localhost:1/x', 'host.docker.internal'), 'ws://host.docker.internal:1/x')
    assert.strictEqual(MicrovmScripts.containerUrl('ws://0.0.0.0:1', 'host.docker.internal'), 'ws://host.docker.internal:1')
    assert.strictEqual(MicrovmScripts.containerUrl('ws://[::1]:1', 'host.docker.internal'), 'ws://host.docker.internal:1')
    assert.strictEqual(MicrovmScripts.containerUrl('ws://10.0.0.2:1', 'host.docker.internal'), 'ws://10.0.0.2:1')
    assert.strictEqual(MicrovmScripts.containerUrl('ws://localhost.example:1', 'host.docker.internal'), 'ws://localhost.example:1')
    assert.strictEqual(MicrovmScripts.containerUrl('ws://127.0.0.1:1', null), 'ws://127.0.0.1:1')
  })
})

describe('microvm unconfigured', () => {
  it.live('is listed as not configured, and provisioning or probing fails with a recovery hint', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-compute-microvm-' })
      const services = yield* Layer.build(SqlitePlatform.node({ filename: path.join(dir, 'db.sqlite') }))
      const kernel = yield* makeKernel([computePlugin(), microvmComputePlugin({ hosts: [{ name: 'box', target: 'me@box' }] })]).pipe(
        Effect.provideContext(services),
      )
      const [info] = yield* kernel.invoke(computeProviders, {})
      assert.deepStrictEqual([info?.provider, info?.configured], ['microvm', false])
      assert.include(info?.hint ?? '', 'sshPath must be an absolute path')
      const error = yield* Effect.flip(kernel.invoke(computeProvision, { provider: 'microvm' }))
      assert.deepStrictEqual([error._tag, error._tag === 'ComputeNotConfigured' && error.hint.includes('compute-microvm')], ['ComputeNotConfigured', true])
      const probeError = yield* Effect.flip(kernel.invoke(microvmProbe, {}))
      assert.include(probeError.hint, 'transport')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
