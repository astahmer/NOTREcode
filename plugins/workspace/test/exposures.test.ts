import { assert, describe, it } from '@effect/vitest'
import { entries } from '../src/exposures.ts'

/** The workspace operations' channel classification: the landing write is `landing.enqueue`, not a second path. */
describe('the workspace exposures', () => {
  it('offers no public workspaces.integrate: it stays an internal primitive and landing.enqueue is the exposed write', () => {
    const operations = entries.flatMap(entry => ('operation' in entry ? [entry] : []))
    const integrate = operations.filter(entry => entry.operation === 'workspaces.integrate')
    assert.strictEqual(integrate.length, 1, 'workspaces.integrate is classified once')
    assert.strictEqual(integrate[0]?._tag, 'Internal', 'workspaces.integrate is not offered as a tool, CLI or palette action')
    assert.isFalse(
      operations.some(entry => entry._tag === 'Tool' && entry.operation === 'workspaces.integrate'),
      'no tool entry exposes workspaces.integrate',
    )
  })
})
