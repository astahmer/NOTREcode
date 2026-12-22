import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { goalCard } from '../src/ui-metadata.ts'

/**
 * The thread's running goal as a card beside it (owner, 2026-12-18): what it is trying to do, how far its rounds got,
 * and why it stopped when it did. A profile that ships goals off never meets an empty card, and a thread with no goal
 * never sees one at all.
 */

const running = {
  goal: {
    id: 'goal-1',
    threadId: 'th-1',
    objective: 'Ship the panel review',
    phase: 'active',
    revision: 3,
    rounds: 4,
    maxRounds: 20,
    idleRounds: 0,
    blockReports: 0,
    reason: null,
    evidence: null,
    triggerId: 'trg_1',
    budgetId: null,
    owner: 'alice',
    createdBy: 'alice',
    createdAt: 0,
    updatedAt: 0,
  },
  events: [],
}

describe('the Goal card', () => {
  it('answers the thread it sits beside, and only while that thread has a goal', () => {
    assert.strictEqual(goalCard.query.operation, 'goals.get')
    assert.deepStrictEqual(goalCard.query.input, { threadId: '{threadId}' })
    assert.strictEqual(goalCard.query.watch, 'goals.watch')
    assert.strictEqual(goalCard.strip, false)
    assert.deepStrictEqual(goalCard.has, { field: 'goal' })
    assert.isNull(ContextCards.view({ card: goalCard, answer: { goal: null, events: [] }, threadId: 'th-1', now: 0 }))
  })

  it('folds on its rounds and phase, and names the objective under them', () => {
    const view = ContextCards.view({ card: goalCard, answer: running, threadId: 'th-1', now: 0 })
    assert.strictEqual(view?.summary, '4/20 rounds · active')
    assert.deepStrictEqual(
      view?.facts.map(fact => [fact.label, fact.value]),
      [
        ['Objective', 'Ship the panel review'],
        ['Rounds', '4 of 20'],
      ],
    )
  })

  it('needs the person when the goal is paused or blocked, and says why', () => {
    const blocked = { ...running, goal: { ...running.goal, phase: 'blocked', reason: { code: 'reported', message: 'the tests fail on main' } } }
    const view = ContextCards.view({ card: goalCard, answer: blocked, threadId: 'th-1', now: 0 })
    assert.strictEqual(view?.needs, 'blocked')
    assert.deepStrictEqual(
      view?.facts.map(fact => [fact.label, fact.value]),
      [
        ['Objective', 'Ship the panel review'],
        ['Rounds', '4 of 20'],
        ['Why it stopped', 'reported: the tests fail on main'],
      ],
    )
  })
})
