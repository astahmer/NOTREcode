// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { PhoneBarCache } from '../src/web/shell/phone-bar-cache.ts'

/**
 * What a phone's bar remembers for the next reload: the places plugins declare, so its first paint holds them all.
 * Red-first: a reload drew the shell's own places alone, and each one slid aside once the plugins' UI registered.
 */
const command = { command: 'panel.open', input: { kind: 'pull-requests' } }

describe('the phone bar this device last drew', () => {
  it('keeps the places a press can run, and how the person arranged the bar', () => {
    assert.deepStrictEqual(PhoneBarCache.of([{ id: 'pull-requests', title: 'PRs', icon: undefined, command }, { id: 'drawn-by-its-code' }], undefined), {
      places: [{ id: 'pull-requests', title: 'PRs', command }],
    })
  })

  it('reads back through the device store, and a stored value of another shape reads as no place', () => {
    globalThis.localStorage.clear()
    assert.deepStrictEqual(PhoneBarCache.read(), { places: [] }, 'a device that never drew the bar remembers no place')
    const bar = PhoneBarCache.of([{ id: 'pull-requests', title: 'PRs', command }], undefined)
    globalThis.localStorage.setItem('notrecode.phone-bar', JSON.stringify(bar))
    assert.deepStrictEqual(PhoneBarCache.read(), bar, 'the remembered places are the ones the next boot paints')
    globalThis.localStorage.setItem('notrecode.phone-bar', JSON.stringify({ places: ['PRs'] }))
    assert.deepStrictEqual(PhoneBarCache.read(), { places: [] }, 'another shape is not a bar')
    globalThis.localStorage.clear()
  })

  it('tells two bars apart by what they draw', () => {
    const bar = PhoneBarCache.of([{ id: 'pull-requests', title: 'PRs', command }], undefined)
    assert.isTrue(PhoneBarCache.same(bar, PhoneBarCache.of([{ id: 'pull-requests', title: 'PRs', command }], undefined)))
    assert.isFalse(PhoneBarCache.same(bar, PhoneBarCache.of([{ id: 'pull-requests', title: 'Reviews', command }], undefined)))
  })
})
