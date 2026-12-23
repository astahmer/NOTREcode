import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/**
 * The repair of generated files (`land-git.sh` `derived_fix`): what it commits is typechecked again, and a refusal after it
 * records no repaired step as green. Real gates over a fake checkout.
 */
describe.concurrent('land-git derived_fix', () => {
  stubParts('./derived-preflight-stub.sh', {
    'repairs and commits what a generator owns, and typechecks the code again': { part: 'repair', checks: 5 },
    'refuses a regenerated file that does not typecheck': { part: 'types', checks: 3 },
    'typechecks once when only a json file was stale': { part: 'json', checks: 1 },
    'refuses a map cell a person must fill': { part: 'map', checks: 2 },
    'leaves a red no generator owns, with no commit': { part: 'types-red', checks: 3 },
    'reruns the reader of a repaired file': { part: 'reader', checks: 2 },
    'refuses a test red no generator explains': { part: 'test-red', checks: 2 },
    'repairs beside a flake the rerun excuses': { part: 'flake', checks: 1 },
    'knows which reds a generator owns': { part: 'owned', checks: 4 },
  })
})
