import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/** `host_death` in `land-git.sh`: whether the host killed a red step is asked once, and again when that step has run again or the question got no answer. */
describe.concurrent('host-death', () => {
  stubParts('./host-death-stub.sh', {
    'asks once per run of a step, and anew after a retry or the typecheck of a repaired tree': { part: 'all', checks: 9 },
  })
})
