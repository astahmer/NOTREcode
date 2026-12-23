import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/**
 * `unit_tests` in `land-git.sh` starts the floor (the tree guards and the line's own test files) beside the selection and
 * the other hosts' shards beside the floor. The stub's fake selector, shard and Vitest wait for each other, so a lander
 * that runs them one after the other fails it.
 */
describe.concurrent('floor-early', () => {
  stubParts('./floor-early-stub.sh', {
    'starts the floor beside the selection, and the shards beside the floor': { part: 'order', checks: 8 },
    'runs a likely-red file here once, and counts its red': { part: 'likely', checks: 3 },
    'refuses a red floor beside green shards or an empty selection': { part: 'red', checks: 2 },
    'refuses a red floor or a red rest without shards, a red file over the cap and a red shard': { part: 'red-rest', checks: 5 },
    "lets the selection and the cache plan read the whole record beside the floor's own": { part: 'record', checks: 3 },
    'runs every selected file once with the default LAND_RELATED and LAND_RED_BEFORE': { part: 'settings', checks: 4 },
  })
})
