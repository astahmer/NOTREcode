import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/** What a gate says about a unit run that did not end as planned: `gates()` on a fake checkout, cache and vitest. */
describe.concurrent('unit run of a gate', () => {
  stubParts('./unit-cut-stub.sh', {
    'refuses a run its budget cut off, and gives the plain rerun only what is left': { part: 'budget', checks: 5 },
    'names a file red then green as flaky, and refuses one red twice': { part: 'flaky', checks: 4 },
    'leads the verdict with the shard helpers it lost, landed or refused': { part: 'lost', checks: 3 },
    'counts the files that keep no pass because nothing records what they read': { part: 'unseen', checks: 2 },
    "keeps a cut-off step's triage under its cap": { part: 'triage', checks: 4 },
  })
})
