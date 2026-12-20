import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type Ask, makePairwise } from '../src/pairwise.ts'

/** A judge turn that keeps what the judge was shown and picks submission 1. */
const recording = () => {
  const seen: Array<Parameters<Ask>[0]> = []
  const ask: Ask = request =>
    Effect.sync(() => {
      seen.push(request)

      return { text: '{"winner": "1", "reason": "follows the house format"}', costMicros: 0 }
    })
  return { ask, seen }
}

const submission = (reply: string) => ({ reply, files: { 'NOTES.md': reply }, truncated: false })

describe('the pairwise judge', () => {
  it.effect('reads the task rubric with the prompt, so a convention the prompt leaves unsaid still counts', () =>
    Effect.gen(function* () {
      const { ask, seen } = recording()
      const pairwise = yield* makePairwise({ ask, model: 'judge', account: undefined, budgetMicros: 1, price: { inputPerMillion: 0, outputPerMillion: 0 } })
      const pick = yield* pairwise.compare({
        prompt: 'Write the release note for 1.2.',
        requires: 'The title carries the release date as YYYY-MM-DD.',
        first: submission('# 1.2 (2026-12-01)'),
        second: submission('# 1.2'),
      })
      assert.strictEqual(pick.winner, '1')
      assert.include(seen[0]?.content, '## What the task requires\nThe title carries the release date as YYYY-MM-DD.')
      assert.isBelow(seen[0]?.content.indexOf('## What the task requires') ?? -1, seen[0]?.content.indexOf('## Submission 1') ?? -1)
      assert.include(seen[0]?.system, 'requirements are part of what it asked')

      yield* pairwise.compare({ prompt: 'Draft it.', requires: null, first: submission('a'), second: submission('b') })
      assert.notInclude(seen[1]?.content, 'What the task requires', 'a task with no rubric shows no empty section')
    }),
  )
})
