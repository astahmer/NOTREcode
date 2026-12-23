import { assert, describe, it } from '@effect/vitest'
import { statusOver, statusRoom } from '../src/ui/status-place.ts'

/** Where the open Status box ends over the composer (`status-place.ts`): on the thread's line while that is in sight. */
describe('the open Status box and the thread’s line', () => {
  const conversation = { top: 80, bottom: 780 }
  const column = { top: 600, bottom: 780 }

  it('sits just over the line, at rest and when a list under the line pushes it up', () => {
    assert.strictEqual(statusOver({ line: { top: 566, bottom: 598 }, column, conversation }), 38)
    assert.strictEqual(statusOver({ line: { top: 480, bottom: 512 }, column, conversation }), 124)
  })

  it('leaves the line that is scrolled under the composer, over the header, or not drawn', () => {
    assert.isNull(statusOver({ line: { top: 590, bottom: 622 }, column, conversation }))
    assert.isNull(statusOver({ line: { top: 60, bottom: 92 }, column, conversation }))
    assert.isNull(statusOver({ line: { top: 0, bottom: 0 }, column, conversation }))
  })

  it('stops at half the conversation, so its rows keep room', () => {
    assert.strictEqual(statusOver({ line: { top: 120, bottom: 152 }, column, conversation }), 350)
  })

  it('grows no taller than the room under the header, however far a card on the composer pushes it up', () => {
    assert.strictEqual(statusRoom({ over: 38, column, conversation }), 478)
    // A phone with an approval card up: the column starts high, and 40 % of the window would run off its top.
    assert.strictEqual(statusRoom({ over: null, column: { top: 364, bottom: 780 }, conversation: { top: 53, bottom: 780 } }), 255)
    assert.strictEqual(statusRoom({ over: 38, column: { top: 120, bottom: 780 }, conversation }), 88, 'it still shows and scrolls')
  })
})
