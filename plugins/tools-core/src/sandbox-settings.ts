import { Schema } from 'effect'
import { quoteShell, type ShellText } from './shell-words.ts'

/**
 * `off` runs a command exactly as it always has; `enforce` runs it inside an OS sandbox and refuses when no sandbox is
 * available, so a command never falls back to an unsandboxed run.
 */
const sandboxModes = ['off', 'enforce'] as const
type SandboxMode = (typeof sandboxModes)[number]

const megabyte = 1_024 * 1_024

const capMb = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/**
 * `plugins.builtin.tools.config.sandbox`: how far a shell command is confined. Every field is optional, so a project file
 * sets only what it changes and the rest keeps its default.
 */
export const SandboxOptions = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literals(sandboxModes)).annotate({
    description:
      '`off` (default) runs a command as before; `enforce` runs it in the OS sandbox and refuses, with the next step, when no sandbox is available. On Linux the command cannot use local sockets either (Docker, the system and desktop bus, the Nix daemon).',
  }),
  network: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Grant the command the network. Default false: a private network namespace with no route out.',
  }),
  allowWrite: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: 'Absolute paths the command may also write, besides the workspace root. Each must exist. Default none.',
  }),
  memoryMb: Schema.optionalKey(capMb).annotate({ description: 'Cap on the address space (`RLIMIT_AS`). Unset by default.' }),
  memoryCgroupMb: Schema.optionalKey(capMb).annotate({
    description:
      'Cap on the memory the whole command may use, through a cgroup (`MemoryMax`, no swap): the kernel ends whatever passes it. Runs the sandbox inside a `systemd-run --user` scope, so it needs a reachable user manager, and refuses rather than run uncapped without one. Unset by default.',
  }),
  fileSizeMb: Schema.optionalKey(capMb).annotate({ description: 'Cap on one written file (`RLIMIT_FSIZE`). Unset by default.' }),
  openFiles: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'Cap on open file descriptors (`RLIMIT_NOFILE`). Unset by default.',
  }),
  processes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'Cap on processes of this user id (`RLIMIT_NPROC`), so it counts the whole account, not this command. Unset by default.',
  }),
  bwrap: Schema.optionalKey(Schema.String).annotate({
    description: 'The bubblewrap binary to run. Discovered at `/usr/bin/bwrap`, `/bin/bwrap` or a Nix profile by default.',
  }),
})
export type SandboxOptions = typeof SandboxOptions.Type

/** What the kernel enforces through `prlimit`, in the units the OS takes. */
interface SandboxCaps {
  readonly memoryBytes?: number
  readonly fileSizeBytes?: number
  readonly openFiles?: number
  readonly processes?: number
}

/** `SandboxOptions` with every default resolved, which is what the contributions read. */
export interface ResolvedSandbox {
  readonly mode: SandboxMode
  readonly network: boolean
  readonly allowWrite: ReadonlyArray<string>
  readonly caps: SandboxCaps
  /** Whether any cap is set, which is what decides if `prlimit` has to run at all. */
  readonly capped: boolean
  /** The cgroup memory cap in MB: the whole command runs inside one `systemd-run --user` scope. Unset keeps it out of one. */
  readonly memoryCgroupMb?: number | undefined
  readonly bwrap: string | undefined
}

/** The caps while they are built up: a named contract, so a limit is added only when its option was set. */
interface PendingCaps {
  memoryBytes?: number
  fileSizeBytes?: number
  openFiles?: number
  processes?: number
}

/** Resolves the defaults once, so a call reads plain values: `off`, no network, no extra writable path, no cap. */
export const resolveSandbox = (options: SandboxOptions | undefined): ResolvedSandbox => {
  const caps: PendingCaps = {}
  if (options?.memoryMb !== undefined) caps.memoryBytes = options.memoryMb * megabyte
  if (options?.fileSizeMb !== undefined) caps.fileSizeBytes = options.fileSizeMb * megabyte
  if (options?.openFiles !== undefined) caps.openFiles = options.openFiles
  if (options?.processes !== undefined) caps.processes = options.processes
  const resolved: ResolvedSandbox = {
    mode: options?.mode ?? 'off',
    network: options?.network ?? false,
    allowWrite: options?.allowWrite ?? [],
    caps,
    capped: Object.keys(caps).length > 0,
    bwrap: options?.bwrap,
  }
  // Added only when its option was set, like each `caps` limit: a resolved sandbox says what it changes, not a row of
  // absent keys.
  const memoryCgroupMb = options?.memoryCgroupMb
  return memoryCgroupMb === undefined ? resolved : { ...resolved, memoryCgroupMb }
}

/** The `prlimit` flags for the caps a call set. */
const capArguments = (caps: SandboxCaps): ReadonlyArray<string> => [
  ...(caps.memoryBytes === undefined ? [] : [`--as=${caps.memoryBytes}`]),
  ...(caps.fileSizeBytes === undefined ? [] : [`--fsize=${caps.fileSizeBytes}`]),
  ...(caps.openFiles === undefined ? [] : [`--nofile=${caps.openFiles}`]),
  ...(caps.processes === undefined ? [] : [`--nproc=${caps.processes}`]),
]

export interface SandboxInvocation {
  /**
   * The workspace root, bound read-write at its own path, beside a private `/tmp`. Absent for a thread that only reads: it
   * sees the machine's own `/tmp`, read-only like the rest of the disk.
   */
  readonly root: string | undefined
  /** Absolute `cwd` of the command: already inside `root`. */
  readonly cwd: string | ShellText
  /** What runs in it: one command line for `/bin/sh`, or a program's own words. */
  readonly command: string | ReadonlyArray<string | ShellText>
  /** More `--bind` words, read where the command line runs. */
  readonly binds?: ShellText | undefined
  /** `socketFilter` of this machine. */
  readonly filter: string
  readonly network: boolean
  readonly allowWrite: ReadonlyArray<string>
  readonly caps: SandboxCaps
  readonly prlimit: string | undefined
  /** The `systemd-run` binary, when a cgroup memory cap needs one. */
  readonly systemdRun?: string | undefined
  readonly memoryCgroupMb?: number | undefined
}

/**
 * The scope a cgroup memory cap runs the sandbox in: `MemoryMax` with no swap, so a command past the cap is killed
 * inside its own cgroup instead of competing for the machine's memory. `OOMPolicy=continue` keeps the default stop
 * policy from racing the kill: without it systemd also SIGTERMs the rest of the scope, and the call reads `Terminated`
 * with 143 instead of the `Killed` with 137 that the cap is reported from. `-q` keeps systemd's "Running as unit" line
 * out of the command's stderr.
 */
const cgroupPrefix = (options: { readonly systemdRun?: string | undefined; readonly memoryCgroupMb?: number | undefined }): ReadonlyArray<string> =>
  options.systemdRun === undefined || options.memoryCgroupMb === undefined
    ? []
    : [options.systemdRun, '-q', '--user', '--scope', '-p', `MemoryMax=${options.memoryCgroupMb}M`, '-p', 'MemorySwapMax=0', '-p', 'OOMPolicy=continue', '--']

/**
 * The command string `shell.run` receives, quoted for the `/bin/sh -c` that runs it: the whole disk read-only, the
 * workspace and each granted path read-write, a private `/tmp`, own PID/IPC/UTS namespaces, no local sockets, no network
 * unless granted, and the caps through `prlimit`. A cgroup memory cap wraps all of that in one `systemd-run --user` scope.
 *
 * bubblewrap reads the socket filter from descriptor 9, a pipe `printf` fills; the command keeps the call's own input, which
 * waits on 3. It loads the filter before it starts the command, and starts nothing when it cannot.
 */
export const sandboxCommand = (options: SandboxInvocation & { readonly bwrap: string }) => {
  const sandboxed = [
    ...cgroupPrefix(options),
    options.bwrap,
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    ...(options.root === undefined ? [] : ['--tmpfs', '/tmp', '--bind', options.root, options.root]),
    ...options.allowWrite.flatMap(granted => ['--bind', granted, granted]),
    ...(options.binds === undefined ? [] : [options.binds]),
    '--chdir',
    options.cwd,
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    ...(options.network ? [] : ['--unshare-net']),
    '--die-with-parent',
    '--new-session',
    '--seccomp',
    '9',
    '--',
    ...(options.prlimit === undefined ? [] : [options.prlimit, ...capArguments(options.caps), '--']),
    ...(typeof options.command === 'string' ? ['/bin/sh', '-c', options.command] : options.command),
  ]
    .map(quoteShell)
    .join(' ')

  return `{ printf '${options.filter}' | ${sandboxed} 9<&0 0<&3 3<&-; } 3<&0`
}
