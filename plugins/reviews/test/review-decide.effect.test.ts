// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { ReviewSummary } from '../src/contracts.ts'
import { Load, ReviewDecideMessage, ReviewDecideNoDeps } from '../src/ui/review-decide.ts'

/**
 * The decide sheet inside the code viewer (`viewer.review`): a review waiting for a decision, how much of its diff
 * was read, the tests it ran, and the three human decisions as page commands — Request changes needs its text.
 */

const summary = (over: Partial<ReviewSummary> = {}): ReviewSummary => ({
  id: 'r1',
  runId: 'run1',
  threadId: 't1',
  agent: 'builder',
  project: null,
  mode: 'human',
  status: 'pending',
  round: 1,
  createdAt: 1,
  files: 2,
  additions: 3,
  deletions: 1,
  comments: 0,
  tests: { count: 2, passed: true },
  decidedAt: null,
  decidedBy: null,
  ...over,
})

const action = (name: string) => Locator.attr('data-review-decide-action', name)

const opened = (review: ReviewSummary | null, viewed: number | null = 0, files = 0) =>
  Effect.map(HtmlScene.make(ReviewDecideNoDeps, {}), s =>
    s.resolve(Load, ReviewDecideMessage.Loaded({ threadId: '', review, progress: viewed === null ? null : { viewed, files } })),
  )

describe('the review decide sheet', () => {
  it.effect('shows the progress, the tests and emits the three page commands', () =>
    Effect.gen(function* () {
      const s = yield* opened(summary(), 1, 2)
      s.expect(Locator.attr('data-review-decide-viewed')).toHaveText('1 of 2 files viewed')
      s.expect(Locator.attr('data-review-decide-tests')).toHaveText('2 tests passed')
      s.expect(action('requestchanges')).toHaveAttribute('disabled', '')
      s.type(Locator.attr('data-review-decide-text'), 'rename the helper')
      s.expect(action('requestchanges')).toHaveAttribute('disabled', false)
      s.click(action('requestchanges')).emitted(
        IslandEvents.RunCommand({ command: 'reviews.requestchanges', input: { reviewId: 'r1', text: 'rename the helper' } }),
      )
      s.click(action('accept')).emitted(IslandEvents.RunCommand({ command: 'reviews.accept', input: { reviewIds: ['r1'] } }))
      s.click(action('reject')).emitted(IslandEvents.RunCommand({ command: 'reviews.reject', input: { reviewId: 'r1' } }))
    }),
  )

  it.effect('says the tests failed when one did, and nothing ran when none did', () =>
    Effect.gen(function* () {
      const failed = yield* opened(summary({ tests: { count: 1, passed: false } }), 0, 1)
      failed.expect(Locator.attr('data-review-decide-tests')).toHaveText('1 test failed')
      const none = yield* opened(summary({ tests: { count: 0, passed: null } }), 0, 1)
      none.expect(Locator.attr('data-review-decide-tests')).toHaveText('No tests')
    }),
  )

  it.effect('says unknown, never none, for totals it could not read, and still offers the decision', () =>
    Effect.gen(function* () {
      const s = yield* opened(summary({ tests: null }), null)
      s.expect(Locator.attr('data-review-decide-tests')).toHaveText('Tests unknown: this review kept no totals')
      s.expect(Locator.attr('data-review-decide-viewed')).toHaveText('Files viewed unknown: the diff could not be read')
      s.expect(action('accept')).toExist()
    }),
  )

  it.effect('reads the review again when the thread’s card moves, so a decided one leaves', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ReviewDecideNoDeps, {})
      s.resolve(Load, ReviewDecideMessage.Loaded({ threadId: 't1', review: summary(), progress: { viewed: 1, files: 2 } }))
      s.send(ReviewDecideMessage.Refreshed())
      s.resolve(Load, ReviewDecideMessage.Loaded({ threadId: 't1', review: null, progress: null }))
      assert.isNull(s.model.review)
    }),
  )

  it.effect('with no pending review says so and shows no buttons', () =>
    Effect.gen(function* () {
      const s = yield* opened(null)
      s.expect(Locator.attr('data-review-decide', 'none')).toHaveText('No review waits for a decision.')
      s.expect(Locator.attr('data-review-decide-action')).toBeAbsent()
    }),
  )
})
