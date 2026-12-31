import { assert, describe, it } from '@effect/vitest'
import { newPageQuestionOf } from '../src/ui/new-page-question.ts'

/** `threads.newPageQuestion`: a distribution words the new page's heading its own way (NOTREcodex: Codex's). */
describe('the new page heading words', () => {
  it('asks the built-in question when unset', () => {
    assert.strictEqual(newPageQuestionOf('', 'demo'), 'What should change in demo?')
    assert.strictEqual(newPageQuestionOf('', ''), 'What should change?')
  })

  it('puts the project name in place of {project}', () => {
    assert.strictEqual(newPageQuestionOf('What should we build in {project}?', 'demo'), 'What should we build in demo?')
  })

  it('drops the words around {project} when there is no project', () => {
    assert.strictEqual(newPageQuestionOf('What should we build in {project}?', ''), 'What should we build?')
  })
})
