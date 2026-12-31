import type { Isolation } from '@notrecode/compute/contracts'
import { Shell } from '@notrecode/compute/shell'
import type { EngineReport, HostProbe } from './contracts.ts'
import { type EngineId, engineIds, type MicrovmComputeOptions, type MicrovmHost } from './options.ts'

const q = Shell.quote

/** Hosts often keep `ip` and `iptables` in sbin, which a non-root login's PATH lacks. */
const sbinPath = 'PATH="$PATH:/usr/sbin:/sbin"'

/** What the probe reads, before the engines are judged. */
export type Probed = Omit<HostProbe, 'engines' | 'engine' | 'isolation' | 'canFork' | 'refusal'>

/** Probe keys and the command each is looked up as (`msb` is microsandbox's CLI). */
const probeTools = [
  ['firecracker', 'firecracker'],
  ['jailer', 'jailer'],
  ['smolvm', 'smolvm'],
  ['microsandbox', 'msb'],
  ['docker', 'docker'],
  ['runsc', 'runsc'],
  ['curl', 'curl'],
  ['ip', 'ip'],
  ['iptables', 'iptables'],
  ['unshare', 'unshare'],
] as const
type ProbeKey = (typeof probeTools)[number][0]

const configuredBinary = (host: MicrovmHost, key: ProbeKey) =>
  key === 'firecracker' || key === 'smolvm' || key === 'microsandbox' || key === 'docker' ? host.binaries?.[key] : undefined

/**
 * The read-only probe: OS, KVM, the binaries and the images. `docker info` runs only when `runsc` exists (to see
 * whether docker has it as a runtime) and `sudo -n true` only when Firecracker is otherwise possible, so a host without
 * either sees nothing but `uname`, `test` and `command -v`. Always exits 0: the output says what is missing.
 */
const probe = (input: { readonly kvmDevice: string; readonly host: MicrovmHost }) =>
  [
    sbinPath,
    'kvm=no',
    `if [ -e ${q(input.kvmDevice)} ]; then if [ -r ${q(input.kvmDevice)} ] && [ -w ${q(input.kvmDevice)} ]; then kvm=yes; else kvm=denied; fi; fi`,
    `printf 'kvm=%s\\nos=%s\\narch=%s\\n' "$kvm" "$(uname -s)" "$(uname -m)"`,
    ...probeTools.map(([key, command]) => {
      const configured = configuredBinary(input.host, key)
      return configured === undefined
        ? `t_${key}=$(command -v ${command} 2>/dev/null)`
        : `t_${key}=''; if [ -x ${q(configured)} ]; then t_${key}=${q(configured)}; fi`
    }),
    `printf '${probeTools.map(([key]) => `${key}=%s\\n`).join('')}' ${probeTools.map(([key]) => `"$t_${key}"`).join(' ')}`,
    ...(input.host.kernelImage === undefined ? [] : [`if [ -f ${q(input.host.kernelImage)} ]; then echo kernel=yes; fi`]),
    ...(input.host.rootfsImage === undefined ? [] : [`if [ -f ${q(input.host.rootfsImage)} ]; then echo rootfs=yes; fi`]),
    `if [ -n "$t_runsc" ] && [ -n "$t_docker" ]; then printf 'runtimes=%s\\n' "$("$t_docker" info --format '{{range $name, $_ := .Runtimes}}{{$name}} {{end}}' 2>/dev/null)"; fi`,
    'if [ "$kvm" = yes ] && [ -n "$t_firecracker" ]; then if sudo -n true 2>/dev/null; then echo sudo=yes; else echo sudo=no; fi; fi',
    // Creates and drops an empty namespace, nothing else: whether rootless networking can work here.
    'if [ "$kvm" = yes ] && [ -n "$t_firecracker" ] && [ -n "$t_unshare" ]; then if "$t_unshare" -rn true 2>/dev/null; then echo userns=yes; else echo userns=no; fi; fi',
    'exit 0',
  ].join('\n')

/** Reads the probe's `key=value` lines. */
const parseProbe = (input: { readonly host: MicrovmHost; readonly stdout: string }): Probed => {
  const values = new Map(
    input.stdout
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.includes('='))
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const),
  )
  const found = (key: string) => {
    const value = values.get(key) ?? ''
    return value.startsWith('/') ? value : null
  }
  const kvm = values.get('kvm')
  const sudo = values.get('sudo')
  return {
    host: input.host.name,
    transport: input.host.transport ?? 'ssh',
    reachable: true,
    error: null,
    os: values.get('os') || null,
    arch: values.get('arch') || null,
    kvm: kvm === 'yes' || kvm === 'denied' ? kvm : 'no',
    binaries: {
      firecracker: found('firecracker'),
      jailer: found('jailer'),
      smolvm: found('smolvm'),
      microsandbox: found('microsandbox'),
      docker: found('docker'),
      runsc: found('runsc'),
      curl: found('curl'),
      ip: found('ip'),
      iptables: found('iptables'),
      unshare: found('unshare'),
    },
    dockerRuntimes: (values.get('runtimes') ?? '').split(' ').filter(runtime => runtime.length > 0),
    sudo: sudo === undefined ? null : sudo === 'yes',
    userns: values.get('userns') === undefined ? null : values.get('userns') === 'yes',
    kernelImage: values.get('kernel') === 'yes',
    rootfsImage: values.get('rootfs') === 'yes',
  }
}

const microvmEngines: ReadonlyArray<EngineId> = ['firecracker', 'smolvm', 'microsandbox']
const forkEngines: ReadonlyArray<EngineId> = ['firecracker', 'smolvm', 'microsandbox']

/** The isolation an engine gives, without the warning a fallback adds. */
const isolationOf = (engine: EngineId, jailed: boolean): Isolation => {
  if (engine === 'firecracker') return { kind: 'microvm', via: jailed ? 'firecracker+jailer' : 'firecracker', warning: null }
  if (engine === 'smolvm') return { kind: 'microvm', via: 'smolvm (libkrun)', warning: null }
  if (engine === 'microsandbox') return { kind: 'microvm', via: 'microsandbox (libkrun)', warning: null }
  if (engine === 'gvisor') return { kind: 'gvisor', via: 'docker+runsc', warning: null }
  return { kind: 'container', via: 'docker', warning: null }
}

/** A libkrun engine needs KVM on Linux and Apple Silicon (Hypervisor.framework) on macOS. */
const libkrunHost = (probe: Probed) => {
  if (probe.os === 'Darwin') return probe.arch === 'arm64' ? [] : ['Apple Silicon (libkrun on macOS needs arm64)']
  if (probe.kvm === 'yes') return []
  return [probe.kvm === 'denied' ? 'access to /dev/kvm for the user (add it to the kvm group)' : 'KVM (/dev/kvm)']
}

/**
 * How a Firecracker guest gets its network here, or what is missing: `sudo` (tap + NAT through `sudo -n`) or `rootless`
 * (tap in a private user+network namespace, coordinator only, through the host relay).
 */
const firecrackerNetwork = (input: { readonly probe: Probed; readonly host: MicrovmHost; readonly options: MicrovmComputeOptions }) => {
  const probe = input.probe
  const ip = probe.binaries.ip === null ? ['ip (iproute2, for the tap device)'] : []
  const sudo = [
    ...ip,
    ...(probe.binaries.iptables === null ? ['iptables (NAT for the guest)'] : []),
    ...(probe.sudo === false ? ['passwordless sudo for the tap device and NAT (sudo -n)'] : []),
  ]
  const rootless = [
    ...ip,
    ...(probe.binaries.unshare === null ? ['unshare (util-linux)'] : []),
    ...(probe.userns === false ? ['unprivileged user namespaces (sysctl kernel.unprivileged_userns_clone=1)'] : []),
    ...(input.host.relayCommand === undefined ? ['relayCommand (the bundled relay on the machine)'] : []),
  ]
  const mode = input.options.firecrackerNetwork ?? 'auto'
  if (mode === 'sudo') return { network: 'sudo' as const, missing: sudo }
  if (mode === 'rootless') return { network: 'rootless' as const, missing: rootless }
  if (sudo.length === 0) return { network: 'sudo' as const, missing: [] }
  if (rootless.length === 0) return { network: 'rootless' as const, missing: [] }
  return { network: 'sudo' as const, missing: [`a network: ${sudo.join(', ')}; or rootless: ${rootless.join(', ')}`] }
}

/** What each engine still needs on this host, each item phrased as the thing to provide. */
const missingFor = (
  engine: EngineId,
  input: { readonly probe: Probed; readonly host: MicrovmHost; readonly options: MicrovmComputeOptions; readonly image: string | undefined },
) => {
  const probe = input.probe
  const image = input.image === undefined ? ['an OCI image with notre (image)'] : []
  if (engine === 'firecracker')
    return [
      ...(probe.os !== null && probe.os !== 'Linux' ? ['Linux (Firecracker runs only on Linux with KVM)'] : []),
      ...(probe.os === 'Linux' || probe.os === null ? (probe.kvm === 'no' ? ['KVM (/dev/kvm: a bare-metal or nested-virtualization Linux machine)'] : []) : []),
      ...(probe.kvm === 'denied' ? ['access to /dev/kvm for the user (add it to the kvm group)'] : []),
      ...(probe.binaries.firecracker === null ? ['the firecracker binary'] : []),
      ...(input.host.kernelImage === undefined
        ? ['kernelImage (a vmlinux on the machine)']
        : probe.kernelImage
          ? []
          : [`the kernel image ${input.host.kernelImage}`]),
      ...(input.host.rootfsImage === undefined
        ? ['rootfsImage (an ext4 rootfs with notre and the guest init)']
        : probe.rootfsImage
          ? []
          : [`the rootfs image ${input.host.rootfsImage}`]),
      ...(probe.binaries.curl === null ? ['curl (to hand the token over through MMDS)'] : []),
      ...firecrackerNetwork(input).missing,
    ]
  if (engine === 'smolvm') return [...libkrunHost(probe), ...(probe.binaries.smolvm === null ? ['the smolvm binary'] : []), ...image]
  if (engine === 'microsandbox') return [...libkrunHost(probe), ...(probe.binaries.microsandbox === null ? ['the msb (microsandbox) binary'] : []), ...image]
  if (engine === 'gvisor')
    return [
      ...(probe.binaries.docker === null ? ['docker'] : []),
      ...(probe.dockerRuntimes.includes('runsc')
        ? []
        : [
            probe.binaries.runsc === null
              ? 'gVisor (https://gvisor.dev/docs/user_guide/install/)'
              : 'runsc registered with docker (`sudo runsc install && sudo systemctl restart docker`)',
          ]),
      ...image,
    ]
  return [
    ...(input.options.allowPlainDocker === true ? [] : ['allowPlainDocker: true (opt in to a shared-kernel container)']),
    ...(probe.binaries.docker === null ? ['docker'] : []),
    ...image,
  ]
}

type Decision =
  | {
      readonly _tag: 'Chosen'
      readonly engine: EngineId
      readonly isolation: Isolation
      readonly jailed: boolean
      /** Firecracker only: how the guest is networked. */
      readonly network: 'sudo' | 'rootless'
      readonly reports: ReadonlyArray<EngineReport>
    }
  | { readonly _tag: 'Refused'; readonly reason: string; readonly hint: string; readonly reports: ReadonlyArray<EngineReport> }

const summary = (reports: ReadonlyArray<EngineReport>) => reports.map(report => `${report.engine}: missing ${report.missing.join(', ')}`).join('; ')

/**
 * Picks the first engine in preference order the host fully supports, under the isolation mode: a microVM engine
 * (Firecracker, smolvm, microsandbox), else a gVisor container, else (when allowed) a plain container with a WEAK
 * ISOLATION warning, else a refusal naming what each engine lacks.
 */
const decide = (input: {
  readonly probe: Probed
  readonly host: MicrovmHost
  readonly options: MicrovmComputeOptions
  readonly image: string | undefined
}): Decision => {
  const mode = input.options.isolation ?? 'auto'
  const order = (input.options.engines ?? engineIds).filter(engine =>
    mode === 'microvm' ? microvmEngines.includes(engine) : mode === 'container' ? !microvmEngines.includes(engine) : true,
  )
  const reports: ReadonlyArray<EngineReport> = order.map(engine => {
    const missing = missingFor(engine, input)
    return { engine, usable: missing.length === 0, missing }
  })
  const chosen = reports.find(report => report.usable)
  if (chosen === undefined) {
    const dockerOnlyNeedsOptIn = reports.some(
      report => report.engine === 'docker' && report.missing.length === 1 && report.missing[0]?.startsWith('allowPlainDocker'),
    )
    const shortcut = dockerOnlyNeedsOptIn
      ? ` Quickest: install gVisor on ${input.host.name} (https://gvisor.dev/docs/user_guide/install/, then \`sudo runsc install && sudo systemctl restart docker\`), or accept a shared-kernel container with allowPlainDocker: true.`
      : ''
    return {
      _tag: 'Refused',
      reports,
      reason: `${input.host.name} can run none of ${order.join(', ')} (isolation: ${mode})`,
      hint: `Provide one of them on ${input.host.name} — ${summary(reports)} — (see plugins/compute-microvm/README.md), then retry.${shortcut}`,
    }
  }
  const network = firecrackerNetwork(input).network
  // The jailer needs root; a rootless VM runs unjailed inside its user namespace.
  const jailed = chosen.engine === 'firecracker' && network === 'sudo' && input.options.jailer !== false && input.probe.binaries.jailer !== null
  const base =
    chosen.engine === 'firecracker' && network === 'rootless'
      ? { ...isolationOf('firecracker', false), via: 'firecracker (rootless)' }
      : isolationOf(chosen.engine, jailed)
  const skipped = reports.filter(report => microvmEngines.includes(report.engine) && !report.usable)
  const why = mode === 'container' ? 'containers were asked for (isolation: container)' : `no microVM engine is usable (${summary(skipped)})`
  if (chosen.engine === 'gvisor')
    return {
      _tag: 'Chosen',
      engine: chosen.engine,
      jailed,
      network,
      reports,
      isolation: { ...base, warning: mode === 'container' ? null : `${why}; running in a gVisor sandbox instead` },
    }
  if (chosen.engine === 'docker') {
    const gvisor = reports.find(report => report.engine === 'gvisor')
    return {
      _tag: 'Chosen',
      engine: chosen.engine,
      jailed,
      network,
      reports,
      isolation: {
        ...base,
        warning: `WEAK ISOLATION: a plain docker container shares ${input.host.name}'s kernel, so a container escape reaches the host. ${why}; gVisor needs ${gvisor?.missing.join(', ') ?? 'to be listed in engines'}.`,
      },
    }
  }
  return { _tag: 'Chosen', engine: chosen.engine, jailed, network, reports, isolation: base }
}

/** `printf '%s'` arguments that write `template` with `@SLOT@` and `@MAC@` replaced by the shell variables `$slot` and `$mac`. */
const printfTemplate = (template: string) =>
  template
    .split(/(@SLOT@|@MAC@)/)
    .map(part => (part === '@SLOT@' ? '"$slot"' : part === '@MAC@' ? '"$mac"' : q(part)))
    .join(' ')

/** Firecracker's `--config-file`, paths relative to the VM root (its working directory, or the jail's `/`). */
const vmConfig = (input: { readonly cpu: number; readonly memoryMb: number; readonly networkPrefix: string }) =>
  JSON.stringify({
    'boot-source': {
      kernel_image_path: 'vmlinux',
      boot_args: `console=ttyS0 reboot=k panic=1 pci=off ip=${input.networkPrefix}.@SLOT@.2::${input.networkPrefix}.@SLOT@.1:255.255.255.0::eth0:off`,
    },
    drives: [{ drive_id: 'rootfs', path_on_host: 'rootfs.ext4', is_root_device: true, is_read_only: false }],
    'machine-config': { vcpu_count: input.cpu, mem_size_mib: input.memoryMb },
    'network-interfaces': [{ iface_id: 'eth0', guest_mac: '@MAC@', host_dev_name: 'mvm@SLOT@' }],
    'mmds-config': { version: 'V2', network_interfaces: ['eth0'] },
  })

const natRules = (prefix: string) => [
  ['-t', 'nat', '{op}', 'POSTROUTING', '-s', `${prefix}."$slot".0/24`, '-j', 'MASQUERADE'],
  ['{op}', 'FORWARD', '-i', '"$tap"', '-j', 'ACCEPT'],
  ['{op}', 'FORWARD', '-o', '"$tap"', '-m', 'state', '--state', 'RELATED,ESTABLISHED', '-j', 'ACCEPT'],
]
const iptables = (rule: ReadonlyArray<string>, op: string) => `sudo -n iptables ${rule.map(word => (word === '{op}' ? op : word)).join(' ')}`

/** Where a Firecracker VM's files live: the machine directory's `vm`, or the jail root the jailer chroots into. */
const vmRoot = (input: { readonly home: string; readonly machineId: string; readonly jailed: boolean }) =>
  input.jailed ? `${input.home}/jail/firecracker/${input.machineId}/root` : `${input.home}/vm`

/** Creates (idempotently) the machine directory and prints its absolute path as `home=`. */
const makeHome = (input: { readonly homeRoot: string; readonly machineId: string }) => [
  `/bin/mkdir -p ${q(`${input.homeRoot}/${input.machineId}`)}`,
  `cd ${q(`${input.homeRoot}/${input.machineId}`)}`,
  'home=$(pwd)',
]

/**
 * A Firecracker machine's directory, network slot (sudo network: `mkdir` under `<homeRoot>/slots` is the lock) and
 * VM root (`$home`, `$slot`, `$root`).
 */
const firecrackerHome = (input: { readonly homeRoot: string; readonly machineId: string; readonly jailed: boolean; readonly network: 'sudo' | 'rootless' }) => {
  const slots = `${input.homeRoot}/slots`
  // Rootless: the tap lives in the VM's own network namespace, so every machine can use subnet 0 and tap mvm0.
  const claimSlot = [
    `/bin/mkdir -p ${q(slots)}`,
    `slots=$(cd ${q(slots)} && pwd)`,
    ...makeHome(input),
    'if [ ! -f slot ]; then',
    '  i=1',
    '  while [ "$i" -lt 250 ]; do',
    `    if /bin/mkdir "$slots/$i" 2>/dev/null; then printf '%s\\n' ${q(input.machineId)} > "$slots/$i/owner"; printf '%s\\n' "$i" > slot; break; fi`,
    '    i=$((i + 1))',
    '  done',
    'fi',
    `if [ ! -f slot ]; then echo "no free network slot under $slots (249 microVMs)" >&2; exit 1; fi`,
    'read -r slot < slot',
  ]
  return [
    ...(input.network === 'sudo' ? claimSlot : [...makeHome(input), 'slot=0']),
    `root=${input.jailed ? `"$home/jail/firecracker/"${q(input.machineId)}"/root"` : '"$home/vm"'}`,
    '/bin/mkdir -p "$root"',
  ]
}

/** The sudo network: tap `mvm<slot>` with the slot's /24 and NAT (idempotent). */
const tapAndNat = (networkPrefix: string) => [
  'tap="mvm$slot"',
  'if ! ip link show "$tap" >/dev/null 2>&1; then',
  '  sudo -n ip tuntap add dev "$tap" mode tap user "$(id -un)"',
  `  sudo -n ip addr add ${networkPrefix}."$slot".1/24 dev "$tap"`,
  '  sudo -n ip link set "$tap" up',
  'fi',
  'sudo -n sysctl -q -w net.ipv4.ip_forward=1 >/dev/null',
  ...natRules(networkPrefix).map(rule => `${iptables(rule, '-C')} 2>/dev/null || ${iptables(rule, '-A')}`),
]

/**
 * Firecracker create (idempotent): claims a network slot (`mkdir` is the lock), copies the kernel and a private
 * rootfs, writes the VM config, creates the tap device and NAT. Prints `home=` and `slot=`.
 */
const createFirecracker = (input: {
  readonly homeRoot: string
  readonly machineId: string
  readonly host: MicrovmHost
  readonly jailed: boolean
  readonly cpu: number
  readonly memoryMb: number
  readonly networkPrefix: string
  readonly network: 'sudo' | 'rootless'
}) => {
  const sudo = input.network === 'sudo'
  return [
    'set -e',
    sbinPath,
    ...firecrackerHome(input),
    `mac=$(printf '06:00:00:00:%02x:02' "$slot")`,
    `if [ ! -f "$root/vmlinux" ]; then /bin/cp ${q(input.host.kernelImage ?? '')} "$root/vmlinux"; fi`,
    `if [ ! -f "$root/rootfs.ext4" ]; then /bin/cp ${q(input.host.rootfsImage ?? '')} "$root/rootfs.ext4.partial"; /bin/mv "$root/rootfs.ext4.partial" "$root/rootfs.ext4"; fi`,
    `printf '%s' ${printfTemplate(vmConfig(input))} > "$root/vm.json"`,
    ...(sudo ? tapAndNat(input.networkPrefix) : []),
    `printf 'home=%s\\nslot=%s\\n' "$home" "$slot"`,
  ].join('\n')
}

/**
 * Takes one full snapshot of a running Firecracker VM into `$snap` (`<sourceHome>/snapshots/<tag>`), unless it exists:
 * pause, write its memory and device state, copy its disk, resume (also when a step failed). The pause lasts the memory
 * write plus the disk copy. Concurrent callers wait for the one holding `$snap.lock`. `count` copies restore from it;
 * the last to claim it removes it (each keeps its own hard link to the memory file).
 */
const snapshotSteps = (input: {
  readonly sourceHome: string
  readonly sourceRoot: string
  readonly curl: string
  readonly tag: string
  readonly count: number
}) => {
  const take = [
    `cd ${q(input.sourceRoot)}`,
    '/bin/rm -rf "$snap" snap.vmstate snap.mem',
    '/bin/mkdir "$snap"',
    fcApi(input.curl, 'PATCH', 'vm', { state: 'Paused' }),
  ].join(' && ')
  const saved = [
    fcApi(input.curl, 'PUT', 'snapshot/create', { snapshot_type: 'Full', snapshot_path: 'snap.vmstate', mem_file_path: 'snap.mem' }),
    '/bin/cp rootfs.ext4 "$snap/rootfs.ext4"',
  ].join(' && ')
  return [
    `/bin/mkdir -p ${q(`${input.sourceHome}/snapshots`)}`,
    `snap=$(cd ${q(`${input.sourceHome}/snapshots`)} && pwd)/${q(input.tag)}`,
    'waited=0',
    'until [ -f "$snap/done" ]; do',
    '  if /bin/mkdir "$snap.lock" 2>/dev/null; then',
    // A subshell keeps the `cd` and the resume trap local; `set -e` does not apply inside an `||` list, hence `&&`.
    `    if ( ${take} && trap ${q(`${fcApi(input.curl, 'PATCH', 'vm', { state: 'Resumed' })} >/dev/null`)} EXIT && ${saved} && /bin/mv snap.vmstate snap.mem "$snap/" && printf '%s\\n' ${input.count} > "$snap/count" && : > "$snap/done" ); then /bin/rmdir "$snap.lock"; else /bin/rmdir "$snap.lock"; echo "could not snapshot ${input.sourceRoot}: see its firecracker.log" >&2; exit 1; fi`,
    '  else',
    '    waited=$((waited + 1)); if [ "$waited" -gt 6000 ]; then echo "waited 10 minutes for the snapshot $snap (remove $snap.lock if no fork is running)" >&2; exit 1; fi',
    '    sleep 0.1',
    '  fi',
    'done',
  ]
}

/** Firecracker batch fork, first half: one snapshot of the source for `count` copies. Prints `snapshot=`. */
const snapshotFirecracker = (input: {
  readonly sourceHome: string
  readonly sourceRoot: string
  readonly curl: string
  readonly tag: string
  readonly count: number
}) => ['set -e', ...snapshotSteps(input), `printf 'snapshot=%s\\n' "$snap"`].join('\n')

/**
 * Firecracker fork (idempotent): a new machine directory and network slot, filled from the batch snapshot `batchTag`
 * when one was taken, else from a snapshot of its own: a private copy of the disk, a hard link to the memory file
 * (mapped copy-on-write, never written), the device state; the sudo network's tap and NAT. `start` then restores it.
 * Prints `home=` and `slot=`.
 */
const forkFirecracker = (input: {
  readonly homeRoot: string
  readonly machineId: string
  readonly jailed: boolean
  readonly networkPrefix: string
  readonly network: 'sudo' | 'rootless'
  readonly sourceHome: string
  readonly sourceRoot: string
  readonly curl: string
  readonly batchTag: string
}) => {
  const restoreFiles = [
    'if [ ! -f "$root/snap.vmstate" ]; then',
    `  snap=${q(`${input.sourceHome}/snapshots/${input.batchTag}`)}`,
    `  if [ ! -f "$snap/done" ]; then`,
    ...snapshotSteps({ ...input, tag: `own-${input.machineId}`, count: 1 }).map(line => `    ${line}`),
    '  fi',
    '  /bin/cp "$snap/rootfs.ext4" "$root/rootfs.ext4.partial"',
    '  /bin/mv "$root/rootfs.ext4.partial" "$root/rootfs.ext4"',
    '  /bin/ln -f "$snap/snap.mem" "$root/snap.mem"',
    '  /bin/cp "$snap/snap.vmstate" "$root/snap.vmstate.partial"',
    '  /bin/mv "$root/snap.vmstate.partial" "$root/snap.vmstate"',
    '  /bin/mkdir -p "$snap.claims"',
    // The count is read before this copy publishes its claim: publishing one is what can let a sibling clean the batch,
    // and a cleaned batch has no count left to read. The listing is then read from under that claim, so the copy that
    // sees every claim is the one that removes the batch; a sibling that got there first leaves no list to count.
    '  read -r want < "$snap/count"',
    `  : > "$snap.claims/"${q(input.machineId)}`,
    '  claimed=$(/bin/ls "$snap.claims" 2>/dev/null | wc -l)',
    '  if [ "$claimed" -ge "$want" ]; then /bin/rm -rf "$snap" "$snap.claims"; fi',
    'fi',
  ]
  return [
    'set -e',
    sbinPath,
    ...firecrackerHome(input),
    ...restoreFiles,
    ...(input.network === 'sudo' ? tapAndNat(input.networkPrefix) : []),
    `printf 'home=%s\\nslot=%s\\n' "$home" "$slot"`,
  ].join('\n')
}

/**
 * The MMDS document the guest init reads (`/notrecode/<key>`); every value but the token and `network` is JSON-encoded
 * here. `network` (`<address>/24 <gateway>`, from the script's `$network`) is set only for a restored copy whose guest
 * still carries its source's address; the token is the shell's `$token`.
 */
const mmdsDocument = (input: {
  readonly machineId: string
  readonly coordinatorUrl: string
  readonly slots: number
  readonly tools: ReadonlyArray<string>
  readonly labels: ReadonlyArray<string>
}) => ({
  format: `{"notrecode":{"machineId":%s,"coordinatorUrl":%s,"slots":%s,"tools":%s,"labels":%s,"network":"%s","token":"%s"}}`,
  args: [
    ...[input.machineId, input.coordinatorUrl, String(input.slots), input.tools.join(','), input.labels.join(',')].map(value => q(JSON.stringify(value))),
    '"$network"',
  ],
})

/** One Firecracker API call over the VM's socket, with a fixed JSON body (never a secret). */
/** The fixed bodies the scripts send: a VM state change, or a full snapshot into the VM root. */
type FcBody = { readonly state: 'Paused' | 'Resumed' } | { readonly snapshot_type: 'Full'; readonly snapshot_path: string; readonly mem_file_path: string }

const fcApi = (curl: string, method: 'PUT' | 'PATCH', route: string, body: FcBody) =>
  `${q(curl)} --silent --show-error --fail --unix-socket fc.sock -X ${method} -H 'Content-Type: application/json' --data ${q(JSON.stringify(body))} ${q(`http://localhost/${route}`)}`

/**
 * Firecracker (re)start: stops a previous VM of this machine, launches firecracker (under the jailer when chosen),
 * waits for its API socket, then PUTs the MMDS document with curl reading stdin. The token arrives on stdin and goes
 * only through the shell's `printf` builtin into that pipe: never an argv, a file or a log.
 * A restored copy (`restore`) boots from the snapshot in its root instead of `vm.json`: load it paused onto its own
 * tap, give its guest the new MMDS document (new machine id and token; for the sudo network also its own address), then
 * resume. The guest init sees the new document, stops the worker it inherited and starts this machine's.
 */
const startFirecracker = (input: {
  readonly root: string
  readonly home: string
  readonly machineId: string
  readonly firecracker: string
  readonly jailer: string | null
  readonly curl: string
  readonly coordinatorUrl: string
  readonly slots: number
  readonly tools: ReadonlyArray<string>
  readonly labels: ReadonlyArray<string>
  /** Rootless networking: the host relay and where it forwards; null for the sudo tap + NAT. */
  readonly rootless: {
    readonly relay: ReadonlyArray<string>
    /** `tcp:host:port`: the coordinator as this host reaches it. */
    readonly coordinator: string
    /** The tap's address in the VM's namespace; the guest dials the coordinator here, on `port`. */
    readonly tapAddress: string
    readonly port: number
  } | null
  /** Boot from `snap.vmstate` + `snap.mem` in the root; `networkPrefix` gives a sudo-network copy its own address. */
  readonly restore: { readonly networkPrefix: string } | null
}) => {
  const rootless = input.rootless
  const relay = rootless === null ? '' : rootless.relay.map(q).join(' ')
  const vmArgs = input.restore === null ? '--api-sock fc.sock --config-file vm.json' : '--api-sock fc.sock'
  // Inside a fresh user + network namespace: we are root there, so the tap needs no sudo; the inner relay is the guest's
  // only way out, to the outer relay's unix socket (the filesystem is shared).
  const namespaced =
    rootless === null
      ? ''
      : [
          'set -e',
          'ip tuntap add mvm0 mode tap',
          // The same MAC in every namespace: a copy restored from a snapshot still has the source's gateway entry.
          'ip link set mvm0 address 02:00:00:00:00:01',
          `ip addr add ${rootless.tapAddress}/24 dev mvm0`,
          'ip link set mvm0 up',
          `${relay} --listen tcp:${rootless.tapAddress}:${rootless.port} --connect unix:"$PWD"/relay.sock </dev/null >relay-in.log 2>&1 &`,
          'echo $! > relay-in.pid',
          `exec ${q(input.firecracker)} ${vmArgs}`,
        ].join('\n')
  const launch =
    rootless !== null
      ? `exec unshare --user --map-root-user --net /bin/sh -c ${q(namespaced)}`
      : input.jailer === null
        ? `exec ${q(input.firecracker)} ${vmArgs}`
        : `exec sudo -n ${q(input.jailer)} --id ${q(input.machineId)} --exec-file ${q(input.firecracker)} --uid "$(id -u)" --gid "$(id -g)" --chroot-base-dir ${q(`${input.home}/jail`)} -- ${vmArgs}`
  const mmds = mmdsDocument(input)
  const restore = input.restore
  // Rootless copies keep tap mvm0 and the source's guest address in their own namespace; sudo copies get their slot's.
  const restoreSteps =
    restore === null
      ? []
      : [
          `if [ -f ${q(`${input.home}/slot`)} ]; then read -r slot < ${q(`${input.home}/slot`)}; else slot=0; fi`,
          `tap=mvm${rootless === null ? '"$slot"' : '0'}`,
          ...(rootless === null ? [`network="${restore.networkPrefix}.$slot.2/24 ${restore.networkPrefix}.$slot.1"`] : []),
          `load=${JSON.stringify({
            snapshot_path: 'snap.vmstate',
            mem_backend: { backend_type: 'File', backend_path: 'snap.mem' },
            resume_vm: false,
            network_overrides: [{ iface_id: 'eth0', host_dev_name: '@TAP@' }],
          })
            .split('@TAP@')
            .map(q)
            .join('"$tap"')}`,
          `${q(input.curl)} --silent --show-error --fail --unix-socket fc.sock -X PUT -H 'Content-Type: application/json' --data "$load" http://localhost/snapshot/load`,
        ]
  return [
    sbinPath,
    `cd ${q(input.root)} || exit 1`,
    'if [ -f firecracker.pid ]; then read -r previous < firecracker.pid; kill "$previous" 2>/dev/null || sudo -n kill "$previous" 2>/dev/null; fi',
    'for relay in relay-in.pid relay-out.pid; do if [ -f "$relay" ]; then read -r previous < "$relay"; kill "$previous" 2>/dev/null; fi; done',
    '/bin/rm -f fc.sock relay.sock',
    'IFS= read -r token || exit 1',
    ...(rootless === null
      ? []
      : [
          `( trap '' HUP; exec ${relay} --listen unix:"$PWD"/relay.sock --connect ${q(rootless.coordinator)} ) </dev/null >relay-out.log 2>&1 &`,
          'echo $! > relay-out.pid',
          'waited=0',
          'while [ ! -S relay.sock ]; do',
          `  waited=$((waited + 1)); if [ "$waited" -gt 300 ]; then echo "the relay did not open relay.sock in 30 s; see ${input.root}/relay-out.log" >&2; exit 1; fi`,
          '  sleep 0.1',
          'done',
        ]),
    `( trap '' HUP; ${launch} ) </dev/null >firecracker.log 2>&1 &`,
    'pid=$!',
    'echo "$pid" > firecracker.pid',
    'waited=0',
    'while [ ! -e fc.sock ]; do',
    `  if ! kill -0 "$pid" 2>/dev/null; then echo "firecracker exited before opening its API socket; see ${input.root}/firecracker.log" >&2; exit 1; fi`,
    '  waited=$((waited + 1))',
    `  if [ "$waited" -gt 300 ]; then echo "firecracker did not open its API socket in 30 s; see ${input.root}/firecracker.log" >&2; exit 1; fi`,
    '  sleep 0.1',
    'done',
    "network=''",
    ...restoreSteps,
    `printf ${q(mmds.format)} ${mmds.args.join(' ')} "$token" | ${q(input.curl)} --silent --show-error --fail --unix-socket fc.sock -X PUT -H 'Content-Type: application/json' --data-binary @- http://localhost/mmds`,
    ...(restore === null ? [] : [fcApi(input.curl, 'PATCH', 'vm', { state: 'Resumed' })]),
  ].join('\n')
}

/** Stops the VM, removes its tap device, NAT rules and network slot, then its directory. Succeeds when it is already gone. */
const destroyFirecracker = (input: {
  readonly home: string
  readonly root: string
  readonly slots: string
  readonly jailed: boolean
  readonly networkPrefix: string
}) =>
  [
    sbinPath,
    `if [ ! -d ${q(input.home)} ]; then exit 0; fi`,
    `if [ -f ${q(`${input.root}/firecracker.pid`)} ]; then read -r pid < ${q(`${input.root}/firecracker.pid`)}; kill "$pid" 2>/dev/null || sudo -n kill "$pid" 2>/dev/null; fi`,
    // Rootless: the namespace (and its tap) goes away with its last process, the inner relay.
    `for relay in ${q(`${input.root}/relay-in.pid`)} ${q(`${input.root}/relay-out.pid`)}; do if [ -f "$relay" ]; then read -r pid < "$relay"; kill "$pid" 2>/dev/null; fi; done`,
    `if [ -f ${q(`${input.home}/slot`)} ]; then`,
    `  read -r slot < ${q(`${input.home}/slot`)}`,
    '  tap="mvm$slot"',
    ...natRules(input.networkPrefix).map(rule => `  ${iptables(rule, '-D')} 2>/dev/null`),
    '  sudo -n ip link del "$tap" 2>/dev/null',
    `  /bin/rm -rf ${q(input.slots)}/"$slot"`,
    'fi',
    `${input.jailed ? 'sudo -n /bin/rm -rf' : '/bin/rm -rf'} ${q(input.home)}`,
    'exit 0',
  ].join('\n')

/** The worker's pid file in the guest; `NOTRECODE_GUEST_RUN` moves it (a test engine shares one /tmp between machines). */
const guestPidFile = '"${NOTRECODE_GUEST_RUN:-/tmp}/notrecode-worker.pid"'
/** Inside an OCI-image VM: records the worker's pid (a fork kills the copy it inherits) and execs the worker command. */
const guestLaunch = (words: ReadonlyArray<string>) => ['/bin/sh', '-c', `echo $$ > ${guestPidFile}; exec "$@"`, 'sh', ...words]
/** Inside a forked VM: stops the worker copied from the parent, whose id and connection are the parent's. */
const guestStopWorker = `if [ -f ${guestPidFile} ]; then read -r pid < ${guestPidFile}; kill "$pid" 2>/dev/null; rm -f ${guestPidFile}; fi; true`

/** smolvm create (idempotent): a named machine from the image, started branchable so `compute.fork` can branch it. */
const createSmolvm = (input: {
  readonly homeRoot: string
  readonly machineId: string
  readonly smolvm: string
  readonly name: string
  readonly image: string
  readonly cpu: number | undefined
  readonly memoryMb: number | undefined
  readonly extra: ReadonlyArray<string>
}) =>
  [
    'set -e',
    ...makeHome(input),
    `S=${q(input.smolvm)}`,
    `if ! "$S" machine status --name ${q(input.name)} >/dev/null 2>&1; then "$S" machine create --name ${q(input.name)} --image ${q(input.image)} --net${input.cpu === undefined ? '' : ` --cpus ${input.cpu}`}${input.memoryMb === undefined ? '' : ` --mem ${input.memoryMb}`} ${input.extra.map(q).join(' ')} >create.log 2>&1 || { /bin/cat create.log >&2; exit 1; }; fi`,
    `if ! "$S" machine start --name ${q(input.name)} --branchable >start.log 2>&1; then if ! /usr/bin/grep -qi 'already running' start.log; then /bin/cat start.log >&2; exit 1; fi; fi`,
    `printf 'home=%s\\n' "$home"`,
  ].join('\n')

/** Starts the worker in the smolvm machine; `--secret-env` copies the token from this shell's environment, never argv. */
const startSmolvm = (input: { readonly smolvm: string; readonly name: string; readonly command: ReadonlyArray<string> }) =>
  [
    'IFS= read -r NOTRECODE_ENROLLMENT_TOKEN || exit 1',
    'export NOTRECODE_ENROLLMENT_TOKEN',
    `exec ${q(input.smolvm)} machine exec --name ${q(input.name)} --detach --secret-env NOTRECODE_ENROLLMENT_TOKEN=NOTRECODE_ENROLLMENT_TOKEN -- ${guestLaunch(input.command).map(q).join(' ')}`,
  ].join('\n')

/** Where a fork source's held smolvm slots are listed: one empty directory per slot, named after the slot machine. */
const poolDir = (homeRoot: string, parent: string) => `${homeRoot}/pool/${parent}`

/**
 * smolvm fork (idempotent): takes a warm-pool slot of the parent when there is one (an already-booted branch whose
 * inherited worker was stopped when it was made), else branches the running parent (copy-on-write memory and disks)
 * and stops the worker the child inherited. Prints `home=` and `vm=` (the machine name: a pool slot keeps its own).
 * Topping the pool back up is `refillSmolvmPool`, which the provider runs after the fork returned.
 * `--no-wait-ready`: `--wait-ready` waits for the guest workload to run `smolvm-branch-ready`, which an `exec`-started
 * worker cannot declare (it hung a real branch on smolvm 1.37.4); the child accepts `exec` as soon as `branch` returns.
 * The same is why the pool is plain branches, not `--hold` slots: `--hold` refuses `--no-wait-ready`.
 */
const forkSmolvm = (input: {
  readonly homeRoot: string
  readonly machineId: string
  readonly smolvm: string
  readonly parent: string
  readonly name: string
}) =>
  [
    'set -e',
    `/bin/mkdir -p ${q(poolDir(input.homeRoot, input.parent))}`,
    `pool=$(cd ${q(poolDir(input.homeRoot, input.parent))} && pwd)`,
    ...makeHome(input),
    `S=${q(input.smolvm)}`,
    'if [ -f vm-name ]; then read -r vm < vm-name; else',
    "  vm=''",
    // A batch fork already made this copy under its own name: use it rather than a pool slot.
    `  if "$S" machine status --name ${q(input.name)} >/dev/null 2>&1; then vm=${q(input.name)}; fi`,
    '  /bin/rm -rf slot-claimed',
    // `mv` of a directory is an atomic rename: two forks never claim the same slot.
    '  if [ -z "$vm" ]; then for slot in "$pool"/*; do if [ -d "$slot" ] && /bin/mv "$slot" slot-claimed 2>/dev/null; then vm=${slot##*/}; break; fi; done; fi',
    `  if [ -z "$vm" ]; then vm=${q(input.name)}; if ! "$S" machine status --name "$vm" >/dev/null 2>&1; then "$S" machine branch --from ${q(input.parent)} --name "$vm" --branchable --no-wait-ready >branch.log 2>&1 || { /bin/cat branch.log >&2; exit 1; }; fi; fi`,
    `  printf '%s\\n' "$vm" > vm-name`,
    'fi',
    `"$S" machine exec --name "$vm" -- /bin/sh -c ${q(guestStopWorker)}`,
    `printf 'home=%s\\nvm=%s\\n' "$home" "$vm"`,
  ].join('\n')

/**
 * Tops the parent's warm pool back up to `poolSize` held branches (each with its inherited worker stopped). One refill
 * per parent at a time: `mkdir` is the lock, and a lock older than 10 minutes (a refill whose ssh session died) is
 * taken over. Prints `held=<n>`; fails when a branch could not be made, after keeping the ones that were.
 */
const refillSmolvmPool = (input: { readonly homeRoot: string; readonly smolvm: string; readonly parent: string; readonly poolSize: number }) =>
  [
    `/bin/mkdir -p ${q(poolDir(input.homeRoot, input.parent))}`,
    `pool=$(cd ${q(poolDir(input.homeRoot, input.parent))} && pwd) || exit 1`,
    `S=${q(input.smolvm)}`,
    'if [ -d "$pool.lock" ] && [ -n "$(find "$pool.lock" -maxdepth 0 -mmin +10 2>/dev/null)" ]; then /bin/rmdir "$pool.lock" 2>/dev/null; fi',
    'if ! /bin/mkdir "$pool.lock" 2>/dev/null; then echo held=busy; exit 0; fi',
    'trap \'/bin/rmdir "$pool.lock" 2>/dev/null\' EXIT',
    'have=0; for slot in "$pool"/*; do if [ -d "$slot" ]; then have=$((have + 1)); fi; done',
    `need=$((${input.poolSize} - have))`,
    `prefix=${q(`notrecode-pool-${input.parent.replace(/^notrecode-/, '')}`)}-$(date +%s)$$`,
    'i=0',
    'while [ "$i" -lt "$need" ]; do',
    `  if "$S" machine branch --from ${q(input.parent)} --name "$prefix-$i" --branchable --no-wait-ready >"$pool.log" 2>&1 && "$S" machine exec --name "$prefix-$i" -- /bin/sh -c ${q(guestStopWorker)} >/dev/null 2>&1; then /bin/mkdir "$pool/$prefix-$i"; have=$((have + 1)); else /bin/cat "$pool.log" >&2; "$S" machine delete --name "$prefix-$i" --force >/dev/null 2>&1; echo "held=$have"; exit 1; fi`,
    '  i=$((i + 1))',
    'done',
    '/bin/rm -f "$pool.log"',
    'echo "held=$have"',
  ].join('\n')

/**
 * smolvm batch fork: every copy in one `branch --count` (children `<prefix>-0` … `<prefix>-<n-1>`, which are the
 * copies' machine names). Skipped when any of them already exists (a retry) — each copy's fork then branches alone.
 */
const forkBatchSmolvm = (input: { readonly smolvm: string; readonly parent: string; readonly prefix: string; readonly count: number }) =>
  [
    `S=${q(input.smolvm)}`,
    `i=0; while [ "$i" -lt ${input.count} ]; do if "$S" machine status --name ${q(input.prefix)}-"$i" >/dev/null 2>&1; then exit 0; fi; i=$((i + 1)); done`,
    // Batch children cannot be `--branchable` (smolvm 1.37.4): a batch copy is not itself forkable.
    `exec "$S" machine branch --from ${q(input.parent)} --name-prefix ${q(input.prefix)} --count ${input.count} --no-wait-ready`,
  ].join('\n')

/**
 * smolvm destroy: deletes this machine's own warm-pool slots first (they depend on its disks), then the machine (stops
 * it when other branches still depend on it), then the directory.
 */
const destroySmolvm = (input: { readonly smolvm: string; readonly name: string; readonly home: string; readonly pool: string }) =>
  [
    `S=${q(input.smolvm)}`,
    `if [ -d ${q(input.pool)} ]; then for slot in ${q(input.pool)}/*; do if [ -d "$slot" ]; then "$S" machine delete --name "\${slot##*/}" --force >/dev/null 2>&1; /bin/rmdir "$slot"; fi; done; /bin/rm -rf ${q(input.pool)} ${q(`${input.pool}.lock`)} ${q(`${input.pool}.log`)}; fi`,
    `if ! "$S" machine delete --name ${q(input.name)} --force >/dev/null 2>&1; then "$S" machine stop --name ${q(input.name)} --force >/dev/null 2>&1; if "$S" machine status --name ${q(input.name)} >/dev/null 2>&1; then echo ${q(`${input.name} is stopped but kept: branched children still use its disks`)} >&2; fi; fi`,
    `/bin/rm -rf ${q(input.home)}`,
    'exit 0',
  ].join('\n')

/** microsandbox create (idempotent): a named sandbox from the image, booted in the background. */
const createMicrosandbox = (input: {
  readonly homeRoot: string
  readonly machineId: string
  readonly msb: string
  readonly name: string
  readonly image: string
  readonly cpu: number | undefined
  readonly memoryMb: number | undefined
  readonly extra: ReadonlyArray<string>
}) =>
  [
    'set -e',
    ...makeHome(input),
    `M=${q(input.msb)}`,
    `if ! "$M" inspect ${q(input.name)} >/dev/null 2>&1; then "$M" create --name ${q(input.name)}${input.cpu === undefined ? '' : ` --cpus ${input.cpu}`}${input.memoryMb === undefined ? '' : ` --memory ${input.memoryMb}M`} ${input.extra.map(q).join(' ')} ${q(input.image)} >create.log 2>&1 || { /bin/cat create.log >&2; exit 1; }; fi`,
    `printf 'home=%s\\n' "$home"`,
  ].join('\n')

/**
 * Starts the worker in the microsandbox: `msb exec` has no secret pass-through, so the token goes through `msb exec`'s
 * stdin into a 0600 file in the guest, which the detached worker's shell reads and removes before it execs the worker.
 */
const startMicrosandbox = (input: { readonly msb: string; readonly name: string; readonly command: ReadonlyArray<string> }) =>
  [
    'IFS= read -r token || exit 1',
    `printf '%s\\n' "$token" | ${q(input.msb)} exec ${q(input.name)} -- /bin/sh -c ${q('umask 077; IFS= read -r value; printf "%s" "$value" > /tmp/.notrecode-enrollment')} || exit 1`,
    `exec ${q(input.msb)} exec --detach ${q(input.name)} -- ${[
      '/bin/sh',
      '-c',
      `NOTRECODE_ENROLLMENT_TOKEN=$(cat /tmp/.notrecode-enrollment); rm -f /tmp/.notrecode-enrollment; export NOTRECODE_ENROLLMENT_TOKEN; echo $$ > ${guestPidFile}; exec "$@"`,
      'sh',
      ...input.command,
    ]
      .map(q)
      .join(' ')}`,
  ].join('\n')

/** microsandbox fork: a live copy-on-write child of the running parent, minus the worker it inherited. */
const forkMicrosandbox = (input: {
  readonly homeRoot: string
  readonly machineId: string
  readonly msb: string
  readonly parent: string
  readonly name: string
}) =>
  [
    'set -e',
    ...makeHome(input),
    `M=${q(input.msb)}`,
    `if ! "$M" inspect ${q(input.name)} >/dev/null 2>&1; then "$M" fork ${q(input.parent)} --name ${q(input.name)} >fork.log 2>&1 || { /bin/cat fork.log >&2; exit 1; }; fi`,
    `"$M" exec ${q(input.name)} -- /bin/sh -c ${q(guestStopWorker)}`,
    `printf 'home=%s\\n' "$home"`,
  ].join('\n')

/** microsandbox batch fork: every copy in one `msb fork --names`; skipped when any of them already exists. */
const forkBatchMicrosandbox = (input: { readonly msb: string; readonly parent: string; readonly names: ReadonlyArray<string> }) =>
  [
    `M=${q(input.msb)}`,
    `for name in ${input.names.map(q).join(' ')}; do if "$M" inspect "$name" >/dev/null 2>&1; then exit 0; fi; done`,
    `exec "$M" fork ${q(input.parent)} --names ${input.names.map(q).join(' ')}`,
  ].join('\n')

const destroyMicrosandbox = (input: { readonly msb: string; readonly name: string; readonly home: string }) =>
  [`${q(input.msb)} rm --force ${q(input.name)} >/dev/null 2>&1`, `/bin/rm -rf ${q(input.home)}`, 'exit 0'].join('\n')

/** The container engines' machine directory. Prints `home=`. */
const createContainer = (input: { readonly homeRoot: string; readonly machineId: string }) => [...makeHome(input), `printf 'home=%s\\n' "$home"`].join('\n')

/**
 * `rm --force <name>`, where only exit 0 or docker's own `No such container: <name>` (with or without the daemon's
 * `Error response from daemon: ` prefix) count as removed. An unreachable daemon, a permission error or a timeout leaves
 * the container's fate unknown: the script stops there, so no replacement runs over it and no destroy reports it gone.
 */
const removeContainer = (input: { readonly docker: string; readonly name: string }) => {
  const absent = `No such container: ${input.name}`
  return [
    `if ! removed=$(${q(input.docker)} rm --force ${q(input.name)} 2>&1); then`,
    `  case "$removed" in ${q(absent)}|${q(`Error response from daemon: ${absent}`)}) ;;`,
    `  *) printf '%s\\n' "$removed" ${q(`could not remove container ${input.name}: check that \`${input.docker} info\` reaches the daemon and that \`${input.docker} inspect ${input.name}\` finds it, then retry.`)} >&2; exit 1;;`,
    '  esac',
    'fi',
  ]
}

/** Replaces this machine's container with a fresh one; the token reaches docker through its environment only. */
const startContainer = (input: { readonly docker: string; readonly name: string; readonly runArguments: ReadonlyArray<string> }) =>
  [
    'IFS= read -r NOTRECODE_ENROLLMENT_TOKEN || exit 1',
    'export NOTRECODE_ENROLLMENT_TOKEN',
    ...removeContainer(input),
    `exec ${q(input.docker)} ${input.runArguments.map(q).join(' ')}`,
  ].join('\n')

const destroyContainer = (input: { readonly docker: string; readonly name: string; readonly home: string }) =>
  [...removeContainer(input), `/bin/rm -rf ${q(input.home)}`, 'exit 0'].join('\n')

/** A loopback coordinator URL rewritten to the name a container reaches this host by; null keeps it. */
const containerUrl = (url: string, alias: string | null) =>
  alias === null ? url : url.replace(/^((?:wss?|https?):\/\/)(127\.0\.0\.1|0\.0\.0\.0|localhost|\[::1\])(?=[:/]|$)/, `$1${alias}`)

/** The remote scripts and the engine choice, exported for their tests. */
export const MicrovmScripts = {
  probe,
  parseProbe,
  decide,
  isolationOf,
  forkEngines,
  vmRoot,
  vmConfig,
  createFirecracker,
  snapshotFirecracker,
  forkFirecracker,
  startFirecracker,
  destroyFirecracker,
  createSmolvm,
  startSmolvm,
  forkSmolvm,
  refillSmolvmPool,
  forkBatchSmolvm,
  poolDir,
  destroySmolvm,
  createMicrosandbox,
  startMicrosandbox,
  forkMicrosandbox,
  forkBatchMicrosandbox,
  destroyMicrosandbox,
  createContainer,
  startContainer,
  destroyContainer,
  containerUrl,
}
