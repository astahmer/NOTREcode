import { assert, describe, it } from '@effect/vitest'
import { ContextArrangement } from '../src/web/views/context-arrangement.ts'

/**
 * The context column's cards in the person's order (owner task C2): a saved order holds, a card added since lands beside
 * its old neighbour, a card taken off stays off unless it needs the person, and a drop or an arrow moves one place.
 */

const card = (id: string, needs: string | null = null) => ({ id, needs })

describe("the context cards' arrangement", () => {
  it('draws the saved order, and the column’s own order when none is saved', () => {
    const cards = [card('changes'), card('branch-map'), card('where')]
    assert.deepStrictEqual(
      ContextArrangement.drawn({ cards, arrangement: { order: [], hidden: [] } }).map(each => each.id),
      ['changes', 'branch-map', 'where'],
    )
    assert.deepStrictEqual(
      ContextArrangement.drawn({ cards, arrangement: { order: ['where', 'changes', 'branch-map'], hidden: [] } }).map(each => each.id),
      ['where', 'changes', 'branch-map'],
    )
  })

  it('puts a card the saved order never saw after the card it follows in the column’s own order', () => {
    assert.deepStrictEqual(ContextArrangement.arrangedIds({ seen: ['changes', 'plan', 'where'], order: ['where', 'changes'] }), ['where', 'changes', 'plan'])
    assert.deepStrictEqual(ContextArrangement.arrangedIds({ seen: ['plan', 'changes', 'where'], order: ['where', 'changes'] }), ['plan', 'where', 'changes'])
  })

  it('leaves a hidden card off the column, unless it needs the person now', () => {
    const arrangement = { order: [], hidden: ['branch-map', 'questions'] }
    const cards = [card('changes'), card('branch-map'), card('questions', '1 waiting')]
    assert.deepStrictEqual(
      ContextArrangement.drawn({ cards, arrangement }).map(each => each.id),
      ['changes', 'questions'],
    )
  })

  it('moves a dropped card into the place of the card it was dropped on, up or down', () => {
    const order = ['a', 'b', 'c', 'd']
    assert.deepStrictEqual(ContextArrangement.dropped({ order, card: 'd', target: 'b' }), ['a', 'd', 'b', 'c'])
    assert.deepStrictEqual(ContextArrangement.dropped({ order, card: 'a', target: 'd' }), ['b', 'c', 'd', 'a'])
    assert.deepStrictEqual(ContextArrangement.dropped({ order, card: 'a', target: 'a' }), order)
  })

  it('steps a card one place with its arrows, and keeps it at either end', () => {
    const order = ['a', 'b', 'c']
    assert.deepStrictEqual(ContextArrangement.stepped({ order, card: 'b', by: -1 }), ['b', 'a', 'c'])
    assert.deepStrictEqual(ContextArrangement.stepped({ order, card: 'b', by: 1 }), ['a', 'c', 'b'])
    assert.deepStrictEqual(ContextArrangement.stepped({ order, card: 'a', by: -1 }), order)
    assert.deepStrictEqual(ContextArrangement.stepped({ order, card: 'c', by: 1 }), order)
  })

  it('takes a card off and puts it back', () => {
    const off = ContextArrangement.shown({ arrangement: { order: ['a'], hidden: [] }, card: 'b', hidden: true })
    assert.deepStrictEqual(off, { order: ['a'], hidden: ['b'] })
    assert.deepStrictEqual(ContextArrangement.shown({ arrangement: off, card: 'b', hidden: false }), { order: ['a'], hidden: [] })
  })
})
