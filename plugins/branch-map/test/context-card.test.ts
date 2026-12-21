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
  it('says how many branches are live and parked, gives each state that holds one a row with its mark and count, and each row opens the map', () => {
    const card = ContextCards.view({
      now: 0,
      card: branchMapCard,
      answer: answer({
        question: 2,
        conflict: 1,
        landing: 1,
        working: 4,
        live: 8,
        parked: 151,
        states: [
          { label: 'Waiting on you', mark: 'waiting', branches: 2 },
          { label: 'Conflicted', mark: 'failed', branches: 1 },
          { label: 'Landing', mark: 'running', branches: 1 },
          { label: 'Working', mark: 'running', branches: 4 },
          { label: 'Parked', mark: 'idle', branches: 151 },
        ],
      }),
      threadId: 't1',
    })
    assert.strictEqual(card?.summary, '8 live · 151 parked')
    assert.deepStrictEqual(card?.facts, [])
    assert.deepStrictEqual(
      card?.rows.map(row => [row.label, row.state, row.value]),
      [
        ['Waiting on you', 'waiting', '2'],
        ['Conflicted', 'failed', '1'],
        ['Landing', 'running', '1'],
        ['Working', 'running', '4'],
        ['Parked', 'idle', '151'],
      ],
    )
    assert.deepStrictEqual(card?.rows[0]?.open, openMap)
    assert.strictEqual(card?.rowsAs, 'stats')
    assert.deepStrictEqual(
      card?.actions.map(action => [action.title, action.command, action.input]),
      [['Branch map', openMap.command, openMap.input]],
    )
    // Owner 2026-12-19/20: the head's graph glyph beside a places caret read as an odd button group. One plain button
    // carrying the map's own icon, as the Questions card's head verb.
    assert.deepStrictEqual(
      card?.actions.map(action => [action.icon, action.places]),
      [['branch', false]],
    )
  })

  it('still shows the map’s entry with no branch off main', () => {
    const card = ContextCards.view({
      now: 0,
      card: branchMapCard,
      answer: answer({ question: 0, conflict: 0, landing: 0, working: 0, live: 0, parked: 0, states: [] }),
      threadId: 't1',
    })
    assert.strictEqual(card?.summary, '0 live · 0 parked')
    assert.deepStrictEqual(card?.rows, [])
  })
})
