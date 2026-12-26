import { assert, describe, it } from '@effect/vitest'
import { expand } from './distributed-operations.ts'

/**
 * Who may list a repository's pull requests (`vcs.pullRequest.list`, #136): the owner's own page only. The read uses this
 * machine's GitHub login, which may see private repositories an agent, a paired token or an invited guest may not.
 */
describe('vcs.pullRequest.list exposure', () => {
  it('serves @ui and refuses @default and @guest', () => {
    assert.include(expand(['@ui']), 'vcs.pullRequest.list')
    assert.notInclude(expand(['@default']), 'vcs.pullRequest.list')
    assert.notInclude(expand(['@guest']), 'vcs.pullRequest.list')
  })
})
