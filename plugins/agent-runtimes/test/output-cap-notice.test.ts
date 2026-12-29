import { assert, describe, it } from '@effect/vitest'
import { outputCapStoppedText } from '../src/output-cap-notice.ts'

describe('output cap trial notice', () => {
  it('says all sessions go back to no cap, that removing the trial ends it, and that claudeOutputCap 0 turns the cap off on one thread', () => {
    assert.include(outputCapStoppedText, 'All sessions go back to no cap')
    assert.include(outputCapStoppedText, 'Removing `claudeOutputCapTrial` ends the trial')
    assert.include(outputCapStoppedText, '`claudeOutputCap 0` on one thread turns the cap off there')
  })

  it('says “read again”, never “read again in full”, because a grep in the saved text counts too', () => {
    assert.include(outputCapStoppedText, 'read again')
    assert.notInclude(outputCapStoppedText, 'read again in full')
  })
})
