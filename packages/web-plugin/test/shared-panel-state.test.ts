import { assert, describe, it } from '@effect/vitest'
import { SharedPanelRefused } from '@notrecode/runtime-contracts/shared-panel-feed'
import { type Call, emptyPanel, noticeOf, type PanelState, received, refused } from '../src/shared-panel-state.ts'

const late = new SharedPanelRefused({
  reason: 'late',
  message: 'A later call of the same client was stored before this one, so nothing of this call was saved.',
  hint: 'Reload the page.',
})
const change = (value: number) => ({ value, base: 0, held: false })
const changes: ReadonlyArray<[string, ReturnType<typeof change>]> = [
  ['a', change(1)],
  ['b', change(2)],
]

describe('a call refused as late', () => {
  it('keeps every change of the call here with its word, and sends none again', () => {
    const sending: Call = { count: 2, changes: new Map(changes), single: false, lost: false, fulls: 0 }
    const state: PanelState = { ...emptyPanel, sending }
    const next = refused(state, sending, late)
    assert.isUndefined(next.sending)
    assert.lengthOf(next.singles, 0)
    assert.deepStrictEqual(
      next.local,
      new Map([
        ['a', { ...change(1), refused: late.message }],
        ['b', { ...change(2), refused: late.message }],
      ]),
    )
  })

  it('leaves out a key that has a newer change waiting', () => {
    const sending: Call = { count: 2, changes: new Map(changes), single: false, lost: false, fulls: 0 }
    const waiting = new Map([['b', { value: 3, base: 0, held: true }]])
    const state: PanelState = { ...emptyPanel, sending, waiting }
    const next = refused(state, sending, late)
    assert.isUndefined(next.sending)
    assert.lengthOf(next.singles, 0)
    assert.deepStrictEqual([...next.local], [['a', { ...change(1), refused: late.message }]])
    assert.deepStrictEqual(next.waiting, waiting)
  })
})

describe('a panel whose id stands for another one now', () => {
  it('drops a message that was still being sent again and tells the person why its changes stayed here', () => {
    const sending: Call = { count: 2, changes: new Map([['a', change(1)]]), single: false, lost: false, fulls: 0 }
    const state: PanelState = { ...emptyPanel, panel: 'one', sending, failed: { message: 'x' } }
    const next = received(state, { _tag: 'Values', panel: 'two', closed: null, all: false, entries: [] })
    assert.isUndefined(next.failed)
    assert.deepStrictEqual(noticeOf(next), {
      kind: 'failed',
      text: 'This change is not saved: it was made for what was open here before. Make it again to save it here.',
    })
  })
})
