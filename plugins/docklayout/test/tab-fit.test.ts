import { assert, describe, it } from '@effect/vitest'
import { TabFit } from '../src/ui/tab-fit.ts'

/**
 * The owner's width request (27 Dec, question fa6d434f): a strip whose tabs take the width their titles need, up to a cap,
 * and give way only once they stop fitting — "the widest give way first, until all have the same width", that width down
 * to the floor the strip already has, and only then the row scrolls. A short title is never cut while a longer one is
 * still wider than it: the numbers here are the tab's own box (padding, icon, project mark and the close button's room
 * included), so a width equal to a need leaves that title whole.
 *
 * The study's shape (Chrome's and Zed's strips, Firefox's at `tabMinWidth` 76): nobody shrinks while everything fits, and
 * the floor is 104 px as it was.
 */

const floor = 104
const cap = 240

/** Whether a strip is ragged the wrong way: some tab cut while another is wider than it. */
const ragged = (needs: ReadonlyArray<number>, widths: ReadonlyArray<number>) =>
  widths.some((width, index) => width < (needs[index] ?? 0) - 0.5 && widths.some(other => other > width + 0.5))

describe('a strip of tabs taking the width their titles need', () => {
  it('leaves every tab as wide as its title while they all fit, and nobody shrinks', () => {
    const fitted = TabFit.widths({ needs: [120, 200, 90], available: 500, cap, floor })
    assert.deepStrictEqual(fitted.widths.map(Math.round), [120, 200, 90])
    assert.isFalse(fitted.squeezed)
    assert.isFalse(fitted.scrolls)
  })

  it('caps one tab at the cap while the one beside it keeps its own width', () => {
    const fitted = TabFit.widths({ needs: [400, 100], available: 800, cap, floor })
    assert.deepStrictEqual(fitted.widths.map(Math.round), [240, 100])
    assert.isFalse(fitted.scrolls)
  })

  it('takes the room from the widest first, leaving the shorter titles whole', () => {
    const needs = [200, 120, 100]
    const fitted = TabFit.widths({ needs, available: 400, cap, floor })
    assert.deepStrictEqual(fitted.widths.map(Math.round), [180, 120, 100])
    assert.isTrue(fitted.squeezed)
    assert.isFalse(fitted.scrolls)
    assert.isFalse(ragged(needs, fitted.widths), 'a shorter title was cut while a wider tab stood beside it')
  })

  it('ends with every tab the same width once all of them give way', () => {
    const fitted = TabFit.widths({ needs: [300, 300, 300], available: 500, cap, floor })
    const rounded = fitted.widths.map(Math.round)
    assert.deepStrictEqual(rounded, [167, 167, 167])
    assert.isFalse(fitted.scrolls)
  })

  it('keeps a whole short title while a long one is cut down beside it', () => {
    const needs = [300, 110]
    const fitted = TabFit.widths({ needs, available: 300, cap, floor })
    assert.deepStrictEqual(fitted.widths.map(Math.round), [190, 110])
    assert.isFalse(ragged(needs, fitted.widths))
  })

  it('stops at the floor and lets the row scroll, rather than going narrower', () => {
    const fitted = TabFit.widths({ needs: [200, 200], available: 100, cap, floor })
    assert.deepStrictEqual(fitted.widths.map(Math.round), [104, 104])
    assert.isTrue(fitted.scrolls)
  })

  it('draws a strip of one tab as wide as it needs, and scrolls a strip too small for the floor', () => {
    assert.deepStrictEqual(TabFit.widths({ needs: [150], available: 600, cap, floor }).widths.map(Math.round), [150])
    assert.deepStrictEqual(TabFit.widths({ needs: [300], available: 80, cap, floor }).widths.map(Math.round), [104])
    assert.isTrue(TabFit.widths({ needs: [300], available: 80, cap, floor }).scrolls)
  })

  it('answers no tabs with no widths', () => {
    assert.deepStrictEqual(TabFit.widths({ needs: [], available: 600, cap, floor }), { widths: [], squeezed: false, scrolls: false })
  })
})
