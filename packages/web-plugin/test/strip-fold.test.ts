// @vitest-environment happy-dom
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { StripFold } from '../src/strip-fold.ts'

/** Owner 2026-12-24: "it should just be closed if i closed it and opened if i opened it its rly that simple". */
beforeEach(() => {
  StripFold.forgetPage()
  globalThis.localStorage.clear()
})

const at = (thread: string, panel = 'p1') => ({ panel, thread })
const turn = (thread: string, id: string) => ({ ...at(thread), turn: id })

describe('the fold of a strip above the composer', () => {
  it('starts each strip the same way until someone presses it', () => {
    for (const reload of [false, true]) {
      if (reload) StripFold.forgetPage()
      assert.isFalse(StripFold.mount('subagents', [at('t1'), turn('t1', 'turn-1')]))
      assert.isFalse(StripFold.mount('working', [at('t1')]))
      assert.isFalse(StripFold.mount('goal', [at('t1')]))
      assert.isFalse(StripFold.mount('automations', [at('t1')]))
      assert.isTrue(StripFold.mount('queue', [at('t1')]))
    }
  })

  it('keeps a press over new turns and a reload, for its strip and thread only', () => {
    for (const open of [true, false]) {
      StripFold.press('subagents', [at('t1'), turn('t1', 'turn-1')], open)
      assert.strictEqual(StripFold.mount('subagents', [at('t1'), turn('t1', 'turn-2')]), open)
      StripFold.forgetPage()
      assert.strictEqual(StripFold.mount('subagents', [at('t1'), turn('t1', 'turn-3')]), open)
    }
    StripFold.press('subagents', [at('t1')], true)
    assert.isFalse(StripFold.mount('subagents', [at('t2')]))
    assert.isFalse(StripFold.mount('goal', [at('t1')]))
  })

  it('a turn that took the choice over keeps it after a reload, once a newer turn is the banner', () => {
    StripFold.press('subagents', [at('t1'), turn('t1', 'turn-1')], true)
    StripFold.mount('subagents', [at('t1'), turn('t1', 'turn-2')])
    StripFold.forgetPage()
    assert.isTrue(StripFold.mount('subagents', [turn('t1', 'turn-2')]))
  })

  it('a thread opened again in a new tab takes its last press, before and after a reload', () => {
    StripFold.press('subagents', [at('t1')], true)
    assert.isTrue(StripFold.mount('subagents', [at('t1', 'p2')]))
    StripFold.forgetPage()
    assert.isTrue(StripFold.mount('subagents', [at('t1', 'p3')]))
  })

  it('keeps two tabs on one thread apart once both drew it, after a reload too', () => {
    StripFold.press('subagents', [at('t1')], true)
    StripFold.mount('subagents', [at('t1', 'p2')])
    StripFold.press('subagents', [at('t1')], false)
    assert.isTrue(StripFold.mount('subagents', [at('t1', 'p2')]))
    StripFold.forgetPage()
    assert.isFalse(StripFold.mount('subagents', [at('t1')]))
    assert.isTrue(StripFold.mount('subagents', [at('t1', 'p2')]))
  })

  it("another tab's press never moves a tab nobody pressed, after a reload too", () => {
    StripFold.mount('subagents', [at('t1', 'p2')])
    StripFold.press('subagents', [at('t1')], true)
    assert.isFalse(StripFold.mount('subagents', [at('t1', 'p2')]))
    StripFold.forgetPage()
    assert.isFalse(StripFold.mount('subagents', [at('t1', 'p2')]))
    assert.isTrue(StripFold.mount('subagents', [at('t1')]))
  })

  it('keeps the rows left open for the next mount, per tab, until a reload', () => {
    StripFold.keepRows('subagents', [at('t1'), { ...at('t1'), turn: 'turn-1' }], ['child-a'])
    assert.deepStrictEqual(StripFold.openRows('subagents', [at('t1'), { ...at('t1'), turn: 'turn-2' }]), ['child-a'])
    assert.deepStrictEqual(StripFold.openRows('subagents', [{ ...at('t1'), turn: 'turn-1' }]), ['child-a'])
    assert.deepStrictEqual(StripFold.openRows('subagents', [at('t1', 'p2')]), [])
    StripFold.keepRows('subagents', [at('t1')], [])
    assert.deepStrictEqual(StripFold.openRows('subagents', [at('t1')]), [], 'a closed row stays closed')
    StripFold.forgetPage()
    assert.deepStrictEqual(StripFold.openRows('subagents', [{ ...at('t1'), turn: 'turn-1' }]), [])
  })

  it("drops the oldest threads first, and never a thread's choice for another thread's many turns", () => {
    StripFold.press('subagents', [at('t0')], true)
    for (let index = 0; index < 450; index++) StripFold.press('subagents', [at('busy'), turn('busy', `turn-${String(index)}`)], true)
    StripFold.forgetPage()
    assert.isTrue(StripFold.mount('subagents', [at('t0')]))
    for (let index = 1; index <= 400; index++) StripFold.press('subagents', [at(`t${String(index)}`)], true)
    StripFold.forgetPage()
    assert.isFalse(StripFold.mount('subagents', [at('t0')]))
    assert.isTrue(StripFold.mount('subagents', [at('t400')]))
  })
})
