import { assert, describe, it } from '@effect/vitest'
import { fullRunChoice } from '../main.ts'

/**
 * A full selection used to spawn `vitest run --project unit` with no file filter on the machine that hosts the agent
 * threads. `fullRunChoice` decides what happens instead: the whole project only with the local opt-in, a refusal beside
 * a fleet, and the touched and nearest files otherwise. The decision is a pure function, so it is tested as one; no
 * child process is faked here (AGENTS.md Toolchain 6 allows that only for git, jj, the shell and Node).
 */

describe('test-select full selection', () => {
  it('runs the whole unit project only when the local opt-in is on', () => {
    assert.strictEqual(fullRunChoice({ allowed: true, fleet: false }), 'whole')
    assert.strictEqual(fullRunChoice({ allowed: true, fleet: true }), 'whole')
  })

  it('refuses beside a fleet and narrows to the touched files without one', () => {
    assert.strictEqual(fullRunChoice({ allowed: false, fleet: true }), 'refuse')
    assert.strictEqual(fullRunChoice({ allowed: false, fleet: false }), 'narrow')
  })
})
