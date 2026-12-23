import type { KernelWatch } from '@notrecode/kernel/kernel-service'
import type { Effect } from 'effect'

/** The boot a runtime is about to compose, or composes again after its configuration changed. */
export interface BootScopeRequest {
  /** Every entry this boot can load. `distributed` is false for one the entry point brought or replaced itself. */
  readonly entries: ReadonlyArray<{ readonly id: string; readonly distributed: boolean; readonly requires: ReadonlyArray<string> }>
  /** The ids the configuration turns on, requirements included: what the boot composes when nothing narrows it. */
  readonly enabled: ReadonlySet<string>
  /** The ids the configuration turns on itself, by a switch or by settings a plugin loads for, not by default. */
  readonly asked: ReadonlySet<string>
}

export interface BootScope {
  /** Boot only these of the enabled entries, plus what they require. Undefined: every one. */
  readonly only: ReadonlyArray<string> | undefined
  readonly watch: KernelWatch
}

interface BootScopeSeam {
  choose: ((request: BootScopeRequest) => Effect.Effect<BootScope | undefined>) | undefined
}

/**
 * A seam for test runs. The repository's Vitest setup sets `choose` so a boot in a test composes only the built-ins that
 * test uses, and a call that reaches one left out fails the test (`test-boot.ts`); nothing in a product boot sets it.
 * This module imports types only, so setting the seam loads nothing.
 */
export const bootScope: BootScopeSeam = { choose: undefined }
