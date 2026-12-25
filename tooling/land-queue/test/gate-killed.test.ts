import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/** What a gate the queue stops at its budget leaves behind, in a bash that sources `land-git.sh` and takes the real TERM. */
describe('gate the queue stopped', () => {
  stubParts('./gate-killed-stub.sh', {
    'keeps its steps and the output of its red tests, and frees the lock': { part: 'killed', checks: 13 },
  })
})
