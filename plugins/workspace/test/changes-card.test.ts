import { assert, describe, it } from '@effect/vitest'
import { changesCard, landCommand } from '../src/ui-metadata.ts'

describe('the Changes card head', () => {
  it('opens Review and the VCS graph with one plain button each, no places caret beside the icon', () => {
    // Owner 2026-12-19: an icon beside a places caret read as an odd, unlabelled button group.
    assert.deepStrictEqual(
      changesCard.actions.filter(action => action.head === true && action.primary !== true).map(action => [action.id, action.places, action.quiet]),
      [
        ['review', false, true],
        ['graph', false, true],
      ],
    )
  })
})

describe('page.workspace.land', () => {
  it('queues the focused thread through landing.enqueue', () => {
    assert.deepStrictEqual(landCommand.run, { _tag: 'Operation', operation: 'landing.enqueue', input: { source: 'thread', thread: '{threadId}' } })
  })
})
