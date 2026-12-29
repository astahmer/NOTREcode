import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/**
 * What the planner leaves for the run after the push: the floor, the wall, the per-file cap and the list a repeat keeps,
 * against the real gates(). Split from the deadline's cases so one file's whole gate runs fit a run's own limit.
 */
describe.concurrent('the system plan and its deferred list', () => {
  stubParts('./system-deadline-stub.sh', {
    'plans the floor within the wall, names what it leaves out and queues the list a repeat keeps': {
      part: 'plan',
      checks: 29,
      timeoutMs: 240_000,
    },
  })
})
