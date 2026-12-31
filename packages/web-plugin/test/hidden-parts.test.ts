// @vitest-environment happy-dom
import { pagePartNames } from '@notrecode/runtime-contracts/page-parts'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { HiddenParts } from '../src/hidden-parts.ts'
import { hiddenPartElements, hiddenPartsCss } from '../src/hidden-parts-css.ts'

const root = () => document.documentElement

describe('the hidden page parts (web.hiddenParts)', () => {
  it('has one rule for every part, matched only under its own name', () => {
    for (const part of pagePartNames) {
      assert.isNotEmpty(hiddenPartElements[part], `${part} names the elements it hides`)
      assert.include(hiddenPartsCss, `:root[data-hidden-parts~='${part}']`, `${part} has its rule`)
    }
  })

  it.effect('names the parts on the root, adds the stylesheet once, and an empty list takes every part back', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* HiddenParts.set(['activity-rail', 'tabs']), ['activity-rail', 'tabs'])
      assert.strictEqual(root().getAttribute('data-hidden-parts'), 'activity-rail tabs')
      yield* HiddenParts.set(['status-bar'])
      assert.strictEqual(root().getAttribute('data-hidden-parts'), 'status-bar')
      assert.lengthOf(document.querySelectorAll('#notre-hidden-parts'), 1, 'the second list reuses the stylesheet')
      assert.deepStrictEqual(HiddenParts.remembered(), ['status-bar'], 'this browser hides it again before the first read')
      assert.deepStrictEqual(yield* HiddenParts.set([]), [])
      assert.isNull(root().getAttribute('data-hidden-parts'))
      assert.deepStrictEqual(HiddenParts.remembered(), [])
    }),
  )

  it('reads a value it does not know as hiding nothing', () => {
    assert.isTrue(Option.isNone(HiddenParts.decode(undefined)))
    assert.isTrue(Option.isNone(HiddenParts.decode(['activity-rail', 'logo'])))
    assert.deepStrictEqual(HiddenParts.decode(['share']), Option.some(['share']))
  })
})
