import { describe, it } from '@effect/vitest'
import { expectFrozen } from './frozen-guard.ts'

describe('plugin views are Effect UI islands (G5)', () => {
  // reason: reads the tree, which a loaded landing host slows further
  it.effect('G5: no hand-written html or js under a ui folder beyond the frozen list', () => expectFrozen('no-raw-ui'), 60_000)
})
