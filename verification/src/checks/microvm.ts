import { Effect, Path } from 'effect'
import { build } from 'rolldown'
import { type Check, CheckFailure, Checks } from '../check.ts'
import { Commands } from '../command.ts'

/** `name=user@host` entries: `NOTRECODE_VERIFY_MICROVM_HOSTS`, else the Pi of CP2 and the VPS behind `VPS_DEPLOY_HOST`. */
const hostsOf = (env: Readonly<Record<string, string | undefined>>) => {
  const explicit = env['NOTRECODE_VERIFY_MICROVM_HOSTS'] ?? ''
  if (explicit !== '') return explicit
  const pi = env['NOTRECODE_VERIFY_SSH_TARGET'] ?? env['MULTI_HOST_SSH_TARGET']
  const vps = env['VPS_DEPLOY_HOST']
  return [...(pi === undefined ? [] : [`pi=${pi}`]), ...(vps === undefined ? [] : [`vps=deploy@${vps}`])].join(',')
}

/**
 * `plans/17-verification-debt.md` CP5: compute-microvm against the user's own hosts, read-only. Runs
 * `plugins/compute-microvm/test/microvm-real.system.test.ts`, which probes each host over ssh (BatchMode, ConnectTimeout 5)
 * and reports KVM, the binaries, and the engine and isolation `compute.provision --provider microvm` would choose. It never
 * installs or starts anything (the lifecycle is `compute/microvm-lifecycle`).
 */
export const microvmReal: Check = {
  id: 'compute/microvm-real',
  title: 'compute-microvm probes your own hosts read-only and reports the isolation each would get (microVM, gVisor, docker)',
  cost: 'machine',
  ledger: 'CP5',
  requires: {
    binaries: ['ssh', 'pnpm'],
    note: 'NOTRECODE_VERIFY_MICROVM_HOSTS (name=user@host,…), else NOTRECODE_VERIFY_SSH_TARGET / MULTI_HOST_SSH_TARGET and VPS_DEPLOY_HOST; keys in the ssh agent',
  },
  run: context =>
    Effect.gen(function* () {
      const hosts = hostsOf(context.env)
      if (hosts === '') return Checks.skipped('no host: set NOTRECODE_VERIFY_MICROVM_HOSTS to name=user@host[,…]')
      const result = yield* Commands.run({
        command: 'pnpm',
        args: ['exec', 'vitest', 'run', 'plugins/compute-microvm/test/microvm-real.system.test.ts', '--project', 'system'],
        cwd: context.repoRoot,
        env: { NOTRECODE_VERIFY_MICROVM: '1', NOTRECODE_VERIFY_MICROVM_HOSTS: hosts },
        timeoutMs: 180_000,
      })
      yield* Checks.requireThat(result.exitCode === 0, `the microVM probe run exited ${result.exitCode}`, Checks.tail(result.stdout, result.stderr))

      const lines = `${result.stdout}\n${result.stderr}`.match(/microvm-real [^"\n]+/gu) ?? []
      if (lines.length === 0) return Checks.skipped('the probe test printed no host line (was NOTRECODE_VERIFY_MICROVM passed through?)')
      if (lines.every(line => line.includes('reachable=false')))
        return Checks.skipped(`no host reachable without a prompt: ${lines.map(line => line.replace(/^microvm-real /u, '')).join(' | ')}`)
      return Checks.passed(`probed ${lines.length} host(s) read-only`, lines.join('\n'))
    }),
}

const sshOptions = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8']

/** Where the check keeps everything on the host; removed at the end, also when the run fails. */
const hostDir = '.cache/notrecode-fc-check'

/** Pinned so the check is reproducible: the release that booted on the Pi 4 and the newest published CI kernel. */
const firecrackerVersion = 'v1.18.0'
const kernelPath = 'firecracker-ci/v1.15/ARCH/vmlinux-6.1.155'

/**
 * The network namespaces (inode numbers, comma-separated) other than the login one that this user's processes are in,
 * plus the named ones: a rootless VM lives in an anonymous one, so one left behind shows up as a new entry.
 */
const foreignNetns =
  'base=$(readlink /proc/self/ns/net); { for p in /proc/[0-9]*; do ns=$(readlink "$p/ns/net" 2>/dev/null) || continue; [ "$ns" = "$base" ] || echo "$ns"; done; ip netns list 2>/dev/null | cut -d " " -f 1; } | tr -dc "0-9a-z\\n" | sort -u | paste -sd , -'

/** Read-only: the gate's numbers, the user's Node (for the relay and the guest), whether KVM and user namespaces work. */
const gateScript = [
  `printf "netns_before=%s\\n" "$(${foreignNetns})"`,
  'printf "home=%s\\narch=%s\\ncpus=%s\\n" "$HOME" "$(uname -m)" "$(nproc)"',
  'printf "load=%s\\n" "$(cut -d " " -f 1 /proc/loadavg)"',
  'printf "mem_available_mb=%s\\n" "$(awk \'/MemAvailable/ { print int($2 / 1024) }\' /proc/meminfo)"',
  'printf "disk_free_mb=%s\\n" "$(df -Pm "$HOME" | awk \'NR == 2 { print $4 }\')"',
  'if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then echo kvm=yes; else echo kvm=no; fi',
  'for node in "$HOME"/.local/share/fnm/node-versions/v2[2-9]*/installation/bin/node "$(command -v node)"; do [ -x "$node" ] && printf "node=%s\\n" "$node"; done',
].join('; ')

/** Downloads firecracker and the kernel under `hostDir`; the rootfs comes from `compute.microvm.image.build` (CP7). */
const prepareScript = [
  'set -e',
  `D="$HOME/${hostDir}"`,
  'cd "$D"',
  'arch=$(uname -m)',
  `if [ ! -x firecracker ]; then curl -fsSL -o fc.tgz "https://github.com/firecracker-microvm/firecracker/releases/download/${firecrackerVersion}/firecracker-${firecrackerVersion}-$arch.tgz"; tar -xzf fc.tgz; cp "release-${firecrackerVersion}-$arch/firecracker-${firecrackerVersion}-$arch" firecracker; rm -rf fc.tgz release-*; fi`,
  `if [ ! -f vmlinux ]; then curl -fsSL -o vmlinux "https://s3.amazonaws.com/spec.ccfc.min/${kernelPath.replace('ARCH', '$arch')}"; fi`,
].join('\n')

/** Points the lifecycle's `rootfs.ext4` at the built image (it must lie under `hostDir`), then sizes the directory. */
const linkImageScript = (image: string) =>
  [
    'set -e',
    `D="$HOME/${hostDir}"`,
    `image='${image}'`,
    'case "$image" in "$D"/build/images/*.ext4) ;; *) echo "image outside $D" >&2; exit 1;; esac',
    '[ -f "$image" ]',
    'ln -sf "$image" "$D/rootfs.ext4"',
    'du -sm "$D" | cut -f 1',
  ].join('; ')

/** Stops whatever still runs from `hostDir`, removes it, then counts what is left: processes, the directory, tap devices. */
const cleanupScript = (netnsBefore: string) =>
  [
    `D="$HOME/${hostDir}"`,
    'pkill -f "$D" 2>/dev/null; sleep 1; pkill -9 -f "$D" 2>/dev/null',
    'rm -rf "$D"',
    'printf "processes=%s\\n" "$(pgrep -f "$D" | wc -l)"',
    'if [ -e "$D" ]; then echo directory=kept; else echo directory=gone; fi',
    'printf "taps=%s\\n" "$(ip -o link show | grep -c mvm)"',
    `before=',${netnsBefore},'; n=0; for ns in $(${foreignNetns} | tr , " "); do case "$before" in *,"$ns",*) ;; *) n=$((n + 1));; esac; done`,
    'printf "netns=%s\\n" "$n"',
  ].join('; ')

const bundle = (input: string, outFile: string) =>
  Effect.tryPromise({
    try: () => build({ input, platform: 'node', output: { file: outFile, format: 'esm', minify: true }, write: true, logLevel: 'warn' }),
    catch: error =>
      new CheckFailure({
        message: `bundling ${input} failed: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Run the package tests to see whether the entry itself is broken.',
      }),
  })

const valueOf = (text: string, key: string) => new RegExp(`^${key}=(\\S+)`, 'mu').exec(text)?.[1]

/**
 * `plans/17-verification-debt.md` CP6: a real Firecracker microVM through the `microvm` provider on your own host
 * (`NOTRECODE_VERIFY_FC_TARGET`, else the CP2 target). Gate first, read-only: it skips with the numbers unless the host has
 * KVM, Node 22+, ≥1 GB available memory, ≥3 GB free disk and a load below half its cores. Then everything goes under
 * `~/.cache/notrecode-fc-check` (no system package, no sudo, no profile change): the firecracker release binary, the CI
 * guest kernel, the bundled relay, and (CP7) a rootfs built by `compute.microvm.image.build` on the host
 * (`plugins/compute-microvm/test/image-real.system.test.ts`). It runs
 * `plugins/compute-microvm/test/microvm-lifecycle.system.test.ts` (rootless network: provision → enroll through MMDS →
 * fleet.run in the guest → release), then removes the directory and checks that no process, tap or file is left.
 */
export const microvmLifecycle: Check = {
  id: 'compute/microvm-lifecycle',
  title: 'compute-microvm boots a real Firecracker microVM on your host, its worker enrolls and runs a command, and nothing is left',
  cost: 'machine',
  ledger: 'CP6, CP7',
  requires: {
    binaries: ['ssh', 'scp', 'pnpm'],
    note: 'NOTRECODE_VERIFY_FC_TARGET (or NOTRECODE_VERIFY_SSH_TARGET / MULTI_HOST_SSH_TARGET): a Linux host with KVM, Node 22+, unprivileged user namespaces, and a route back to this machine',
  },
  run: context =>
    Effect.gen(function* () {
      const target = context.env['NOTRECODE_VERIFY_FC_TARGET'] ?? context.env['NOTRECODE_VERIFY_SSH_TARGET'] ?? context.env['MULTI_HOST_SSH_TARGET'] ?? ''
      if (target === '') return Checks.skipped('no host: set NOTRECODE_VERIFY_FC_TARGET to user@host')
      const ssh = context.env['NOTRECODE_SSH_PATH'] ?? '/usr/bin/ssh'
      const scp = context.env['NOTRECODE_SCP_PATH'] ?? '/usr/bin/scp'
      const remote = (script: string, timeoutMs: number) => Commands.run({ command: ssh, args: ['-4', ...sshOptions, target, script], timeoutMs })

      const gate = yield* remote(`${gateScript}; printf "client=%s\\n" "$SSH_CLIENT"`, 30_000)
      if (gate.exitCode !== 0) return Checks.skipped(`${target} is not reachable without a prompt (exit ${gate.exitCode})`)
      const numbers = {
        cpus: Number(valueOf(gate.stdout, 'cpus') ?? '1'),
        load: Number(valueOf(gate.stdout, 'load') ?? '99'),
        memory: Number(valueOf(gate.stdout, 'mem_available_mb') ?? '0'),
        disk: Number(valueOf(gate.stdout, 'disk_free_mb') ?? '0'),
      }
      const summary = `available memory ${numbers.memory} MB, free disk ${numbers.disk} MB, load ${numbers.load} on ${numbers.cpus} cores`
      if (numbers.memory < 1_024 || numbers.disk < 3_072 || numbers.load > numbers.cpus / 2)
        return Checks.skipped(`${target} resources are tight (${summary}; needs ≥1024 MB, ≥3072 MB, load ≤ cores/2)`)
      if (valueOf(gate.stdout, 'kvm') !== 'yes') return Checks.skipped(`${target} has no usable /dev/kvm`)
      const node = valueOf(gate.stdout, 'node')
      const home = valueOf(gate.stdout, 'home')
      const client = context.env['NOTRECODE_VERIFY_FC_CALLBACK_HOST'] ?? /^client=(\S+)/mu.exec(gate.stdout)?.[1]
      if (node === undefined || home === undefined || client === undefined) return Checks.skipped(`${target} did not report Node 22+, $HOME or $SSH_CLIENT`)
      const dir = `${home}/${hostDir}`

      const netnsBefore = /^netns_before=([a-z0-9,]*)$/mu.exec(gate.stdout)?.[1] ?? ''
      const cleanup = remote(cleanupScript(netnsBefore), 60_000)
      return yield* Effect.gen(function* () {
        const path = yield* Path.Path
        const local = yield* Commands.tempDirectory('notrecode-fc-check-')
        yield* bundle(path.join(context.repoRoot, 'plugins', 'compute-microvm', 'src', 'relay-main.ts'), path.join(local, 'relay.mjs'))
        const made = yield* remote(`mkdir -p ${hostDir}`, 30_000)
        yield* Checks.requireThat(made.exitCode === 0, `could not create ~/${hostDir} on ${target}`, Checks.tail(made.stdout, made.stderr))
        const copy = yield* Commands.run({
          command: scp,
          args: [...sshOptions, '-q', path.join(local, 'relay.mjs'), `${target}:${hostDir}/`],
          timeoutMs: 120_000,
        })
        yield* Checks.requireThat(copy.exitCode === 0, `could not copy the relay to ${target}`, Checks.tail(copy.stdout, copy.stderr))
        const prepared = yield* remote(prepareScript, 600_000)
        yield* Checks.requireThat(
          prepared.exitCode === 0,
          `preparing firecracker and the kernel on ${target} failed`,
          Checks.tail(prepared.stdout, prepared.stderr),
        )

        // CP7: the rootfs is what `compute.microvm.image.build` makes on the host, not a script of this check.
        const env = { NOTRECODE_VERIFY_FC_TARGET: target, NOTRECODE_VERIFY_FC_DIR: dir, NOTRECODE_VERIFY_FC_NODE: node }
        const imaged = yield* Commands.run({
          command: 'pnpm',
          args: ['exec', 'vitest', 'run', 'plugins/compute-microvm/test/image-real.system.test.ts', '--project', 'system'],
          cwd: context.repoRoot,
          env: { ...env, NOTRECODE_VERIFY_FC_IMAGE: '1' },
          timeoutMs: 420_000,
        })
        yield* Checks.requireThat(
          imaged.exitCode === 0 && /\b1 passed\b/u.test(imaged.stdout),
          `compute.microvm.image.build on ${target} exited ${imaged.exitCode}`,
          Checks.tail(imaged.stdout, imaged.stderr, 30),
        )
        const image = /fc-image path=([\w./-]+\.ext4) (hash=\S+ sha=\S+)/u.exec(`${imaged.stdout}\n${imaged.stderr}`)
        yield* Checks.requireThat(image?.[1] !== undefined, 'the image build printed no `fc-image path=`', Checks.quote(imaged.stdout, 12))
        const linked = yield* remote(linkImageScript(image?.[1] ?? ''), 60_000)
        yield* Checks.requireThat(linked.exitCode === 0, `could not use the built image on ${target}`, Checks.tail(linked.stdout, linked.stderr))

        const result = yield* Commands.run({
          command: 'pnpm',
          args: ['exec', 'vitest', 'run', 'plugins/compute-microvm/test/microvm-lifecycle.system.test.ts', '--project', 'system'],
          cwd: context.repoRoot,
          env: { ...env, NOTRECODE_VERIFY_FC: '1', NOTRECODE_VERIFY_FC_CALLBACK_HOST: client },
          timeoutMs: 420_000,
        })
        yield* Checks.requireThat(
          result.exitCode === 0,
          `the Firecracker lifecycle on ${target} exited ${result.exitCode}`,
          Checks.tail(result.stdout, result.stderr, 30),
        )
        yield* Checks.requireThat(/\b1 passed\b/u.test(result.stdout), 'the run did not report the lifecycle test passing', Checks.quote(result.stdout, 12))
        const ran = /fc-real ran in guest kernel (\S+)/u.exec(`${result.stdout}\n${result.stderr}`)?.[1] ?? '?'
        const left = yield* cleanup
        const leftovers = `${left.stdout.trim().split('\n').join(', ')}`
        yield* Checks.requireThat(
          /processes=0/u.test(left.stdout) && /directory=gone/u.test(left.stdout) && /taps=0/u.test(left.stdout) && /netns=0/u.test(left.stdout),
          `leftovers on ${target}: ${leftovers}`,
        )

        return Checks.passed(
          `a rootless Firecracker ${firecrackerVersion} microVM on ${target} (guest kernel ${ran}) booted the rootfs compute.microvm.image.build made (${image?.[2] ?? '?'}), enrolled through MMDS, ran fleet.run and was released; gate: ${summary}; prepared ${linked.stdout.trim().split('\n').at(-1) ?? '?'} MB; after cleanup: ${leftovers}`,
          Checks.quote(result.stdout, 8),
        )
      }).pipe(Effect.ensuring(Effect.ignore(cleanup)))
    }),
}
