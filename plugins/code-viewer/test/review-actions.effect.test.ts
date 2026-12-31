// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { seeDiffAction } from '../src/review-actions.ts'
import { Message, ReadParams, SeeDiffNoDeps } from '../src/ui/see-diff.ts'

/**
 * "See diff" on a review's card (`review.card.actions`): code-viewer's item opens the thread's change set in the code
 * viewer, so a person deciding on a review reaches the diff from the card, on a phone too.
 */

const button = Locator.attr('data-action', 'see-diff')

describe('the review card See diff action', () => {
  it('is a review.card.actions slot item whose island is the viewer see-diff button', () => {
    assert.isTrue(Schema.is(UiContribution)(seeDiffAction))
    assert.strictEqual(seeDiffAction.slot, 'review.card.actions')
    assert.strictEqual(seeDiffAction.source._tag, 'Island')
    assert.strictEqual(seeDiffAction.source._tag === 'Island' ? seeDiffAction.source.module : '', '@notrecode/code-viewer/ui/see-diff')
  })

  it.effect('a press opens the viewer on the thread change set the card handed over', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SeeDiffNoDeps, {})
      s.resolve(ReadParams, Message.Params({ threadId: 't1' }))
      s.expect(button).toHaveText('See changes')
      s.click(button).emitted(IslandEvents.OpenPanel({ kind: 'viewer', params: { source: 'changeset:t1' } }))
    }),
  )
})
