import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/** What the system step leaves behind at its deadline, against the real gates(). The planner's part has its own file. */
describe.concurrent('the system step and its deferred list', () => {
  stubParts('./system-deadline-stub.sh', {
    'stops the rest of the plan at its deadline, keeps a red rest file a red, and names what it left out': {
      part: 'deadline core',
      checks: 25,
      timeoutMs: 240_000,
    },
  })
})
