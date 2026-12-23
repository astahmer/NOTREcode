import { describe } from '@effect/vitest'
import { stubPart } from './stub-part.ts'

/** What the queue promises about processes: a client of its own that ends, waits or is followed by a stop or a time limit. One at a time. */
describe('the processes of a detached run', () => {
  stubPart('stop', 5)
  stubPart('held', 1)
})
