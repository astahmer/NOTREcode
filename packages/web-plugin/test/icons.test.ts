import { assert, describe, it } from '@effect/vitest'
import { iconMasks, isMask } from '../src/icons.ts'

/** The page's line set, shared with plugin islands: a plugin names an icon (`icon: 'clock'`) the page draws. */
describe('the shared icon set', () => {
  it('names each mask once, as a class string a view puts on a span', () => {
    const classes = Object.values(iconMasks)
    assert.isAbove(classes.length, 20)
    for (const name of classes) assert.match(name, /\S/u)
    assert.strictEqual(new Set(classes).size, classes.length, 'two names draw one mask')
  })

  it('tells a name it draws from one it does not, so a plugin icon it lacks falls back instead of drawing nothing', () => {
    assert.isTrue(isMask('chat'))
    assert.isTrue(isMask('dots'))
    assert.isTrue(isMask('bellOff'))
    assert.isFalse(isMask('no-such-icon'))
    assert.isFalse(isMask('toString'))
  })
})
