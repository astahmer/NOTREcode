import { describe } from '@effect/vitest'
import { stubPart } from './stub-part.ts'

/** What the queue promises about processes: a client of its own that ends, waits or is followed by a stop or a time limit. One at a time. */
describe('the processes of a detached run', () => {
  stubPart('stop', 4)
  stubPart('cut', 1)
  stubPart('held', 1)
  stubPart('stands-in', 4)
  stubPart('caller-gone', 2)
  // Allow for repeated Node starts across process replacements and two complete waits in the terminal case.
  stubPart('light', 6, 60_000)
  stubPart('light-hosts', 2, 60_000)
  stubPart('light-preflight', 2, 60_000)
  stubPart('light-handover', 1, 60_000)
  stubPart('light-several', 1, 60_000)
  stubPart('light-note', 1, 60_000)
})
