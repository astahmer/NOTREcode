import { assert, describe, it } from '@effect/vitest'
import { sha256Hex } from '../src/ui/sha256.ts'

describe('a card key hash', () => {
  it('answers the NIST vectors without WebCrypto', async () => {
    assert.strictEqual(await sha256Hex('', undefined), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    assert.strictEqual(await sha256Hex('abc', undefined), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('matches WebCrypto across block boundaries and multi-byte text', async () => {
    const sources = ['root = Card("Trip")', 'x'.repeat(55), 'y'.repeat(56), 'z'.repeat(64), 'é€😀 '.repeat(40)]
    for (const source of sources) assert.strictEqual(await sha256Hex(source, undefined), await sha256Hex(source, crypto.subtle), source)
  })
})
