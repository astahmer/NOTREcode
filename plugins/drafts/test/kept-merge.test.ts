import { assert, describe, it } from '@effect/vitest'
import { mergeKept } from '../src/kept-merge.ts'

/** Planted fault for each: `mergeKept` answering `{ text: kept, merged: false }` (last writer wins) fails all but the first. */
describe('one draft edited on two devices', () => {
  it('a side that did not change takes the other', () => {
    assert.deepStrictEqual(mergeKept({ base: 'ship it', local: 'ship it', kept: 'ship it today', sent: false }), { text: 'ship it today', merged: false })
    assert.deepStrictEqual(mergeKept({ base: 'ship it', local: 'ship it now', kept: 'ship it', sent: false }), { text: 'ship it now', merged: false })
  })

  it('edits in different places are both applied', () => {
    assert.deepStrictEqual(mergeKept({ base: 'fix the header', local: 'please fix the header', kept: 'fix the header today', sent: false }), {
      text: 'please fix the header today',
      merged: true,
    })
  })

  it('a paragraph deleted on one device stays deleted when the other only adds elsewhere', () => {
    const base = 'one\n\ntwo\n\nthree'
    assert.strictEqual(mergeKept({ base, local: 'one\n\ntwo\n\nthree!', kept: 'one\n\nthree', sent: false }).text, 'one\n\nthree!')
  })

  it('two wordings of one place both stay, and one that holds the other stands alone', () => {
    assert.deepStrictEqual(mergeKept({ base: '', local: 'from the phone', kept: 'from the laptop', sent: false }), {
      text: 'from the laptop from the phone',
      merged: true,
    })
    assert.strictEqual(mergeKept({ base: '', local: 'ship it today', kept: 'ship it', sent: false }).text, 'ship it today')
  })

  it('after a send only the words typed since stay, so a sent message never comes back', () => {
    assert.deepStrictEqual(mergeKept({ base: 'ship it', local: 'ship it', kept: '', sent: true }), { text: '', merged: false })
    assert.deepStrictEqual(mergeKept({ base: 'ship it', local: 'ship it and rest', kept: '', sent: true }), { text: 'and rest', merged: false })
    assert.deepStrictEqual(mergeKept({ base: 'ship it', local: 'another idea', kept: '', sent: true }), { text: 'another idea', merged: false })
  })
})
