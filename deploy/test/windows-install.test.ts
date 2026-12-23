import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Schema, Scope, Stream } from 'effect'
import { ChildProcess } from 'effect/process'

/**
 * `deploy/install/windows.ps1` through its own plan: PowerShell is started for real and asked for `-DryRun`, which prints
 * every step and changes nothing. That is the only part of the script a machine that is not Windows can exercise, and the
 * part a person reads before pasting the one-liner on the machine that is.
 *
 * PowerShell comes from `pwsh`, or from Nix (`nixpkgs#powershell`) on a checkout that has no PowerShell yet: Nix is asked
 * once for the store path, and every case starts that binary directly instead of evaluating nixpkgs again.
 */

/** The checkout the test runs in: `deploy/install/windows.ps1` beside the test's own package. */
const repoRoot = `${import.meta.dirname}/../..`

const script = `${repoRoot}/deploy/install/windows.ps1`

class NoPowerShell extends Schema.TaggedError<NoPowerShell>()('NoPowerShell', { message: Schema.String }) {}

/** The `pwsh` to start. */
interface Runner {
  readonly command: string
}

/** The `pwsh` Nix has in its store, fetched there when it is not. */
const nixPowerShell = Effect.scoped(
  Effect.gen(function* () {
    const child = yield* ChildProcess.make('nix', ['build', '--no-link', '--print-out-paths', 'nixpkgs#powershell'], { stdin: 'ignore', stderr: 'ignore' })
    const [exitCode, stdout] = yield* Effect.all([child.exitCode, Stream.mkString(Stream.decodeText(child.stdout))], { concurrency: 'unbounded' })
    const store = stdout.trim()
    if (Number(exitCode) !== 0 || store === '') return yield* new NoPowerShell({ message: 'nix could not provide nixpkgs#powershell' })

    return `${store}/bin/pwsh`
  }),
)

interface Ran {
  readonly exitCode: number
  readonly output: string
}

/** One PowerShell process: `pwsh -NoProfile -File <script> <args>`, its exit code and everything it wrote. */
const run = (options: { readonly runner: Runner; readonly args: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* ChildProcess.make(options.runner.command, ['-NoProfile', '-NonInteractive', '-File', script, ...options.args], {
        cwd: repoRoot,
        stdin: 'ignore',
        ...(options.env === undefined ? {} : { env: options.env, extendEnv: true }),
      })
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [child.exitCode, Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))],
        { concurrency: 'unbounded' },
      )

      return { exitCode: Number(exitCode), output: `${stdout}${stderr}` } satisfies Ran
    }),
  )

/**
 * `pwsh` when this machine has one, else the same binary out of Nix: a checkout without PowerShell still runs the plan,
 * which is why this file is not gated on an install nobody performs before `pnpm test`.
 */
const probe = Effect.gen(function* () {
  for (const command of [Effect.succeed('pwsh'), nixPowerShell]) {
    const runner = yield* Effect.option(Effect.map(command, (found): Runner => ({ command: found })))
    if (runner._tag === 'None') continue
    const answered = yield* Effect.option(run({ runner: runner.value, args: ['-Help'] }))
    if (answered._tag === 'Some' && answered.value.exitCode === 0) return runner.value
  }

  return yield* new NoPowerShell({
    message: 'no PowerShell to run deploy/install/windows.ps1: install `pwsh`, or Nix with `nix run nixpkgs#powershell -- -NoProfile -Command`',
  })
})

/**
 * The runner, probed once when the file loads: a machine with no `pwsh` and no working Nix cannot print this plan at all,
 * so its cases are reported as skipped with the reason instead of red for a tool nobody promised there.
 */
const found: Runner | undefined = await Effect.runPromise(
  probe.pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.orElseSucceed((): Runner | undefined => undefined),
  ),
)

/** The runner the cases use; the `skipIf` below is what makes the impossible branch unreachable in a run. */
const powerShell = (): Effect.Effect<Runner, NoPowerShell> =>
  found === undefined
    ? Effect.fail(new NoPowerShell({ message: 'no PowerShell: `pwsh` or Nix (`nix run nixpkgs#powershell`) runs this plan' }))
    : Effect.succeed(found)

/** `step 1/12 authorized-key: …` as `['authorized-key', '…']`, in the order the plan prints them. */
const stepsOf = (output: string): ReadonlyArray<readonly [string, string]> =>
  output.split('\n').flatMap(line => {
    const match = /^step \d+\/\d+ ([a-z0-9-]+): (.+)$/u.exec(line.trim())
    if (match === null) return []
    return [[match[1] ?? '', match[2] ?? ''] as const]
  })

const detailOf = (steps: ReadonlyArray<readonly [string, string]>, name: string) => steps.find(([step]) => step === name)?.[1] ?? ''

const namesOf = (steps: ReadonlyArray<readonly [string, string]>) => steps.map(([name]) => name)

/** The steps every run prints, in order: what a machine needs before `notre` answers inside WSL. */
const fullPlan = [
  'windows-build',
  'elevation',
  'wsl-feature',
  'vm-feature',
  'wsl-update',
  'distro',
  'sshd-capability',
  'sshd-service',
  'sshd-firewall',
  'authorized-key',
  'notrecode',
  'reboot',
]

describe.skipIf(found === undefined)('the Windows one-line setup', () => {
  // NodeServices is what the test provides; each case starts a few PowerShell processes (~0.4 s
  // each), and the plan is a dozen printed lines.
  type TestServices = Layer.Success<typeof NodeServices.layer> | Scope.Scope

  const live = (name: string, test: (runner: Runner) => Effect.Effect<void, unknown, TestServices>) =>
    it.live(
      name,
      () =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            assert.isTrue(yield* fs.exists(script), 'deploy/install/windows.ps1 exists: the plan is what this file reads')
          })
          const runner = yield* powerShell()
          yield* test(runner)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
      // A few PowerShell starts, on a host that may be busy.
      60_000,
    )

  live('prints every step of the plan, in the order a machine needs them', runner =>
    Effect.gen(function* () {
      const plan = yield* run({ runner, args: ['-DryRun'] })
      assert.strictEqual(plan.exitCode, 0, plan.output)
      const steps = stepsOf(plan.output)
      assert.deepStrictEqual(namesOf(steps), fullPlan)
      assert.include(plan.output, 'dry run', 'the first line says nothing runs')
      assert.include(detailOf(steps, 'wsl-feature'), 'dism /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux')
      assert.include(detailOf(steps, 'sshd-firewall'), 'New-NetFirewallRule', 'the port 22 rule the SSH server needs')
      assert.include(detailOf(steps, 'notrecode'), 'cli/install.sh', 'the installer runs inside WSL, the same one-line sh script')
      assert.include(detailOf(steps, 'notrecode'), 'wsl', 'and it runs there, not on Windows')
    }),
  )

  live('says where the authorized key comes from, and never prints the key', runner =>
    Effect.gen(function* () {
      /** A real `ssh-ed25519` public key: public by definition, and the one thing this script must not echo. */
      const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN7Hs0V0Yzq3I2P2nQ1Yy0Yl0zE0Q8u1bW7Q9c3n0abc someone@laptop'

      const [bare, pasted, code] = yield* Effect.all(
        [run({ runner, args: ['-DryRun'] }), run({ runner, args: ['-DryRun', '-Key', key] }), run({ runner, args: ['-DryRun', '-Key', 'k7m2qd'] })],
        { concurrency: 'unbounded' },
      )
      const withoutKey = stepsOf(bare.output)
      assert.include(detailOf(withoutKey, 'authorized-key'), 'no key', 'with no -Key the step says password logins are what is left')

      assert.strictEqual(pasted.exitCode, 0, pasted.output)
      assert.include(detailOf(stepsOf(pasted.output), 'authorized-key'), 'ssh-ed25519 key passed to -Key')
      assert.notInclude(pasted.output, 'AAAAC3NzaC1lZDI1NTE5', 'the key itself is never printed, in a plan or a log')

      assert.strictEqual(code.exitCode, 0, code.output)
      assert.include(
        detailOf(stepsOf(code.output), 'authorized-key'),
        'resolves the short code k7m2qd at https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev/windows/keys/k7m2qd.pub',
      )
    }),
  )

  live('points the installer inside WSL at the same release mirror the script was read from', runner =>
    Effect.gen(function* () {
      const mirror = 'https://mirror.example.test/notre'
      const plan = yield* run({ runner, args: ['-DryRun'], env: { NOTRECODE_RELEASE_BASE_URL: mirror } })
      assert.strictEqual(plan.exitCode, 0, plan.output)
      const detail = detailOf(stepsOf(plan.output), 'notrecode')
      assert.include(detail, `${mirror}/cli/install.sh`, 'the installer script comes from the mirror')
      assert.include(detail, `NOTRE_RELEASE_BASE_URL='${mirror}'`, 'and so do the binaries it downloads')
    }),
  )

  live('leaves out the SSH server and the NOTREcode install when they are switched off', runner =>
    Effect.gen(function* () {
      const plan = yield* run({ runner, args: ['-DryRun', '-NoSshd', '-NoNotrecode'] })
      assert.strictEqual(plan.exitCode, 0, plan.output)
      const names = namesOf(stepsOf(plan.output))
      assert.deepStrictEqual(
        names,
        fullPlan.filter(name => !name.startsWith('sshd-') && name !== 'authorized-key' && name !== 'notrecode'),
      )
    }),
  )

  live('prints its options, and refuses to change a machine that is not Windows without -DryRun', runner =>
    Effect.gen(function* () {
      const help = yield* run({ runner, args: ['-Help'] })
      assert.strictEqual(help.exitCode, 0, help.output)
      assert.include(help.output, '-DryRun')
      assert.include(help.output, '-Key')

      const real = yield* run({ runner, args: [] })
      assert.notStrictEqual(real.exitCode, 0, 'a real run on a machine that is not Windows is refused')
      assert.include(real.output, '-DryRun', 'and the refusal names the mode that answers instead')
    }),
  )
})
