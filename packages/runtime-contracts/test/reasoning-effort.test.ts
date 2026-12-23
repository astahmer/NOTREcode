import { assert, describe, it } from '@effect/vitest'
import { Efforts } from '../src/reasoning-effort.ts'

describe('reasoning efforts', () => {
  it('orders the levels a provider names, least first, reads `none` as off, and leaves out a name this build does not know', () => {
    assert.deepStrictEqual(Efforts.among(['max', 'low', 'none', 'xhigh', 'default', 'low']), ['off', 'low', 'xhigh', 'max'])
    assert.strictEqual(Efforts.providerName('off'), 'none')
    assert.strictEqual(Efforts.providerName('minimal'), 'minimal')
  })

  it('runs a model at the level asked for, else the highest it takes below it, else its lowest', () => {
    assert.strictEqual(Efforts.within('max', ['low', 'medium', 'high', 'xhigh', 'max']), 'max')
    assert.strictEqual(Efforts.within('ultra', ['low', 'medium', 'high']), 'high')
    assert.strictEqual(Efforts.within('low', ['medium', 'high']), 'medium')
    assert.isUndefined(Efforts.within('high', []), 'a model that takes no level is sent none')
  })

  it('never turns thinking off for a request to think, and thinks as little as the model can when off is asked and not taken', () => {
    assert.strictEqual(Efforts.within('low', ['off', 'high']), 'high')
    assert.isUndefined(Efforts.within('high', ['off']))
    assert.strictEqual(Efforts.within('off', ['off', 'high']), 'off')
    assert.strictEqual(Efforts.within('off', ['minimal', 'low']), 'minimal')
  })
})
