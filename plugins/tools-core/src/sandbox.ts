import { Host } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { Effect, FileSystem, Option, Path, type Types } from 'effect'
import { ShellFailure, type ShellRunResult, shellReadingProgram, shellRun } from './contracts.ts'
import { programWords, readingProgram } from './reading-program.ts'
import { ReadingShell } from './reading-shell.ts'
import { readingProfile, readingProgramCommand, resolvedPaths, sandboxExecCandidates, sandboxExecCommand, seatbeltProfile } from './sandbox-darwin.ts'
import { type ResolvedSandbox, resolveSandbox, sandboxCommand } from './sandbox-settings.ts'
import { socketFilter } from './sandbox-socket-filter.ts'
import type { ShellText } from './shell-words.ts'
import type { Resolved, Resolver } from './workspace.ts'

/** Absolute paths only, like the plugin host's network wrapper: a PATH lookup could pick a look-alike. */
const bwrapCandidates = ['/usr/bin/bwrap', '/bin/bwrap', '/run/current-system/sw/bin/bwrap']
const prlimitCandidates = ['/usr/bin/prlimit', '/bin/prlimit', '/run/current-system/sw/bin/prlimit']
const systemdRunCandidates = ['/usr/bin/systemd-run', '/bin/systemd-run', '/run/current-system/sw/bin/systemd-run']

/** The one next step a refused, unsandboxed command names: install the tool, or turn the sandbox off on purpose. */
const linuxInstallHint =
  'The sandbox runs on Linux through bubblewrap. Install it (`sudo pacman -S bubblewrap` on Arch, `sudo apt install bubblewrap` on Debian, `sudo dnf install bubblewrap` on Fedora), or disable the sandbox with `notre config set tools.sandbox \'{"mode":"off"}\'`.'

const noSandbox = (command: string, reason: string) =>
  new ShellFailure({
    command,
    message: `shell.run is configured to run inside the OS sandbox (mode: enforce), but ${reason}; the command did not run.`,
    hint: linuxInstallHint,
  })

/** Without the filter a command could write anywhere through a local service, so it does not run without it. */
const noSocketFilter = (command: string, reason: string) =>
  new ShellFailure({
    command,
    message: `shell.run is configured to run inside the OS sandbox (mode: enforce), but ${reason}; the command did not run.`,
    hint: 'The sandbox closes local sockets (Docker, the system and desktop bus, the Nix daemon) with a system-call filter. It needs Linux on x86-64 and a kernel with seccomp filters. Run the command on such a machine, or disable the sandbox with `notre config set tools.sandbox \'{"mode":"off"}\'`.',
  })

/** macOS always ships `sandbox-exec`; a Mac without it has no mechanism left, so the call is refused, not run bare. */
const noSandboxExec = (command: string) =>
  new ShellFailure({
    command,
    message: 'shell.run is configured to run inside the OS sandbox (mode: enforce), but macOS has no `/usr/bin/sandbox-exec` here; the command did not run.',
    hint: 'macOS ships the sandbox with the OS, so restore it (reinstall macOS or its command line tools), or disable the sandbox with `notre config set tools.sandbox \'{"mode":"off"}\'`.',
  })

/**
 * A cap is `prlimit` and, for `memoryCgroupMb`, a cgroup scope: neither exists on macOS, so a configured cap is refused
 * rather than run uncapped. The hint keeps the filesystem and network sandbox and drops only the cap.
 */
const noCapsOnDarwin = (command: string) =>
  new ShellFailure({
    command,
    message:
      'shell.run is configured with a resource cap (tools.sandbox.memoryMb, fileSizeMb, openFiles, processes or memoryCgroupMb), but macOS cannot enforce one: `prlimit` and cgroup scopes are Linux-only, so the command did not run uncapped.',
    hint: 'Keep the filesystem and network sandbox and drop the caps: `notre config set tools.sandbox \'{"mode":"enforce"}\'`. To disable the sandbox instead: `notre config set tools.sandbox \'{"mode":"off"}\'`.',
  })

/**
 * `tools.sandbox.bwrap` names the binary of the Linux mechanism, which macOS does not run: a call that names it would be
 * configured for a mechanism that is not there, so it is refused instead of quietly ignored.
 */
const noBwrapOnDarwin = (command: string, path: string) =>
  new ShellFailure({
    command,
    message: `shell.run is configured to run inside the OS sandbox (mode: enforce), but tools.sandbox.bwrap names ${path}, the Linux mechanism's binary, and macOS runs the command under \`sandbox-exec\`; the command did not run.`,
    hint: 'Clear the Linux binary and keep the macOS sandbox: `notre config set tools.sandbox \'{"mode":"enforce"}\'`. To disable the sandbox instead: `notre config set tools.sandbox \'{"mode":"off"}\'`.',
  })

/** Windows and anything else: there is no mechanism to run the command inside, so nothing runs. */
const noMechanism = (command: string, platform: string) =>
  new ShellFailure({
    command,
    message: `shell.run is configured to run inside the OS sandbox (mode: enforce), but there is no ${platform} mechanism yet; the command did not run.`,
    hint:
      platform === 'win32'
        ? 'Windows needs a restricted token, a job object and an AppContainer profile, which the sandbox does not build yet. Disable the sandbox with `notre config set tools.sandbox \'{"mode":"off"}\'`, or run this command on Linux (bubblewrap) or macOS (`sandbox-exec`).'
        : 'The sandbox has a mechanism on Linux (bubblewrap) and macOS (`sandbox-exec`) only. Turn it off with `notre config set tools.sandbox \'{"mode":"off"}\'`.',
  })

/**
 * A cgroup memory cap runs the whole sandbox inside one `systemd-run --user` scope, so it needs a user systemd manager
 * as well as the binary: without one the call is refused, and the hint names the address-space limit it can use instead.
 */
const noCgroup = (command: string, reason: string) =>
  new ShellFailure({
    command,
    message: `shell.run is configured with a cgroup memory cap (tools.sandbox.memoryCgroupMb), but ${reason}; the command did not run uncapped.`,
    hint: 'A cgroup cap needs a reachable systemd user manager (`systemd-run --user --scope true` succeeds when one is): sign in on the machine, or start the user manager, then retry. To cap memory without one, use the address-space limit instead: `notre config set tools.sandbox \'{"mode":"enforce","memoryMb":<n>}\'`. To drop the cap, set the sandbox again without it: `notre config set tools.sandbox \'{"mode":"enforce"}\'`.',
  })

const missingPath = (command: string, path: string) =>
  new ShellFailure({
    command,
    message: `shell.run cannot start the sandbox: the extra writable path ${path} does not exist, so it cannot be bound into it; the command did not run.`,
    hint: `Create ${path}, or set \`tools.sandbox.allowWrite\` again without it: \`notre config set tools.sandbox '{"mode":"enforce","allowWrite":[]}'\`.`,
  })

const readOnlyHint =
  'shell-sandbox: the rest of the disk is read-only inside the sandbox, so that write was refused. Grant a path with `tools.sandbox.allowWrite`: `notre config set tools.sandbox \'{"mode":"enforce","allowWrite":["<path>"]}\'`, or write inside the workspace.'

/**
 * What a stream says when the sandbox refused a write: the read-only bind on Linux, and on macOS the profile's own
 * `EPERM` (Seatbelt denies a write and a socket the same way, so this hint names both).
 */
const readOnlyRefusal = /Read-only file system|EROFS/u

/** What bubblewrap says when the kernel did not take the filter: it stops before it starts the command. */
const filterRefusal = /^bwrap: .*(?:system call filtering|seccomp)/mu

const socketHint =
  'shell-sandbox: if this command needs Docker, `systemctl`, the desktop bus or the Nix daemon: the sandbox closes local sockets, so it cannot reach them. Use a command that does without, or ask the person to run it.'

/** `EPERM` in a program's own words, and Docker's, which names no error. */
const socketRefusal = /Operation not permitted|permission denied while trying to connect/iu

const seatbeltHint =
  'shell-sandbox: the sandbox denied that, either a write outside the workspace and the granted paths, or a socket while the network is not granted. Grant a write with `tools.sandbox.allowWrite`: `notre config set tools.sandbox \'{"mode":"enforce","allowWrite":["<path>"]}\'`, or the network with `tools.sandbox.network`: `notre config set tools.sandbox \'{"mode":"enforce","network":true}\'`.'

const seatbeltRefusal = /Operation not permitted/u

/** Appends the way out to a command the sandbox stopped, once. */
const withHint = (output: ShellRunResult, refusal: RegExp, hint: string): ShellRunResult => {
  if (output._tag !== 'Completed' || output.exitCode === 0) return output
  if (!refusal.test(output.stderr) || output.stderr.includes('shell-sandbox:')) return output
  return { ...output, stderr: `${output.stderr.trimEnd()}\n${hint}\n` }
}

/** What `systemd-run` says when it cannot reach the user manager: no scope was created and the command never started. */
const busRefusal = /Failed to (?:connect|talk) to (?:user scope )?bus/u

/**
 * `killed: memory cap <n> MB`, plus the setting that raises it: what a command the cgroup cap stopped reads as. Exported
 * for the hint test, which reads the same line the report appends without needing a cgroup to kill anything.
 */
export const memoryCapHint = (capMb: number) =>
  `shell-sandbox: killed: memory cap ${capMb} MB. Raise it with \`notre config set tools.sandbox '{"mode":"enforce","memoryCgroupMb":<n>}'\`, or drop it with \`notre config set tools.sandbox '{"mode":"enforce"}'\`.`

/** One line appended to stderr, so an empty stream does not start with the newline that separates it. */
const appendLine = (output: ShellRunResult & { readonly _tag: 'Completed' }, line: string): ShellRunResult => {
  const kept = output.stderr.trimEnd()
  return { ...output, stderr: kept === '' ? `${line}\n` : `${kept}\n${line}\n` }
}

/**
 * The first binary that exists among the candidates, or the configured one when it is there. A configured path that is
 * missing resolves to nothing too, so the refusal names it instead of the shell failing with a bare 127.
 */
const findBinary = Effect.fn('binary find')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly configured: string | undefined
  readonly candidates: ReadonlyArray<string>
}) {
  const exists = (path: string) => options.fs.exists(path).pipe(Effect.orElseSucceed(() => false))
  const wanted = options.configured === undefined ? options.candidates : [options.configured]
  for (const candidate of wanted) {
    if (yield* exists(candidate)) return candidate
  }

  return undefined
})

/**
 * One platform's sandbox: the binaries this machine has, what it refuses before anything is spawned, how a call is
 * rewritten, and what a stopped command reports. `sandboxContributions` is the same two contributions for all of them.
 */
interface SandboxMechanism {
  readonly refuse: (command: string) => Option.Option<ShellFailure>
  readonly command: (input: { readonly command: string; readonly resolved: Resolved }) => Effect.Effect<string, ShellFailure>
  /** The command of a thread that only reads: nothing on the disk is writable but `temporary`, a real path. */
  readonly reading: (input: { readonly command: string; readonly resolved: Resolved; readonly temporary: string }) => Effect.Effect<string, ShellFailure>
  /** The same sandbox around a program's own words: the command line `readingProgram` ends in, which starts `shell`. */
  readonly program: (input: { readonly shell: string; readonly temporary: string }) => Effect.Effect<string, ShellFailure>
  readonly report: (output: ShellRunResult, command: string) => Effect.Effect<ShellRunResult, ShellFailure>
}

/**
 * Linux: bubblewrap for the filesystem and network view, `prlimit` for the caps and a `systemd-run` scope for the one cap
 * a limit cannot express.
 */
const linuxMechanism = Effect.fn('linux mechanism')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly sandbox: ResolvedSandbox
  readonly arch: string
}) {
  const fs = options.fs
  const sandbox = options.sandbox
  const filter = socketFilter(options.arch)
  const bwrap = yield* findBinary({ fs, configured: sandbox.bwrap, candidates: bwrapCandidates })
  const capped = sandbox.capped
  const prlimit = capped ? yield* findBinary({ fs, configured: undefined, candidates: prlimitCandidates }) : undefined
  const memoryCgroupMb = sandbox.memoryCgroupMb
  const systemdRun = memoryCgroupMb === undefined ? undefined : yield* findBinary({ fs, configured: undefined, candidates: systemdRunCandidates })

  const noBwrap =
    sandbox.bwrap === undefined
      ? 'no bubblewrap binary was found (`/usr/bin/bwrap`, `/bin/bwrap` or a Nix profile)'
      : `the bubblewrap binary ${sandbox.bwrap} does not exist`
  const noFilter = `its filter for local sockets has not been tested on Linux ${options.arch}`
  const wrapped = Effect.fnUntraced(function* (call: {
    /** What a refusal names. */
    readonly command: string
    /** The words to run instead of `command` as one line for `/bin/sh`. */
    readonly words?: ReadonlyArray<string | ShellText>
    /** Absent: nothing on the disk is writable but `allowWrite`. */
    readonly root?: string
    readonly cwd: string | ShellText
    readonly binds?: ShellText
    readonly network: boolean
    readonly allowWrite: ReadonlyArray<string>
  }) {
    if (bwrap === undefined) return yield* noSandbox(call.command, noBwrap)
    if (filter === undefined) return yield* noSocketFilter(call.command, noFilter)

    return sandboxCommand({
      bwrap,
      root: call.root,
      cwd: call.cwd,
      command: call.words ?? call.command,
      binds: call.binds,
      filter,
      network: call.network,
      allowWrite: call.allowWrite,
      caps: sandbox.caps,
      prlimit,
      systemdRun,
      memoryCgroupMb,
    })
  })
  return {
    refuse: (command: string) => {
      if (bwrap === undefined) return Option.some(noSandbox(command, noBwrap))
      if (filter === undefined) return Option.some(noSocketFilter(command, noFilter))
      if (capped && prlimit === undefined)
        return Option.some(noSandbox(command, 'a resource cap is configured but no `prlimit` binary was found, so the cap could not be enforced'))
      if (memoryCgroupMb !== undefined && systemdRun === undefined)
        return Option.some(noCgroup(command, 'no `systemd-run` binary was found (`/usr/bin/systemd-run`, `/bin/systemd-run` or a Nix profile)'))
      return Option.none<ShellFailure>()
    },
    command: ({ command, resolved }) =>
      wrapped({ command, root: resolved.root, cwd: resolved.absolute, network: sandbox.network, allowWrite: sandbox.allowWrite }),
    reading: ({ command, resolved, temporary }) => wrapped({ command, cwd: resolved.absolute, network: false, allowWrite: [temporary] }),
    program: ({ shell, temporary }) =>
      wrapped({
        command: shell,
        words: [shell, programWords.arguments],
        cwd: programWords.cwd,
        binds: programWords.binds,
        network: false,
        allowWrite: [temporary],
      }),
    /**
     * A `systemd-run` that could not reach the user manager becomes the refusal that names the `memoryMb` fallback (the
     * command never ran, so nothing went uncapped), and so does a filter the kernel did not take. A command the cgroup cap
     * stopped says which setting raises it, and one the read-only view or the closed sockets stopped keeps its hint.
     */
    report: (output: ShellRunResult, command: string) =>
      Effect.gen(function* () {
        if (output._tag !== 'Completed') return output
        if (output.exitCode !== 0 && busRefusal.test(output.stderr))
          return yield* Effect.fail(
            noCgroup(command, '`systemd-run --user` could not reach a systemd user manager, so the scope that carries the cap could not be created'),
          )

        if (output.exitCode !== 0 && filterRefusal.test(output.stderr))
          return yield* Effect.fail(noSocketFilter(command, 'this kernel did not load the filter for local sockets'))

        // 137 is SIGKILL: inside a scope with no swap that is the OOM killer charging this command past its cap.
        if (memoryCgroupMb !== undefined && output.exitCode === 137) return appendLine(output, memoryCapHint(memoryCgroupMb))
        return withHint(withHint(output, readOnlyRefusal, readOnlyHint), socketRefusal, socketHint)
      }),
  } satisfies SandboxMechanism
})

/**
 * macOS: `sandbox-exec` with a Seatbelt profile is the whole mechanism, so there is no cap to apply and no mount to
 * bind — the profile names the workspace and each granted path, which is why they travel as real paths.
 */
const darwinMechanism = Effect.fn('darwin mechanism')(function* (options: { readonly fs: FileSystem.FileSystem; readonly sandbox: ResolvedSandbox }) {
  const fs = options.fs
  const sandbox = options.sandbox
  const sandboxExec = yield* findBinary({ fs, configured: undefined, candidates: sandboxExecCandidates })

  const capsConfigured = sandbox.capped || sandbox.memoryCgroupMb !== undefined
  return {
    refuse: (command: string) => {
      if (sandboxExec === undefined) return Option.some(noSandboxExec(command))
      if (sandbox.bwrap !== undefined) return Option.some(noBwrapOnDarwin(command, sandbox.bwrap))
      if (capsConfigured) return Option.some(noCapsOnDarwin(command))
      return Option.none<ShellFailure>()
    },
    command: ({ command, resolved }) =>
      Effect.gen(function* () {
        if (sandboxExec === undefined) return yield* Effect.fail(noSandboxExec(command))
        const [root = resolved.root, ...allowWrite] = yield* resolvedPaths({ fs, paths: [resolved.root, ...sandbox.allowWrite] })

        return sandboxExecCommand({ sandboxExec, profile: seatbeltProfile({ root, allowWrite, network: sandbox.network }), command })
      }),
    reading: ({ command, temporary }) =>
      sandboxExec === undefined
        ? Effect.fail(noSandboxExec(command))
        : Effect.succeed(sandboxExecCommand({ sandboxExec, profile: readingProfile(temporary), command })),
    program: ({ shell, temporary }) =>
      sandboxExec === undefined ? Effect.fail(noSandboxExec(shell)) : Effect.succeed(readingProgramCommand({ sandboxExec, temporary, shell })),
    report: (output: ShellRunResult) => Effect.succeed(withHint(output, seatbeltRefusal, seatbeltHint)),
  } satisfies SandboxMechanism
})

/**
 * Windows and the rest: no mechanism, so every call is refused. `command` repeats that refusal because a mechanism that
 * cannot run anything is still asked for the command the call would have used.
 */
const unsupportedMechanism = (platform: string): SandboxMechanism => ({
  refuse: (command: string) => Option.some(noMechanism(command, platform)),
  command: ({ command }) => Effect.fail(noMechanism(command, platform)),
  reading: ({ command }) => Effect.fail(noMechanism(command, platform)),
  program: ({ shell }) => Effect.fail(noMechanism(shell, platform)),
  report: (output: ShellRunResult) => Effect.succeed(output),
})

/** The mechanism this machine runs, or the refusal that names why it has none. */
const sandboxMechanism = (options: {
  readonly fs: FileSystem.FileSystem
  readonly sandbox: ResolvedSandbox
  readonly platform: string
  readonly arch: string
}) =>
  options.platform === 'linux'
    ? linuxMechanism(options)
    : options.platform === 'darwin'
      ? darwinMechanism(options)
      : Effect.succeed(unsupportedMechanism(options.platform))

type ShellRunInput = typeof shellRun.input.Type

/** The same call with its command wrapped, field by field: the wrapped command is the only one this changes. */
const withCommand = (input: ShellRunInput, command: string): ShellRunInput => {
  const wrapped: Types.Mutable<ShellRunInput> = { command }
  if (input.cwd !== undefined) wrapped.cwd = input.cwd
  if (input.timeoutMs !== undefined) wrapped.timeoutMs = input.timeoutMs
  if (input.background !== undefined) wrapped.background = input.background
  if (input.onTimeout !== undefined) wrapped.onTimeout = input.onTimeout

  return wrapped
}

/**
 * What a thread that only reads runs its commands in, for `shell.run` and for the shell of an external CLI. With
 * `mode: off` it still needs the binary a person named, but none of the caps they turned off.
 */
export const readingSandbox = Effect.fn('reading sandbox')(function* (options: { readonly sandbox: ResolvedSandbox }) {
  const { sandbox } = options
  const fs = yield* FileSystem.FileSystem
  const { platform, arch } = yield* Host
  const mechanism = yield* Effect.cached(
    sandboxMechanism({
      fs,
      sandbox: sandbox.mode === 'off' ? resolveSandbox(sandbox.bwrap === undefined ? {} : { bwrap: sandbox.bwrap }) : sandbox,
      platform,
      arch,
    }),
  )
  const foldersOf = yield* ReadingShell.folders()
  /** The mechanism and the folders of one thread, or why its commands cannot run. */
  const open = (call: { readonly command: string; readonly threadId: string }) =>
    Effect.gen(function* () {
      const found = yield* mechanism
      const refused = found.refuse(call.command)
      if (Option.isSome(refused)) return yield* ReadingShell.unavailable(call.command, refused.value.message)
      const folders = yield* foldersOf(call.threadId).pipe(
        Effect.mapError(error => ReadingShell.unavailable(call.command, `its folder could not be made: ${error.message}`)),
      )

      return { folders, found }
    })

  return { mechanism, open }
})
type ReadingSandbox = Effect.Success<ReturnType<typeof readingSandbox>>

/** The shells `readingProgram` is written for: its lines at the start of a command are in the words of both. */
const programShells = new Set(['bash', 'zsh'])

/** `shell.readingProgram`: the program is written whole and moved into place, because a running session may be reading it. */
export const readingProgramContribution = Effect.fn('reading program contribution')(function* (reading: ReadingSandbox) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return contribute(shellReadingProgram).impl({
    name: 'reading-program',
    strength: 'default',
    run: ({ shell, threadId }) =>
      Effect.gen(function* () {
        const name = path.basename(shell)
        if (!path.isAbsolute(shell) || !programShells.has(name))
          return yield* ReadingShell.unavailable(shell, `${shell} is neither zsh nor bash, the shells it is written for`)
        const { folders, found } = yield* reading.open({ command: shell, threadId })
        const program = path.join(folders.thread, name)
        const text = readingProgram({
          prelude: ReadingShell.prelude(folders.temporary),
          cliFolder: folders.cli,
          sandboxed: yield* found.program({ shell, temporary: folders.temporary }),
        })
        const current = yield* fs.readFileString(program).pipe(Effect.orElseSucceed(() => ''))
        if (current !== text)
          yield* Effect.scoped(
            Effect.gen(function* () {
              const next = path.join(yield* fs.makeTempDirectoryScoped({ directory: folders.thread, prefix: 'next-' }), name)
              yield* fs.writeFileString(next, text)
              yield* fs.chmod(next, 0o700)
              yield* fs.rename(next, program)
            }),
          ).pipe(Effect.mapError(error => ReadingShell.unavailable(shell, `its program could not be written: ${error.message}`)))

        return { program, cliFolder: folders.cli }
      }),
  })
})

/**
 * The sandbox as two contributions on `shell.run`. A thread that only reads always runs its commands in the reading
 * sandbox, whatever `mode` says; every other call is wrapped only when `mode` is `enforce`. The mechanism is discovered
 * once, on the first call that needs it — bubblewrap on Linux, `sandbox-exec` on macOS — and a missing one refuses each
 * call instead of failing the plugin's setup, which would take the file and shell tools down with it.
 */
export const sandboxContributions = Effect.fn('sandbox contributions')(function* (options: {
  readonly resolve: Resolver
  readonly sandbox: ResolvedSandbox
  readonly reading: ReadingSandbox
}) {
  const sandbox = options.sandbox
  const enforced = sandbox.mode !== 'off'
  const fs = yield* FileSystem.FileSystem
  const { mechanism } = options.reading

  const reading = (call: { readonly command: string; readonly cwd?: string | undefined; readonly threadId: string }) =>
    Effect.gen(function* () {
      const { folders, found } = yield* options.reading.open(call)
      const resolved = yield* options.resolve(call.cwd ?? '.')
      const { temporary } = folders

      return yield* found.reading({ command: `${ReadingShell.prelude(temporary)}${call.command}`, resolved, temporary })
    })

  const prepare = contribute(shellRun).prepare({
    name: 'sandbox',
    band: 'policy',
    map: input =>
      Effect.gen(function* () {
        const threadId = yield* ReadingShell.heldThread
        if (threadId !== undefined) return withCommand(input, yield* reading({ command: input.command, cwd: input.cwd, threadId }))
        if (!enforced) return input
        const found = yield* mechanism
        const refused = found.refuse(input.command)
        if (Option.isSome(refused)) return yield* Effect.fail(refused.value)
        const resolved = yield* options.resolve(input.cwd ?? '.')
        for (const granted of sandbox.allowWrite) {
          const exists = yield* fs.exists(granted).pipe(Effect.orElseSucceed(() => false))
          if (!exists) return yield* Effect.fail(missingPath(input.command, granted))
        }

        return withCommand(input, yield* found.command({ command: input.command, resolved }))
      }),
  })
  /** What the call reports: the mechanism's reading of a stopped command, with its own next step. */
  const hint = contribute(shellRun).finalize({
    name: 'sandbox-hint',
    map: (output: ShellRunResult, input) =>
      Effect.gen(function* () {
        if (output._tag !== 'Completed' || output.exitCode === 0) return output
        if ((yield* ReadingShell.heldThread) !== undefined) return ReadingShell.report(output)

        return enforced ? yield* (yield* mechanism).report(output, input.command) : output
      }),
  })
  return [prepare, hint]
})
