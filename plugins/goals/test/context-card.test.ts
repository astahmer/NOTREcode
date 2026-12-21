import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { Schema } from 'effect'
import { goalsGet } from '../src/contracts.ts'
import { goalCard } from '../src/ui-metadata.ts'

/**
 * The context column's Goal card, drawn from a `goals.get` answer encoded with the operation's own output Schema, so a
 * field the card names that the answer lost fails here.
 */
const answer = (reason: { readonly code: 'cancelled'; readonly message: string } | null) =>
  Schema.decodeUnknownSync(Schema.Json)(
    Schema.encodeSync(goalsGet.output)({
      goal: {
        id: 'g1',
        threadId: 't1',
        objective: 'Ship the queue',
        phase: reason === null ? 'active' : 'paused',
        revision: 1,
        rounds: 2,
        maxRounds: 30,
        idleRounds: 0,
        blockReports: 0,
        reason,
        evidence: null,
        triggerId: 'trg1',
        budgetId: null,
        owner: 'human:local',
        createdBy: 'human:local',
        createdAt: 1,
        updatedAt: 2,
      },
      events: [],
    }),
  )

const view = (reason: { readonly code: 'cancelled'; readonly message: string } | null) =>
  ContextCards.view({ now: 0, card: goalCard, answer: answer(reason), threadId: 't1' })

describe('the Goal card', () => {
  it('folds to its rounds and phase while the goal runs', () => {
    const card = view(null)
    assert.strictEqual(card?.summary, '2/30 rounds · active')
    assert.isNull(card?.needs)
  })

  it('says why a stopped goal needs the person, in words, not the card title', () => {
    const card = view({ code: 'cancelled', message: 'turn t9 was cancelled' })
    assert.strictEqual(card?.needs, 'paused')
    assert.deepStrictEqual(
      card?.facts.map(fact => [fact.label, fact.value]),
      [
        ['Objective', 'Ship the queue'],
        ['Rounds', '2 of 30'],
        ['Why it stopped', 'cancelled: turn t9 was cancelled'],
      ],
    )
  })
})
