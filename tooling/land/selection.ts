/**
 * What a land runs on the machine it runs on. The system and acceptance suites spawn real CLIs, real jj repositories and
 * a browser, so running them by default turns every commit into a load test of whatever laptop the lead happened to use
 * (on 2026-11-27 a full local run exhausted the file descriptors of one). They belong on the configured remote workers
 * or in CI; this machine runs the fast half unless the lead says `--local-heavy` out loud.
 */

/** Where the heavy suites run: here on request, on the configured remote workers, or in CI. */
export type HeavyTarget = 'local' | 'remote' | 'ci'

export interface LandSelection {
  /** The vitest projects the batch and `vitest related` run on this machine. */
  readonly projects: ReadonlyArray<string>
  /** The tests that run whatever the stack touched. */
  readonly alwaysRun: ReadonlyArray<string>
  readonly heavy: HeavyTarget
  /** What the lead is told about the suites this land did not run here. Empty when it ran them. */
  readonly notice: string
}

/** Tests that must pass for any change: `docs-current` needs the system suite, so it rides with the heavy half. */
const unitAlwaysRun = ['tooling/tree-rules/test/tree-rules.test.ts'] as const
const systemAlwaysRun = ['docs/test/docs-current.system.test.ts'] as const

export const heavyTargetOf = (input: { readonly localHeavy: boolean; readonly workersConfigured: boolean }): HeavyTarget => {
  if (input.localHeavy) return 'local'
  return input.workersConfigured ? 'remote' : 'ci'
}

const noticeOf = (heavy: HeavyTarget) => {
  if (heavy === 'local') return ''
  if (heavy === 'remote')
    return 'land: system does not run here; the system files this stack changes run on the configured remote workers in the remote-system gate.'
  return (
    'land: system and acceptance do not run here. CI covers them (the unit shards of this commit pass here); ' +
    'configure remote workers (verification/README.md) to have the land run system on them, or pass --local-heavy ' +
    'to run it on this machine.'
  )
}

export const planSelection = (input: { readonly localHeavy: boolean; readonly workersConfigured: boolean }): LandSelection => {
  const heavy = heavyTargetOf(input)
  if (heavy === 'local') return { projects: ['unit', 'system'], alwaysRun: [...unitAlwaysRun, ...systemAlwaysRun], heavy, notice: noticeOf(heavy) }
  return { projects: ['unit'], alwaysRun: [...unitAlwaysRun], heavy, notice: noticeOf(heavy) }
}

/** Printed before a `--local-heavy` land starts, so an oversubscribed host is a decision and not a surprise. */
export const localHeavyWarning =
  'land: --local-heavy runs the system suite on this machine: it spawns real CLIs, real jj repositories and a browser ' +
  'and can saturate the host for the whole land. Without the flag the system suite goes to the remote workers, or to CI.'
