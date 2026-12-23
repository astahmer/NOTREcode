import { Host } from '@notrecode/host'
import { Effect } from 'effect'
import { type Check, CheckFailure, Checks } from '../check.ts'
import { Commands } from '../command.ts'

/**
 * `plans/17-verification-debt.md` AS4 on an Intel Mac: `carrier-iroh` has no prebuilt binding for x64 Darwin, so the
 * plan's answer is the fallback — the path ladder uses LAN direct, then the installation relay, and nothing contacts n0.
 * An arm64 Mac never reaches that branch, so this check runs the same suite `assist` ships on an x64 Node under Rosetta
 * (`fnm exec --arch x64` over its own fnm directory, which holds the x64 build of the Node `.node-version` pins), where
 * `loadIroh` answers as it does on an Intel Mac:
 *
 * - `plugins/assist/test/session.test.ts` and `invite.test.ts`: the host guard and the invite flow end to end.
 * - `plugins/carrier-iroh/test/carrier.test.ts`: the binding probe, the `IrohUnavailable` report and the plugin entry that
 *   loads with no binding, whose carrier options all use `iroh.relays: []` so the run never reaches n0 or any relay.
 */

/** A finished vitest tail's counts. */
export interface TestCounts {
  readonly passed: number
  readonly failed: number
}

/** Counts and the arch a run reported. */
export interface RunVerdict {
  readonly ok: boolean
  readonly line: string
}

/** The counts parser and the comparator the check and its test share: fixture output in, verdict out. */
export class X64Fallback {
  /** Reads `Tests  27 passed (27)` / `Tests  25 passed | 2 failed (27)` from vitest's summary. */
  static counts(output: string): TestCounts | undefined {
    const line = /^\s*Tests\s+(.+)$/mu.exec(output)?.[1]
    if (line === undefined) return undefined
    const passed = /(\d+) passed/u.exec(line)?.[1]
    const failed = /(\d+) failed/u.exec(line)?.[1]
    if (passed === undefined && failed === undefined) return undefined
    return { passed: Number(passed ?? 0), failed: Number(failed ?? 0) }
  }

  /** What `node -p process.arch` answered: `x64` is the architecture the claim is about. */
  static archOf(output: string): string | undefined {
    const arch = output.trim()
    return arch === '' ? undefined : arch
  }

  /** Whether a run proved the Intel path: every listed test passed, and at least one ran. */
  static judge(counts: TestCounts): RunVerdict {
    return counts.failed === 0 && counts.passed > 0
      ? { ok: true, line: `${counts.passed} test(s) passed on the x64 Node` }
      : { ok: false, line: `${counts.failed} test(s) failed on the x64 Node, ${counts.passed} passed` }
  }
}

/** The files this check runs: the help session, the invite flow, and the carrier whose no-binding branch is the claim. */
const files = ['plugins/assist/test/session.test.ts', 'plugins/assist/test/invite.test.ts', 'plugins/carrier-iroh/test/carrier.test.ts']

export const assistX64Fallback: Check = {
  id: 'assist/x64-fallback',
  title: 'the help session, the invite flow and the iroh fallback run on an x64 Node under Rosetta, with no iroh binding and no relay',
  cost: 'machine',
  ledger: 'AS4',
  requires: {
    // Rosetta and `arch` are macOS, and an arm64 Linux host has the iroh binding, so it cannot prove the fallback.
    platforms: ['darwin'],
    binaries: ['fnm'],
    note: 'needs Rosetta (`softwareupdate --install-rosetta`): the run installs the x64 build of the `.node-version` Node through fnm, which downloads it (network)',
  },
  run: context =>
    Effect.gen(function* () {
      const arch = yield* Host
      if (arch.arch !== 'arm64') return Checks.skipped(`this host is not arm64 (${arch.arch}), so Rosetta is not what runs the x64 Node`)
      const home = context.env['HOME']
      if (home === undefined) return Checks.skipped('HOME is not set, so there is nowhere to keep the x64 Node fnm downloads')

      // Its own fnm directory: fnm keys installations by version only, so an arm64 Node of the same version (the one on
      // PATH here) shadows the x64 build, and `fnm exec --arch x64` would silently hand back arm64.
      const dir = `${home}/.notrecode-verify/fnm-x64`
      const fnm = ['--fnm-dir', dir]
      // `fnm install` with no version reads `.node-version`, so the x64 Node is the one the repository pins.
      const installed = yield* Commands.run({ command: 'fnm', args: ['install', '--arch', 'x64', ...fnm], cwd: context.repoRoot, timeoutMs: 300_000 })
      if (installed.exitCode !== 0)
        return Checks.skipped(`fnm could not install the x64 Node .node-version names into ${dir}: ${Checks.tail(installed.stdout, installed.stderr, 4)}`)

      const probed = yield* Commands.run({
        command: 'fnm',
        // `process.arch` is the child's, read by the child: no bare built-in import could name the architecture, and
        // this source reads no `process` global of its own (tooling/tree-rules/node-adapters.ts).
        args: ['exec', '--arch', 'x64', ...fnm, '--', 'node', '-p', 'process.arch'],
        cwd: context.repoRoot,
        timeoutMs: 60_000,
      })
      const reported = X64Fallback.archOf(probed.stdout)
      if (reported !== 'x64')
        return Checks.skipped(
          `fnm exec --arch x64 ran a Node that reports ${reported ?? 'nothing'}: install Rosetta, then retry; the x64 build lives in ${dir}`,
        )

      // `fnm exec` puts the x64 installation first on PATH, so the Node that runs vitest and the workers it forks are x64.
      const result = yield* Commands.run({
        command: 'fnm',
        args: ['exec', '--arch', 'x64', ...fnm, '--', 'node', 'node_modules/vitest/vitest.mjs', 'run', ...files],
        cwd: context.repoRoot,
        timeoutMs: 600_000,
      })
      const counts = X64Fallback.counts(`${result.stdout}\n${result.stderr}`)
      if (counts === undefined)
        return yield* new CheckFailure({
          message: 'the x64 run printed no vitest summary',
          hint: 'vitest loads the native bindings of rolldown and oxc, which `pnpm install` fetches for this Mac’s arm64 only: add `supportedArchitectures: {cpu: [current, x64]}` to pnpm-workspace.yaml and reinstall, so the suite can load under Rosetta.',
          evidence: Checks.tail(result.stdout, result.stderr, 20),
        })
      const verdict = X64Fallback.judge(counts)
      yield* Checks.requireThat(verdict.ok, verdict.line, Checks.tail(result.stdout, result.stderr, 20))

      return Checks.passed(
        `${verdict.line}: the help session, the invite flow and carrier-iroh's no-binding branch (relays off) all ran without reaching n0`,
        Checks.quote(result.stdout, 6),
      )
    }),
}
