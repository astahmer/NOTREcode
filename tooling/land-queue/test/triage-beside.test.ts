import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/**
 * `triage` in `land-git.sh` reruns a red on main and alone at the same time. The stub's fake reruns wait for files the stub
 * writes, so a lander that runs one after the other fails it; the refusals it checks need both answers.
 */
describe.concurrent('triage-beside', () => {
  stubParts('./triage-beside-stub.sh', {
    'passes a red that passes alone, before main answers': { part: 'one', checks: 4 },
    'passes a red main has too, before the rerun alone answers': { part: 'main', checks: 2 },
    'refuses only after both answers': { part: 'refusal', checks: 2 },
    'takes one red from main and one from the rerun alone': { part: 'both', checks: 3 },
    "ends at the queue's deadline, and an install nobody needs starts no test": { part: 'end', checks: 2 },
    'reruns system files shortest first, and names the one the deadline cut': { part: 'system', checks: 4 },
    "refuses at the cap, and lets main's rerun go on": { part: 'cap', checks: 3 },
    'passes a red recorded on this main with no rerun': { part: 'known', checks: 2 },
    'shares the cap between the steps of one gate': { part: 'steps', checks: 1 },
  })
})
