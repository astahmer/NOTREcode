import { assert, describe, it } from '@effect/vitest'
import { compositionsBuiltin } from '@notrecode/compositions/builtin'
import { Grants } from '../src/grants.ts'

/** The operations the compositions Operations panel calls besides the ones it serves: the registry it lists and explains. */
const registryReads = ['operations.explain', 'operations.list']

describe('what a plugin may call beyond the operations it serves', () => {
  it('the compositions plugin declares the two registry reads its Operations panel calls', () => {
    assert.deepStrictEqual(compositionsBuiltin.manifest.capabilities.access.operations, registryReads)
  })

  it('an in-process plugin calls what it declares, an isolated one only what the user granted', () => {
    const declared = ['operations.list']
    assert.strictEqual(Grants.tierOf({ kind: 'builtin', granted: [] }), 'in-process', 'built-ins run in-process')
    assert.strictEqual(Grants.tierOf({ kind: 'hot', granted: [] }), 'in-process', 'a plugin file in a trusted source runs in-process')
    assert.strictEqual(Grants.tierOf({ kind: 'installed', granted: [] }), 'isolated')
    assert.strictEqual(Grants.tierOf({ kind: 'installed', granted: ['trusted'] }), 'in-process')
    assert.deepStrictEqual(Grants.callsOf({ tier: 'in-process', declared, granted: [] }), ['operations.list'], 'in-process needs no grant token')
    assert.deepStrictEqual(Grants.callsOf({ tier: 'isolated', declared, granted: [] }), [], 'requested is not granted')
    assert.deepStrictEqual(Grants.callsOf({ tier: 'isolated', declared, granted: ['operation:operations.list'] }), ['operations.list'])
    assert.deepStrictEqual(Grants.callsOf({ tier: 'isolated', declared: [], granted: ['net'] }), [], 'only operation tokens are calls')
  })
})
