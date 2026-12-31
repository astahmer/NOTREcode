import { Effect, FileSystem, Option, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Seatbelt profile allowing everything but sockets the process opens itself (IP and Unix, DNS included). Pipes it
 * inherits keep working, so a child still talks to its parent over stdio.
 */
export const denyNetworkProfile = '(version 1)(allow default)(deny network*)'

/** Absolute paths only: a PATH lookup could pick a look-alike, and Nix PATH execs stall on some machines. */
const unshareCandidates = ['/usr/bin/unshare', '/bin/unshare', '/run/current-system/sw/bin/unshare']

/**
 * What names the Linux wrapper's binary in a prefix: `unshare`, never its path. It can exist in every candidate
 * directory and still be refused where user namespaces are restricted, which is why resolving it probes it.
 */
export const unshareName = 'unshare'

const candidatesFor = (platform: string): ReadonlyArray<ReadonlyArray<string>> => {
  if (platform === 'darwin') return [['/usr/bin/sandbox-exec', '-p', denyNetworkProfile]]
  // A new user namespace (so no privilege is needed) with a new network namespace: only a downed loopback inside.
  if (platform === 'linux') return unshareCandidates.map(binary => [binary, '--user', '--map-root-user', '--net'])
  return []
}

/**
 * A network-deny wrapper that is on this host and still cannot run: the binary exists, and the kernel refuses the
 * namespace it asks for, so a child started under it dies before the plugin's first line. `reason` quotes what the
 * wrapper said; `hint` names the two ways to let it run, so a refusal is never a dead end.
 */
export class NetworkSandboxRefused extends Schema.TaggedError<NetworkSandboxRefused>()('NetworkSandboxRefused', {
  reason: Schema.String,
  hint: Schema.String,
}) {}

/** The two ways a host lets the wrapper run, in the user's words: the sysctl, or an AppArmor profile that grants it. */
const restrictedHint = (binary: string) =>
  `This machine restricts unprivileged user namespaces (Ubuntu 23.10 and later ship kernel.apparmor_restrict_unprivileged_userns=1). ` +
  `Either let them in system-wide: \`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\`, kept across boots by a file in /etc/sysctl.d; ` +
  `or give ${binary} an AppArmor profile that grants userns (/etc/apparmor.d/${binary.replaceAll('/', '.')} with \`userns,\` in its rules, then \`sudo apparmor_parser -r\` on it). ` +
  `To keep isolating plugins meanwhile: grant them the network (notre plugins enable <id> --grant net), run them in-process instead (notre plugins enable <id> --grant trusted), point plugins.isolationNetwork.denyWrapper at a prefix that denies the network another way, or set plugins.isolationNetwork.allowUnenforced to true to run them with the network anyway.`

/**
 * Verdicts already reached, keyed by prefix, `None` meaning the wrapper ran: the probe starts a process, so a host that
 * resolves twice pays once whether or not it was refused. A wrapper that runs is the common case, and the plugins this
 * resolves for spawn children all day: it must not pay a probe of its own each time.
 */
const verdicts = new Map<string, Option.Option<NetworkSandboxRefused>>()

/** Does nothing and exits 0. An absolute path every Linux has, NixOS too: a bare `true` is not found where PATH is empty. */
const probeCommand = ['/bin/sh', '-c', ':']

export const refusedWrapper = (binary: string, symptom: string) =>
  new NetworkSandboxRefused({
    reason: `${binary} exists on this machine and cannot create a user namespace here: ${symptom}`,
    hint: restrictedHint(binary),
  })

const saidSo = (stderr: string) => {
  const written = stderr.trim()
  if (written === '') return ''
  const [first] = written.split('\n')
  return ` (it said: ${first ?? written})`
}

/**
 * Runs the prefix on `probeCommand` once per process: a wrapper that runs exits 0, and anything else (a non-zero exit, a
 * missing binary, a hang) is a `NetworkSandboxRefused`, cached instead of handed to a child. Where unprivileged user
 * namespaces are restricted the binary is there and every child dies at once, which is the failure this refuses.
 * Nothing sleeps here but a probe: the fast path is a map lookup.
 */
export const probeNetworkWrapper = Effect.fn('network-deny probe')(function* (prefix: ReadonlyArray<string>) {
  const key = prefix.join(' ')
  const known = verdicts.get(key)
  if (known !== undefined) return known
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
  const [program, ...rest] = prefix
  // No spawner (a host that never runs children) means nothing to probe: the caller's existence check stands.
  if (Option.isNone(spawner) || program === undefined) return Option.none<NetworkSandboxRefused>()
  const attempt = Effect.scoped(
    Effect.flatMap(spawner.value.spawn(ChildProcess.make(program, [...rest, ...probeCommand], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })), child =>
      Effect.all([child.exitCode, Stream.mkString(Stream.decodeText(child.stderr))], { concurrency: 'unbounded' }),
    ),
  )
  const ran = yield* Effect.timeoutOption(Effect.option(attempt), '5 seconds')

  const refusal = Option.match(ran, {
    onNone: () => refusedWrapper(program, 'the probe did not finish within 5 seconds'),
    onSome: Option.match({
      onNone: () => refusedWrapper(program, 'the probe could not start a process'),
      onSome: ([code, stderr]) =>
        Number(code) === 0 ? undefined : refusedWrapper(program, `\`${key} ${probeCommand.join(' ')}\` exited ${Number(code)}${saidSo(stderr)}`),
    }),
  })
  const verdict = refusal === undefined ? Option.none<NetworkSandboxRefused>() : Option.some(refusal)
  verdicts.set(key, verdict)
  return verdict
})

/**
 * The command prefix that runs a child with no network on this platform: `sandbox-exec` on macOS, `unshare` on Linux,
 * the first whose binary exists and, on Linux, whose namespace this host allows (`probeNetworkWrapper`). None on other
 * platforms, when the binary is missing, or when it is there and refused: all three are "no wrapper here", and a
 * caller that runs children then fails closed instead of starting a child that dies. It is all-or-nothing: neither tool
 * can allow a list of host names (Seatbelt filters by IP and port, a network namespace has no route out).
 */
export const resolveNetworkWrapper = Effect.fn('network-deny wrapper resolve')(function* (
  platform: string,
  /** The prefixes to try, by default this platform's; a test points one at a fake binary. */
  candidates: ReadonlyArray<ReadonlyArray<string>> = candidatesFor(platform),
) {
  const fs = yield* FileSystem.FileSystem
  let firstRefusal: NetworkSandboxRefused | undefined
  for (const prefix of candidates) {
    const [binary] = prefix
    if (binary === undefined || !(yield* fs.exists(binary).pipe(Effect.orElseSucceed(() => false)))) continue
    // Existing is not working: Linux's `unshare --user` ships everywhere and is refused where user namespaces are
    // restricted, so the prefix is probed before it is trusted. macOS's `sandbox-exec` needs no namespace.
    if (platform === 'linux') {
      const refusal = yield* probeNetworkWrapper(prefix)
      if (Option.isSome(refusal)) {
        firstRefusal ??= refusal.value
        continue
      }
    }
    return { _tag: 'Wrapped' as const, prefix }
  }

  return firstRefusal === undefined ? { _tag: 'None' as const } : { _tag: 'Refused' as const, refusal: firstRefusal }
})

export const denyNetworkWrapper = (platform: string, candidates?: ReadonlyArray<ReadonlyArray<string>>) =>
  Effect.map(resolveNetworkWrapper(platform, candidates), resolved =>
    resolved._tag === 'Wrapped' ? Option.some(resolved.prefix) : Option.none<ReadonlyArray<string>>(),
  )
