import { assert, describe, it } from '@effect/vitest'
import { Efforts } from '../src/reasoning-effort.ts'

describe('reasoning efforts', () => {
  it('orders the levels a provider names, least first, and leaves out a name this build does not know', () => {
    assert.deepStrictEqual(Efforts.among(['max', 'low', 'none', 'xhigh', 'low']), ['low', 'xhigh', 'max'])
  })

  it('runs a model at the level asked for, else the highest it takes below it, else its lowest', () => {
    assert.strictEqual(Efforts.within('max', ['low', 'medium', 'high', 'xhigh', 'max']), 'max')
    assert.strictEqual(Efforts.within('ultra', ['low', 'medium', 'high']), 'high')
    assert.strictEqual(Efforts.within('low', ['medium', 'high']), 'medium')
    assert.isUndefined(Efforts.within('high', []), 'a model that takes no level is sent none')
  })
})
