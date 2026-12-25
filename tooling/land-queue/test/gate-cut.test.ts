import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/** What a gate reads of the tests its deadline cut: `gates()` on a fake checkout, cache, shard run and vitest. */
describe.concurrent('a gate cut by its deadline', () => {
  stubParts('./gate-floor-stub.sh', {
    'refuses a red one file had finished with, and names the file that did not finish': { part: 'late', checks: 3 },
    'refuses a red in the shard round still running, and lands a cut round without one': { part: 'round', checks: 3 },
    'refuses a red in the cache run still running': { part: 'cache', checks: 2 },
    'gives the direct tests more time than the rest, and names the ones that did not run': { part: 'direct', checks: 2 },
    'cuts a rest whose direct tests all ended': { part: 'direct-ended', checks: 1 },
    'lets a rest whose files all ended store its passes, for a short time': { part: 'storing', checks: 3 },
    'gives no such time to a rest still running, nor past the limit of the queue': { part: 'storing-cut', checks: 2 },
  })
})
