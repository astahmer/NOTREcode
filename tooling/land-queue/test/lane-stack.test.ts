import { describe } from '@effect/vitest'
import { stubParts } from './stub-parts.ts'

/** The lander's half of a gate on top of the other lane's batch (`LAND_STACK_BASE`), with real git and stand-in steps. */
describe.concurrent('a gate on top of the other lane', () => {
  stubParts('./lane-stack-stub.sh', {
    'stands on the commit it was given and says so': { part: 'on', checks: 4 },
    'goes on main when that commit cannot carry it, and says why': { part: 'off', checks: 3 },
    'goes on main when it conflicts with the other batch': { part: 'clash', checks: 2 },
    'keeps the lockfile rules of a gate on main': { part: 'locks', checks: 2 },
    'a red is judged on main before any line is refused': { part: 'red', checks: 5 },
    'a red after the other batch was pushed is judged at once': { part: 'pushed', checks: 1 },
  })
})
