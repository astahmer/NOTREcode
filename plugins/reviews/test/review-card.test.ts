import { assert, describe, it } from '@effect/vitest'
import { TuiContributions } from '@notrecode/cli-plugin/tui'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { reviewCard, reviewPageCommands } from '../src/ui-metadata.ts'

/**
 * The review waiting for a decision is a context card the reviews plugin declares, not a card the TUI or the web shell
 * hard-codes: its actions are page commands that run `reviews.accept`, `reviews.requestChanges` and `reviews.reject`.
 */
const review = { id: 'r1', runId: 'run1', threadId: 't1', agent: 'coder', mode: 'human', status: 'pending', round: 2, createdAt: 1, files: 3, comments: 0 }

describe('the Review card', () => {
  it('decodes as UI contributions, with page commands its actions name', () => {
    for (const entry of [reviewCard, ...reviewPageCommands]) assert.isTrue(Schema.is(UiContribution)(entry), entry.id)
    const commands = new Set(reviewPageCommands.map(command => command.id))
    for (const action of reviewCard.actions) assert.isTrue(commands.has(action.command), action.command)
  })

  it('needs the person while a review waits, and each decision carries its review id', () => {
    const view = ContextCards.view({ card: reviewCard, answer: { review }, threadId: 't1', now: 0 })
    assert.strictEqual(view?.needs, 'coder · round 2 · 3 files · 0 comments')
    assert.deepStrictEqual(
      view?.actions.map(action => [action.command, action.input]),
      [
        ['page.reviews.accept', { reviewId: 'r1' }],
        ['page.reviews.requestchanges', { reviewId: 'r1' }],
        ['page.reviews.reject', { reviewId: 'r1' }],
      ],
    )
  })

  it('writes singular file and comment counts on the context card', () => {
    const view = ContextCards.view({ card: reviewCard, answer: { review: { ...review, files: 1, comments: 1 } }, threadId: 't1', now: 0 })
    assert.strictEqual(view?.needs, 'coder · round 2 · 1 file · 1 comment')
    assert.strictEqual(view?.summary, '1 file · 1 comment')
  })

  it("is the TUI's thread card, whose ctrl+1 accepts the review it names", () => {
    const view = ContextCards.view({ card: reviewCard, answer: { review }, threadId: 't1', now: 0 })
    if (view === null) return assert.fail('no card')
    assert.strictEqual(TuiContributions.slotOf(view), 'tui.thread.card')
    const [accept] = view.actions
    const command = TuiContributions.commands(reviewPageCommands).find(each => each.id === accept?.command)
    if (accept === undefined || command === undefined) return assert.fail('no accept command')
    assert.deepStrictEqual(TuiContributions.input({ command, threadId: 't1', given: accept.input }), { reviewIds: ['r1'] })
  })

  it('says nothing while no review waits', () => {
    assert.isNull(ContextCards.view({ card: reviewCard, answer: { review: null }, threadId: 't1', now: 0 }))
  })

  it('runs each decision on the review the card names', () => {
    assert.deepStrictEqual(
      reviewPageCommands.map(command => [command.id, command.run]),
      [
        ['page.reviews.accept', { _tag: 'Operation', operation: 'reviews.accept', input: { reviewIds: ['{input.reviewId}'] } }],
        [
          'page.reviews.requestchanges',
          { _tag: 'Operation', operation: 'reviews.requestChanges', input: { reviewId: '{input.reviewId}', text: '{input.text}' } },
        ],
        ['page.reviews.reject', { _tag: 'Operation', operation: 'reviews.reject', input: { reviewId: '{input.reviewId}', reason: '{input.reason}' } }],
      ],
    )
  })
})
