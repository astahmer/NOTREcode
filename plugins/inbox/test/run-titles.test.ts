import { assert, describe, it } from '@effect/vitest'
import { RunTitles } from '../src/run-titles.ts'

/** Dogfood 2026-12-04 #3: the notifications popover read `Run finished: agent.turn` under the thread's title. */
describe('a run notice title', () => {
  it('names an agent turn in words', () => {
    assert.deepStrictEqual(
      (['finished', 'failed', 'needsApproval'] as const).map(kind => RunTitles.of(kind, 'agent.turn')),
      ['Turn finished', 'Turn failed', 'Needs you'],
    )
  })

  it('says a turn held back for its project waits for you, not for an approval', () => {
    assert.strictEqual(RunTitles.held('agent.turn'), 'Turn waits for you')
    assert.strictEqual(RunTitles.held('fixture.approval'), 'Waits for you: fixture.approval')
  })

  it('keeps the kind of any other run, its only name', () => {
    assert.deepStrictEqual(
      (['finished', 'failed', 'needsApproval'] as const).map(kind => RunTitles.of(kind, 'fixture.approval')),
      ['Run finished: fixture.approval', 'Run failed: fixture.approval', 'Needs you: fixture.approval'],
    )
  })
})
