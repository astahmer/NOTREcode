import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Console, Duration, Effect, Option, Path, Stdio } from 'effect'

/**
 * `node tooling/fleet-lead/sweep-hosts.ts --host <ssh target>... [--checkout <path under the host's $HOME>]` — the
 * lead's periodic cleanup: one `sweep-remote.ts` pass on each host, run from that host's own main checkout (default
 * `fleet/wt/_lander-main`, which the lander keeps on main), so the host runs the versioned pass with no copy to deploy.
 * It replaces the unversioned fleetloop that ssh'd `~/fleet/bin/sweep-remote.sh` and `gc-remote.sh` (2026-12-20).
 * `gc-remote.sh`'s worktree removal is not carried over: retention-preview.ts records why "idle and on a remote branch"
 * is a suggestion, never an authorization.
 *
 * Prints `<host> ok` or `<host> FAILED <reason>` per host and exits 1 when any host failed, so a scheduler's log and
 * exit status show a broken pass instead of a quiet one.
 */

const sshTimeout = Duration.minutes(15)
const safeCheckout = /^[A-Za-z0-9._/-]+$/u

type Parsed = { readonly ok: true; readonly hosts: ReadonlyArray<string>; readonly checkout: string } | { readonly ok: false; readonly error: string }

const refuse = (error: string): Parsed => ({ ok: false, error })

export const parseArgs = (args: ReadonlyArray<string>): Parsed => {
  const hosts: Array<string> = []
  let checkout = 'fleet/wt/_lander-main'
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]
    const value = args[index + 1]
    if (value === undefined || value === '' || value.startsWith('-')) return refuse(`sweep-hosts: ${flag ?? ''} needs a value`)
    if (flag === '--host') hosts.push(value)
    else if (flag === '--checkout') checkout = value
    else return refuse(`sweep-hosts: unknown flag ${flag ?? ''}`)
  }
  if (hosts.length === 0) return refuse('sweep-hosts: usage: sweep-hosts.ts --host <ssh target>... [--checkout <path under $HOME>]')
  if (!safeCheckout.test(checkout) || checkout.split('/').includes('..')) return refuse(`sweep-hosts: --checkout ${checkout} is not a plain relative path`)
  return { ok: true, hosts, checkout }
}

export const remoteCommand = (checkout: string): string => `PATH="$HOME/.nix-profile/bin:$PATH" node "$HOME/${checkout}/tooling/fleet-lead/sweep-remote.ts"`

const lastLine = (text: string): string => text.trimEnd().split('\n').at(-1) ?? ''

const sweepHost = Effect.fn('sweep-hosts host')(function* (input: { readonly host: string; readonly checkout: string; readonly cwd: string }) {
  const captured = yield* captureProcessTail({
    command: 'ssh',
    args: ['-n', '-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', input.host, remoteCommand(input.checkout)],
    cwd: input.cwd,
    timeout: sshTimeout,
    maxBytes: 1024 * 1024,
  }).pipe(Effect.option)
  if (Option.isNone(captured)) return `${input.host} FAILED ssh did not finish`
  if (captured.value.exitCode !== 0) return `${input.host} FAILED exit ${String(captured.value.exitCode)}: ${lastLine(captured.value.stderr)}`

  return `${input.host} ok`
})

const program = Effect.gen(function* () {
  const parsed = parseArgs(yield* (yield* Stdio.Stdio).args)
  if (!parsed.ok) {
    process.exitCode = 2
    yield* Console.error(parsed.error)
    return
  }
  const cwd = (yield* Path.Path).resolve('.')
  const results = yield* Effect.forEach(parsed.hosts, host => sweepHost({ host, checkout: parsed.checkout, cwd }), { concurrency: 'unbounded' })
  for (const result of results) yield* Console.log(`${new Date().toISOString()} ${result}`)
  if (results.some(result => result.includes(' FAILED '))) process.exitCode = 1
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
