import { assert, describe, it } from '@effect/vitest'
import { DragPreviews } from '../src/drag-preview.ts'

/** Owner 2026-12-19: every reorder drag shows where the row lands, as the AI accounts page does. */
describe('a reorder drag’s preview', () => {
  it('lands in front of a row on its upper half and behind it on its lower half', () => {
    assert.strictEqual(DragPreviews.edgeAt({ y: 3, height: 10 }), 'before')
    assert.strictEqual(DragPreviews.edgeAt({ y: 5, height: 10 }), 'after')
  })

  it('marks the row carried and the edge under the pointer, never over the row carried itself, and clears as the pointer leaves', () => {
    const carried = DragPreviews.started('b')
    assert.strictEqual(DragPreviews.draggingAttr(carried, 'b'), '')
    assert.isUndefined(DragPreviews.draggingAttr(carried, 'a'))
    assert.strictEqual(DragPreviews.pointed(carried, { id: 'b', edge: 'before' }), carried)
    const over = DragPreviews.pointed(carried, { id: 'a', edge: 'after' })
    assert.strictEqual(DragPreviews.dropEdgeAttr(over, 'a'), 'after')
    assert.isUndefined(DragPreviews.dropEdgeAttr(over, 'c'))
    assert.strictEqual(DragPreviews.left(over, 'c'), over)
    assert.deepStrictEqual(DragPreviews.left(over, 'a'), carried)
  })

  it('places the row carried on the edge it was dropped on', () => {
    const order = ['a', 'b', 'c', 'd']
    assert.deepStrictEqual(DragPreviews.placed({ order, dragged: 'd', target: 'b', edge: 'before' }), ['a', 'd', 'b', 'c'])
    assert.deepStrictEqual(DragPreviews.placed({ order, dragged: 'a', target: 'c', edge: 'after' }), ['b', 'c', 'a', 'd'])
    assert.deepStrictEqual(DragPreviews.placed({ order, dragged: 'a', target: 'd', edge: 'after' }), ['b', 'c', 'd', 'a'])
    assert.deepStrictEqual(DragPreviews.placed({ order, dragged: 'b', target: 'b', edge: 'after' }), order)
    assert.deepStrictEqual(DragPreviews.placed({ order, dragged: 'x', target: 'b', edge: 'after' }), order)
  })
})
