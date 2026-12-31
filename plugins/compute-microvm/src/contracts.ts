import { ComputeFailure, Isolation } from '@notrecode/compute/contracts'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { EngineId } from './options.ts'

const Found = Schema.NullOr(Schema.String).annotate({ description: 'Absolute path on the machine, or null when missing.' })

/** Whether one engine can run on a host, and what it lacks. */
export const EngineReport = Schema.Struct({ engine: EngineId, usable: Schema.Boolean, missing: Schema.Array(Schema.String) })
export type EngineReport = typeof EngineReport.Type

/** What one host offers, read without changing anything on it. */
export const HostProbe = Schema.Struct({
  host: Schema.String,
  transport: Schema.Literals(['ssh', 'local']),
  reachable: Schema.Boolean,
  /** Why the host could not be probed (ssh failure), with what to do. */
  error: Schema.NullOr(Schema.String),
  /** `uname -s` and `uname -m`. */
  os: Schema.NullOr(Schema.String),
  arch: Schema.NullOr(Schema.String),
  /** `yes`: the KVM device exists and the user can open it; `denied`: it exists but is not readable and writable. */
  kvm: Schema.Literals(['yes', 'no', 'denied']),
  binaries: Schema.Struct({
    firecracker: Found,
    jailer: Found,
    smolvm: Found,
    microsandbox: Found,
    docker: Found,
    runsc: Found,
    curl: Found,
    ip: Found,
    iptables: Found,
    unshare: Found,
  }),
  /** Docker runtimes, read only when `runsc` is installed (to see whether it is registered). */
  dockerRuntimes: Schema.Array(Schema.String),
  /** Passwordless sudo (`sudo -n true`), checked only when Firecracker is otherwise possible: its tap device needs it. */
  sudo: Schema.NullOr(Schema.Boolean),
  /** Whether unprivileged user namespaces work (`unshare -rn true`), checked only when Firecracker lacks sudo: rootless networking needs them. */
  userns: Schema.NullOr(Schema.Boolean),
  kernelImage: Schema.Boolean,
  rootfsImage: Schema.Boolean,
  /** Every engine considered, in preference order. */
  engines: Schema.Array(EngineReport),
  /** The engine `compute.provision --provider microvm` would use here, and its isolation; null when it would refuse. */
  engine: Schema.NullOr(EngineId),
  isolation: Schema.NullOr(Isolation),
  /** Whether that engine can fork a running machine (`compute.fork`). */
  canFork: Schema.Boolean,
  refusal: Schema.NullOr(Schema.String),
})
export type HostProbe = typeof HostProbe.Type

export const microvmProbe = defineOperation({
  id: 'compute.microvm.probe',
  kind: 'query',
  description:
    'Probes the configured microVM machines (over ssh, or this machine) without changing anything: OS, KVM, firecracker, smolvm, microsandbox, docker and gVisor, and which engine and isolation compute.provision --provider microvm would choose on each.',
  input: Schema.Struct({ host: Schema.optionalKey(Schema.String.annotate({ description: 'Only this machine (its name). Default: every machine.' })) }),
  output: Schema.Array(HostProbe),
  error: ComputeFailure,
})

const HostPath = Schema.String.check(Schema.isPattern(/^\//))

/** One small file to put into the image (configuration, a CA bundle, a script). */
export const ImageFile = Schema.Struct({
  /** Absolute path inside the guest. */
  path: Schema.String.check(Schema.isPattern(/^(?:\/(?!\.\.?(?:\/|$))[^/]+)+$/)).annotate({
    description: 'Absolute path inside the guest, no `.` or `..` segment.',
  }),
  content: Schema.String.check(Schema.isMaxLength(32_768)),
  /** Mode 0755 instead of 0644. */
  executable: Schema.optionalKey(Schema.Boolean),
})
export type ImageFile = typeof ImageFile.Type

/**
 * What goes into a Firecracker rootfs besides the bundled fleet worker and the guest init: busybox, Node (each with the
 * shared libraries `ldd` lists) and a few files. The same recipe with the same inputs gives the same image, byte for byte.
 */
export const ImageRecipe = Schema.Struct({
  /** Image size in MiB. Default 512. */
  sizeMb: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 16_384 }))),
  /** busybox on the build host (its applets are the guest's userland). Default: `busybox` on the host's PATH. */
  busybox: Schema.optionalKey(HostPath),
  /** Node 22+ on the build host; runs the worker in the guest. Default: `node` on the host's PATH. */
  node: Schema.optionalKey(HostPath),
  files: Schema.optionalKey(Schema.Array(ImageFile).check(Schema.isMaxLength(32))),
})
export type ImageRecipe = typeof ImageRecipe.Type

const ImageBuilt = Schema.Struct({
  host: Schema.String,
  /** Absolute path of the ext4 image on the host: use it as the host's `rootfsImage`. */
  path: Schema.String,
  /** Content hash of every input (recipe, worker bundle, guest init, the host's busybox, Node and their libraries). */
  hash: Schema.String,
  /** sha256 of the image file itself. */
  imageSha256: Schema.String,
  /** True when an image with this content hash was already there and nothing was built. */
  cached: Schema.Boolean,
  sizeMb: Schema.Int,
})
type ImageBuilt = typeof ImageBuilt.Type

export const microvmImageBuild = defineOperation({
  id: 'compute.microvm.image.build',
  kind: 'mutation',
  asksAs: 'builds a machine image on another machine',
  description:
    'Builds (or finds, by content hash) an ext4 rootfs for Firecracker on a microVM machine: busybox, Node, the bundled fleet worker as `notre` and the guest init as /sbin/init, reproducible byte for byte. Writes under <homeRoot>/images on that machine; runs only when the person asked.',
  input: Schema.Struct({
    host: Schema.optionalKey(Schema.String.annotate({ description: 'The machine to build on (its name). Default: the first machine.' })),
    recipe: Schema.optionalKey(ImageRecipe),
    rebuild: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Build again even when the image exists. Default false.' })),
  }),
  output: ImageBuilt,
  error: ComputeFailure,
})

export const operations = [microvmProbe, microvmImageBuild] as const
