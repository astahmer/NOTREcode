import { SshTarget } from '@notrecode/compute/contracts'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

const HostPath = Schema.String.check(Schema.isPattern(/^\//)).annotate({ description: 'An absolute path on the host.' })

/** Isolation engines, strongest first: three microVM engines, then containers. */
export const engineIds = ['firecracker', 'smolvm', 'microsandbox', 'gvisor', 'docker'] as const
export const EngineId = Schema.Literals(engineIds)
export type EngineId = typeof EngineId.Type

/** One optional value per engine. */
const perEngine = <S extends Schema.Top>(value: S) =>
  Schema.Struct({
    firecracker: Schema.optionalKey(value),
    smolvm: Schema.optionalKey(value),
    microsandbox: Schema.optionalKey(value),
    gvisor: Schema.optionalKey(value),
    docker: Schema.optionalKey(value),
  })

/** A machine of yours that runs microVMs (or isolated containers), reached over ssh or this machine itself. */
export const MicrovmHost = Schema.Struct({
  ...SshTarget.fields,
  /** `ssh` (default) runs every step through the ssh client; `local` runs it with /bin/sh on this machine. */
  transport: Schema.optionalKey(Schema.Literals(['ssh', 'local'])),
  /** What ssh dials (`user@host` or a ~/.ssh/config alias). Unused with transport local. */
  target: Schema.optionalKey(Schema.NonEmptyString),
  /** `spec.region` picks hosts with this region. */
  region: Schema.optionalKey(Schema.String),
  /** Where machine directories go on the host. Default `.notrecode-microvm` under the login directory. */
  homeRoot: Schema.optionalKey(Schema.String),
  /** Micro-dollars per hour a machine on this host is billed at (power, amortized hardware). Default 0. */
  costMicrosPerHour: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Engine binaries that are not on the login PATH (`{ "smolvm": "/opt/smolvm/smolvm" }`). */
  binaries: Schema.optionalKey(perEngine(HostPath)),
  /** Firecracker: uncompressed guest kernel (`vmlinux`) on the host. */
  kernelImage: Schema.optionalKey(HostPath),
  /**
   * Firecracker rootless networking: the relay command on the host, as words (`["node", "/opt/notrecode/relay.mjs"]`,
   * the bundled `@notrecode/compute-microvm/relay-main`). Needed only on a host without passwordless sudo.
   */
  relayCommand: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  /** Firecracker: ext4 root filesystem carrying `notre` and `guest/notrecode-guest-init.sh`; copied per machine. */
  rootfsImage: Schema.optionalKey(HostPath),
  /** smolvm, microsandbox, gVisor and docker: the OCI image a machine boots; it must contain the worker (`notre`). */
  image: Schema.optionalKey(Schema.String),
  /** `compute.microvm.image.build`: mke2fs (e2fsprogs 1.47+) on the host when it is not on the login PATH or in sbin. */
  mke2fs: Schema.optionalKey(HostPath),
  /** Extra arguments each engine's create step gets (`-v host:guest`, `--net-backend`, `--network`). */
  engineArgs: Schema.optionalKey(perEngine(Schema.Array(Schema.String))),
  /**
   * gVisor and docker: the name a container reaches this host by. A loopback coordinator URL (127.0.0.1, localhost) is
   * rewritten to it and `--add-host <it>:host-gateway` is added. Default `host.docker.internal` with transport local,
   * none over ssh; null keeps the URL as it is.
   */
  hostAlias: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type MicrovmHost = typeof MicrovmHost.Type

export const MicrovmComputeOptions = Schema.Struct({
  /** Absolute path of the ssh client (`/usr/bin/ssh`). A bare name is refused: PATH lookups are not trusted here. */
  sshPath: Schema.optionalKey(Schema.String).annotate({
    description: 'Absolute path of the ssh client (`/usr/bin/ssh`). A bare name is refused: PATH lookups are not trusted here.',
  }),
  hosts: Schema.optionalKey(Schema.Array(MicrovmHost)).annotate({
    description: 'The machines that run microVMs or isolated containers, reached over ssh or this machine itself.',
  }),
  /** Seconds ssh waits to connect. Default 10. */
  connectTimeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))).annotate({
    description: 'Seconds ssh waits to connect to a microVM machine. Default 10.',
  }),
  /**
   * The engines to consider, in order of preference; the first one the host fully supports wins. Default
   * `firecracker, smolvm, microsandbox, gvisor, docker` (strongest isolation first).
   */
  engines: Schema.optionalKey(Schema.Array(EngineId)).annotate({
    description: 'The isolation engines to consider, in order of preference; the first one the machine supports wins. Default strongest first.',
  }),
  /** `auto` (default): any engine in `engines`. `microvm`: refuse rather than fall back to a container. `container`: containers only. */
  isolation: Schema.optionalKey(Schema.Literals(['auto', 'microvm', 'container'])).annotate({
    description: 'auto (default) takes any engine in engines; microvm refuses rather than fall back to a container; container uses containers only.',
  }),
  /**
   * Opt in to a plain docker container (shared kernel) as the last resort. Default false: secure by default, a host
   * with neither a microVM engine nor gVisor refuses with a hint; when true the machine carries a WEAK ISOLATION warning.
   */
  allowPlainDocker: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Allow a plain docker container (shared kernel) as the last resort, with a weak isolation warning. Default false.',
  }),
  /**
   * smolvm warm pool: already-booted branches (their inherited worker stopped) kept per fork source, so `compute.fork`
   * hands one out instead of booting a branch. Filled on a source's first fork, refilled after each. Default 0 (off:
   * each slot holds RAM and its state is the source's at refill time).
   */
  warmPool: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16 }))).annotate({
    description: 'smolvm warm pool: booted branches kept per fork source so compute.fork hands one out. Default 0 (off).',
  }),
  /**
   * How many warm-pool refills run at once across all sources (each boots branches on its host). Refills run after the
   * fork returned; a failed one is reported to `health.list`. Default 2.
   */
  warmPoolRefills: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 }))).annotate({
    description: 'How many warm-pool refills run at once across all sources. Default 2.',
  }),
  /**
   * Firecracker networking. `sudo`: a tap device and NAT made with `sudo -n` (the guest reaches the network). `rootless`:
   * the tap lives in a private user and network namespace (`unshare`), and the guest reaches only the coordinator through
   * the host's relay (`relayCommand`); no sudo, no jailer. `auto` (default): sudo when `sudo -n` works, else rootless.
   */
  firecrackerNetwork: Schema.optionalKey(Schema.Literals(['auto', 'sudo', 'rootless'])).annotate({
    description: 'Firecracker networking: sudo (tap and NAT), rootless (private namespace and relay) or auto (sudo when `sudo -n` works). Default auto.',
  }),
  /** Run Firecracker under its `jailer` (chroot, own uid, cgroups) when the host has it. Default true. */
  jailer: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Run Firecracker under its jailer (chroot, own uid, cgroups) when the machine has it. Default true.',
    default: true,
  }),
  /** The KVM device the probe checks. Default `/dev/kvm`. */
  kvmDevice: Schema.optionalKey(HostPath),
  /** Firecracker: the first two octets of the per-machine /24 tap networks (`<prefix>.<slot>.0/24`). Default `172.30`. */
  networkPrefix: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d{1,3}\.\d{1,3}$/))).annotate({
    description: 'Firecracker: the first two octets of the per-machine /24 tap networks. Default `172.30`.',
  }),
  /** The worker command inside an OCI-image machine, as words; `{url}` becomes the coordinator URL. Default `["notre", "worker", "join", "{url}"]`. */
  workerCommand: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)).annotate({
    description: 'The worker command inside an OCI-image machine as words; `{url}` becomes the coordinator URL. Default `notre worker join {url}`.',
  }),
  /** The worker's directory inside the machine. Default `/tmp/notrecode-worker`. */
  workerHome: Schema.optionalKey(Schema.String).annotate({ description: "The worker's folder inside a microVM machine. Default `/tmp/notrecode-worker`." }),
  /** Tools the worker advertises. Default `node`. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Tools the worker in a microVM machine advertises. Default `node`.' }),
  /**
   * `compute.microvm.image.build`: a prebuilt fleet worker bundle on this machine (one ESM file). Default: bundle
   * `@notrecode/fleet/worker-main` with rolldown when an image is built.
   */
  workerBundle: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\//))).annotate({
    description: 'A prebuilt fleet worker bundle (one ESM file) for compute.microvm.image.build. Default: bundle it when an image is built.',
  }),
})
export type MicrovmComputeOptions = typeof MicrovmComputeOptions.Type

/**
 * `compute-microvm.cloud`: provider `microvm-cloud`, libkrun microVMs on Microsandbox's managed cloud, driven through
 * its pinned CLI. Off until `cloud` is set. It spends money on someone else's hardware and holds a credential, so every
 * value is explicit: no image, binary, key or coordinator URL is ever guessed, and nothing falls back to a local sandbox.
 *
 * The shapes below are plain strings on purpose: an installation that gets one wrong is told which setting to fix by the
 * plugin (`compute.providers` shows the hint), instead of by a Schema error it cannot act on.
 */
export const MicrovmCloudOptions = Schema.Struct({
  /** Absolute path of the pinned `msb` (microsandbox) 0.8.x binary. A bare name is refused: no PATH lookup, no install. */
  msb: Schema.optionalKey(Schema.String.annotate({ description: 'Absolute path of the pinned `msb` 0.8.x binary.' })),
  /** The immutable OCI image the sandbox boots, as `repository@sha256:<64 hex>`; it must carry `notre` at `/usr/local/bin/notre`. */
  image: Schema.optionalKey(Schema.String.annotate({ description: 'An OCI image by digest: `repository@sha256:` and 64 lowercase hex characters.' })),
  /**
   * `secret:ALIAS` of the cloud API key, resolved per operation into the CLI child's `MSB_API_KEY` and nowhere else.
   * Default `secret:MSB_API_KEY`.
   */
  apiKey: Schema.optionalKey(Schema.String.annotate({ [settingKindKey]: 'secret' })),
  /**
   * The URL the worker inside the sandbox dials, as this installation reaches it (`wss://` or `https://`). Required: the
   * enrollment URL is the coordinator's own view (often loopback) and would make the guest dial itself.
   */
  coordinatorUrl: Schema.optionalKey(Schema.String),
  /** Where this adapter keeps its own `msb` home, so no global profile, `MSB_PROFILE` or maintainer config is read. */
  homeRoot: Schema.optionalKey(Schema.String),
  /** Micro-dollars per hour one sandbox is billed at, for `usage.record` and budgets. Default 0 (unknown). */
  costMicrosPerHour: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** The worker's directory inside the sandbox. Default `/tmp/notrecode-worker`. */
  workerHome: Schema.optionalKey(Schema.String),
  /** Tools the worker advertises. Default `node`. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  /** How long `destroy` lets a graceful remote stop run before it fails the teardown. Default 30. */
  stopTimeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_600 }))),
  /** How long one lifecycle CLI call (create, inspect, stop, rm) may take. Default 300000 (5 minutes). */
  callTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 3_600_000 }))),
})
export type MicrovmCloudOptions = typeof MicrovmCloudOptions.Type

/**
 * `plugins.builtin.compute-microvm.config`: provider `microvm` on the hosts above, plus provider `microvm-cloud` once
 * `cloud` is set (it spends money on someone else's hardware, so it stays off until then).
 */
export const MicrovmSettings = Schema.Struct({
  ...MicrovmComputeOptions.fields,
  cloud: Schema.optionalKey(MicrovmCloudOptions).annotate({
    description: 'Provider microvm-cloud: microVMs on Microsandbox managed cloud through its pinned CLI. Off until set; it spends money.',
  }),
})
export type MicrovmSettings = typeof MicrovmSettings.Type
