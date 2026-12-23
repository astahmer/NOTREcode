import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/**
 * A batch of stacked lines (`land-git.sh` `stage`): a line that contains one staged before it adds only its own commits.
 * Real git repositories and a commit graph per part.
 */
describe.concurrent('land-git stage', () => {
  stubParts('./stacked-batch-stub.sh', {
    'takes a linear stack as one batch, each commit once': { part: 'stack', checks: 6 },
    'stages a line between two of a stack, and one already contained': { part: 'between', checks: 2 },
    'still splits lines that conflict': { part: 'clash', checks: 2 },
    'keeps the stack one batch after main moved': { part: 'moved', checks: 1 },
  })
})
