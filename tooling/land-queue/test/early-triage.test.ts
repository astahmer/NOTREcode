import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/**
 * `floor_triage` in `land-git.sh` sorts the floor's reds while the rest of the selection runs. Each case of the stub runs
 * the real `gates()` against a fake checkout whose rest waits for a file, so a lander that waits for the rest fails it.
 */
describe.concurrent('early triage', () => {
  stubParts('./early-triage-stub.sh', {
    'refuses on a confirmed new red without the rest': { part: '1', checks: 7 },
    "lets the rest run past main's red, and refuses its new red": { part: '2', checks: 2 },
    "lands main's red alone, the rest having run": { part: '3', checks: 1 },
    'lands a floor red that passes alone': { part: '4', checks: 2 },
    "does not stop the rest on one host's word": { part: '5', checks: 2 },
    "leaves a generated file's reader to the repair": { part: '6', checks: 2 },
    'ends the shards and names the red they had finished': { part: '7', checks: 4 },
    'ends itself when lint refuses the line anyway': { part: '8', checks: 2 },
  })
})
