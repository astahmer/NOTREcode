import { assert, describe, it } from '@effect/vitest'
import { buttonClasses } from '../src/button-classes.ts'

const only = (left: string, right: string) => {
  const other = new Set(right.split(' '))
  return left
    .split(' ')
    .filter(name => !other.has(name))
    .toSorted()
}

describe('the small secondary button', () => {
  it('differs from the medium one by its size alone, as the primary button does', () => {
    const { primary, primarySm, secondary, secondarySm } = buttonClasses
    assert.deepStrictEqual(only(secondarySm, secondary), only(primarySm, primary))
    assert.deepStrictEqual(only(secondary, secondarySm), only(primary, primarySm))
  })
})
