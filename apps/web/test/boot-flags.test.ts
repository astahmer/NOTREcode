import { assert, describe, it } from '@effect/vitest'
import { BootFlags } from '../src/web/url-state.ts'

describe('BootFlags: the boot path a link asks for, read through the URL-state vocabulary', () => {
  it('reads each flag, bare or with a value', () => {
    assert.deepStrictEqual(BootFlags.read(''), { relay: false })
    assert.isTrue(BootFlags.read('?relay=1').relay)
    assert.isTrue(BootFlags.read('?relay').relay)
  })
})
