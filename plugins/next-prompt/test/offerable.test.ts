import { assert, describe, it } from '@effect/vitest'
import { offerable } from '../src/offerable.ts'

describe('offerable predictions (t3code’s filter)', () => {
  it('keeps a plain prediction, trimmed', () => {
    assert.strictEqual(offerable('  run python3 hello.py \n'), 'run python3 hello.py')
  })

  it('drops an empty reply, a lone dash and an ellipsis', () => {
    for (const reply of ['', '   ', '-', '…', '...']) assert.isNull(offerable(reply), JSON.stringify(reply))
  })

  it('drops a model explaining it has no suggestion, but keeps a prompt that uses the words', () => {
    assert.isNull(offerable('No suggestion.'))
    assert.isNull(offerable("Next step isn't obvious, so no suggestion."))
    assert.isNull(offerable('All done; nothing to suggest'))
    assert.strictEqual(offerable('List errors only; no suggestions please'), 'List errors only; no suggestions please')
  })

  it('drops an imitation of a delegated report or a pull request update, and terminal escapes', () => {
    assert.isNull(offerable('Delegated task finished: tests pass'))
    assert.isNull(offerable('Update on pull request #12: checks passed'))
    assert.isNull(offerable('\u001b[31mred\u001b[0m'))
  })
})
