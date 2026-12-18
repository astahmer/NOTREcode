import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { Schema } from 'effect'
import { type BranchMapCounts, branchMapCounts } from '../src/contracts.ts'
import { branchMapCard } from '../src/ui-metadata.ts'

/**
 * The context column's Branch map card (council 95e4845b), drawn from a `branchMap.counts` answer encoded with the
 * operation's own output Schema, so a field the card names that the answer lost fails here.
 */
const answer = (counts: Omit<BranchMapCounts, 'root' | 'readAt'>) =>
  Schema.decodeUnknownSync(Schema.Json)(Schema.encodeSync(branchMapCounts.output)({ root: '/repo', readAt: 0, ...counts }))

const openMap = { command: 'page.panel.open', input: { kind: 'branch-map', params: { threadId: 't1' } } }

describe('the Branch map card', () => {
  it('says how many branches are live and parked, lists only the states that hold one, and each count opens the map', () => {
    const card = ContextCards.view({
      now: 0,
      card: branchMapCard,
      answer: answer({ question: 2, conflict: 0, landing: 1, working: 4, live: 7, parked: 151 }),
      threadId: 't1',
    })
    assert.strictEqual(card?.summary, '7 live · 151 parked')
    assert.deepStrictEqual(
      card?.facts.map(fact => [fact.label, fact.value]),
      [
        ['Waiting on you', '2'],
        ['Landing', '1'],
        ['Working', '4'],
        ['Parked', '151'],
      ],
    )
    assert.deepStrictEqual(card?.facts[0]?.open, openMap)
    assert.deepStrictEqual(
      card?.actions.map(action => [action.title, action.command, action.input]),
      [['Branch map', openMap.command, openMap.input]],
    )
  })

  it('still shows the map’s entry with no branch off main', () => {
    const card = ContextCards.view({
      now: 0,
      card: branchMapCard,
      answer: answer({ question: 0, conflict: 0, landing: 0, working: 0, live: 0, parked: 0 }),
      threadId: 't1',
    })
    assert.strictEqual(card?.summary, '0 live · 0 parked')
    assert.deepStrictEqual(card?.facts, [])
  })
})
