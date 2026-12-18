import { assert, describe, it } from '@effect/vitest'
import { expand } from './distributed-operations.ts'

/**
 * Who may set a project's picture (`projects.setImage`, views-and-projects VP17): a full interactive client (the web app,
 * the TUI), never a paired token or a guest invited into one thread, which read the projects but do not change them.
 */
describe('projects.setImage exposure', () => {
  it('serves @ui and refuses @default and @guest', () => {
    assert.include(expand(['@ui']), 'projects.setImage')
    assert.notInclude(expand(['@default']), 'projects.setImage')
    assert.notInclude(expand(['@guest']), 'projects.setImage')
    assert.include(expand(['@default']), 'projects.list', 'the picture itself travels with the list a paired client reads')
  })
})
