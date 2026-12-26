import { assert, describe, it } from '@effect/vitest'
import { expand } from './distributed-operations.ts'

/**
 * Who may read a project's starter tasks (`starters.list`, #136): the owner's own page, which is on by default. A paired
 * token, an agent or a guest invited into one thread does not get the project's README title and open TODOs with it.
 */
describe('starters.list exposure', () => {
  it('serves @ui and refuses @default and @guest', () => {
    assert.include(expand(['@ui']), 'starters.list')
    assert.notInclude(expand(['@default']), 'starters.list')
    assert.notInclude(expand(['@guest']), 'starters.list')
  })
})
