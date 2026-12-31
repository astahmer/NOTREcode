// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { slotItemChild } from '@notrecode/web-plugin/slot-items'
import { Effect, Schema } from 'effect'
import type { Review } from '../src/contracts.ts'
import { reviewCardItem, reviewPageCommands } from '../src/ui-metadata.ts'
import { AddReviewComment, DecideReview, LoadReview, ReviewCardMessage, ReviewCardNoDeps } from '../src/ui/review-card.ts'

/**
 * The review card in a thread's body: the thread's newest review, its diff, a line comment and the decision. The card
 * owns its review and drafts, so two thread tabs keep their own; the page's `page.reviews.*` commands call the same
 * operations as its buttons.
 */

const review = (threadId: string, over: Partial<Review> = {}): Review => ({
  id: `review-${threadId}`,
  runId: `run-${threadId}`,
  threadId,
  agent: 'builder',
  mode: 'human',
  status: 'pending',
  round: 1,
  createdAt: 0,
  decidedAt: null,
  decidedBy: null,
  note: null,
  summary: 'Added the helper.',
  changes: {
    source: 'jj',
    truncated: false,
    files: [
      {
        path: 'src/add.ts',
        oldPath: null,
        status: 'modified',
        additions: 1,
        deletions: 0,
        binary: false,
        hunks: [
          {
            header: '@@ -1 +1,2 @@',
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 2,
            lines: [
              { kind: 'context', text: 'export {}', oldLine: 1, newLine: 1 },
              { kind: 'add', text: 'export const add = 1', oldLine: null, newLine: 2 },
            ],
          },
        ],
      },
    ],
  },
  commands: [{ command: 'pnpm test', isTest: true, exitCode: 0 }],
  comments: [],
  reviewer: null,
  agentVerdict: null,
  integration: null,
  ...over,
})

const part = (name: string) => Locator.attr('data-review-part', name)
const action = (name: string) => Locator.attr('data-review-action', name)
const card = (id: string) => Locator.attr('data-review-card', id)

const DecideArgs = Schema.Struct({ reviewId: Schema.String, decision: Schema.String, text: Schema.String })
const CommentArgs = Schema.Struct({
  reviewId: Schema.String,
  draft: Schema.Struct({ file: Schema.String, line: Schema.Int, side: Schema.String, text: Schema.String }),
})

const pendingNamed = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }> }, name: string) =>
  s.pending.filter(entry => entry.command.name === name).map(entry => entry.command.args)

const opened = (threadId: string, over: Partial<Review> = {}) =>
  Effect.map(HtmlScene.make(ReviewCardNoDeps, {}), s => s.resolve(LoadReview, ReviewCardMessage.Loaded({ threadId, review: review(threadId, over) })))

describe('the review card', () => {
  it('is a thread body item and declares its three decisions as page commands', () => {
    assert.strictEqual(reviewCardItem.slot, 'thread.body')
    assert.strictEqual(reviewCardItem.source.module, '@notrecode/reviews/ui/review-card')
    assert.deepStrictEqual(
      reviewPageCommands.map(command => `${command.id} ${command.run.operation}${'destructive' in command ? ' destructive' : ''}`),
      ['page.reviews.accept reviews.accept', 'page.reviews.requestchanges reviews.requestChanges', 'page.reviews.reject reviews.reject destructive'],
    )
  })

  it.effect('draws review.card.actions items with the review params and passes their events on', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'review.card.actions' ? [{ id: 'demo.action' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* opened('t1')
      s.expect(Locator.attr('data-slot-item', 'demo.action')).toExist()
      const params = { threadId: 't1', runId: 'run-t1', reviewId: 'review-t1', project: '', status: 'pending' }
      const asked = IslandEvents.OpenPanel({ kind: 'viewer', params: { source: 'changeset:t1' } })
      s.childEmit(slotItemChild('review.card.actions', 'demo.action', params), 'review-t1:demo.action', asked).emitted(asked)
    }).pipe(Effect.scoped),
  )

  it.effect('draws nothing for a thread without a review', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ReviewCardNoDeps, {})).resolve(LoadReview, ReviewCardMessage.Loaded({ threadId: 't1', review: null }))
      s.expect(Locator.attr('data-review-card', 'none')).toHaveAttribute('hidden', '')
    }),
  )

  it.effect('hides a stored review with no changed files', () =>
    Effect.gen(function* () {
      const s = yield* opened('t1', { changes: { source: 'none', truncated: false, files: [] } })
      s.expect(card('none')).toHaveAttribute('hidden', '')
    }),
  )

  it.effect('is one collapsed row by default; expanded, its answer is Markdown with folded commands and diff', () =>
    Effect.gen(function* () {
      const s = yield* opened('t1', { summary: '## Notes\n\nAdded **the** helper.\n\n- one\n- two' })
      s.expect(card('review-t1')).toHaveAttribute('data-expanded', 'false')
      s.expect(part('title')).toHaveText('Review · builder')
      s.expect(part('status')).toHaveText('waiting for you')
      s.expect(part('stats')).toHaveText('1 file · +1 −0')
      s.expect(action('accept')).toExist()
      s.expect(action('reject')).toExist()
      s.expect(part('toggle')).toHaveAttribute('aria-expanded', 'false')
      s.expect(part('summary')).toBeAbsent()
      s.expect(part('commands-toggle')).toBeAbsent()
      s.expect(part('diff-toggle')).toBeAbsent()
      s.expect(part('changes')).toBeAbsent()

      s.click(part('toggle'))
      s.expect(card('review-t1')).toHaveAttribute('data-expanded', 'true')
      s.expect(part('toggle')).toHaveAttribute('aria-expanded', 'true')
      s.expect(part('summary')).toExist()
      s.expect(Locator.attr('data-markdown-heading', '2')).toHaveText('Notes')
      s.expect(part('commands-toggle')).toHaveText('1 command · 1 test')
      s.expect(part('commands')).toBeAbsent()
      s.click(part('commands-toggle'))
      s.expect(part('commands')).toExist()
      s.expect(Locator.inside(part('commands'), Locator.tag('code'))).toHaveText('pnpm test')
      s.expect(part('diff-toggle')).toHaveText('Changes · 1 file · +1 −0')
      s.expect(part('diff')).toBeAbsent()
      s.click(part('diff-toggle'))
      s.expect(part('diff')).toExist()
      s.expect(Locator.attr('data-line', 'src/add.ts:2')).toHaveAttribute('data-kind', 'add')
      s.expect(part('changes')).toExist()
      s.expect(action('changes')).toHaveAttribute('disabled', '')
    }),
  )

  it.effect('a decided review is the same collapsed row without buttons', () =>
    Effect.gen(function* () {
      const s = yield* opened('t1', { status: 'accepted', decidedBy: 'ana', decidedAt: 1 })
      s.expect(card('review-t1')).toHaveAttribute('data-expanded', 'false')
      s.expect(part('decided')).toHaveText('accepted by ana')
      s.expect(action('accept')).toBeAbsent()
      s.expect(action('reject')).toBeAbsent()
      s.click(part('toggle'))
      s.expect(part('changes')).toBeAbsent()
      s.expect(action('changes')).toBeAbsent()
      s.expect(part('summary')).toExist()
      s.expect(part('diff-toggle')).toExist()
    }),
  )

  it.effect('the diff, the commands and the decision buttons; Accept calls reviews.accept once', () =>
    Effect.gen(function* () {
      const s = yield* opened('t1')
      s.expect(part('title')).toHaveText('Review · builder')
      s.expect(part('status')).toHaveText('waiting for you')
      s.click(part('toggle'))
      s.click(part('commands-toggle'))
      s.expect(Locator.inside(part('commands'), Locator.tag('code'))).toHaveText('pnpm test')
      s.click(part('diff-toggle'))
      s.expect(Locator.attr('data-line', 'src/add.ts:2')).toHaveAttribute('data-kind', 'add')
      s.expect(action('changes')).toHaveAttribute('disabled', '')
      s.click(action('accept'))
      assert.deepStrictEqual(
        pendingNamed(s, 'review-card/DecideReview').map(args => Schema.decodeUnknownSync(DecideArgs)(args)),
        [{ reviewId: 'review-t1', decision: 'accept', text: '' }],
      )
      s.expect(action('reject')).toHaveAttribute('aria-busy', 'true')
      s.resolve(DecideReview, ReviewCardMessage.Answered({ review: review('t1', { status: 'accepted', decidedBy: 'ana', decidedAt: 1 }) }))
      s.expect(part('decided')).toHaveText('accepted by ana')
      s.expect(action('accept')).toBeAbsent()
      s.expect(action('reject')).toBeAbsent()
    }),
  )

  it.effect('a line number opens a comment; Add comment sends the typed text on that line', () =>
    Effect.gen(function* () {
      const s = yield* opened('t1')
      s.click(part('toggle'))
      s.click(part('diff-toggle'))
      s.click(Locator.attr('aria-label', 'Comment on src/add.ts:2'))
      s.type(part('comment-draft'), 'name it')
      s.click(action('comment-add'))
      assert.deepStrictEqual(
        pendingNamed(s, 'review-card/AddReviewComment').map(args => Schema.decodeUnknownSync(CommentArgs)(args)),
        [{ reviewId: 'review-t1', draft: { file: 'src/add.ts', line: 2, side: 'new', text: 'name it' } }],
      )
      s.resolve(AddReviewComment, ReviewCardMessage.Commented({ review: review('t1') }))
      s.expect(part('comment-draft')).toBeAbsent()
    }),
  )

  it.effect('a failed decision says why and frees the buttons', () =>
    Effect.gen(function* () {
      const s = yield* opened('t1')
      s.click(action('reject'))
      s.resolve(DecideReview, ReviewCardMessage.Failed({ message: 'the review was decided already', tag: 'ReviewClosed' }))
      s.expect(part('error')).toHaveText('the review was decided already')
      s.expect(Locator.attr('data-review-card', 'review-t1')).toHaveAttribute('data-error-tag', 'ReviewClosed')
      s.expect(action('reject')).toHaveAttribute('disabled', false)
    }),
  )

  it.effect('two cards on two threads keep their own drafts and decisions', () =>
    Effect.gen(function* () {
      const first = yield* opened('t1')
      const second = yield* opened('t2')
      first.click(part('toggle'))
      second.click(part('toggle'))
      first.type(part('changes'), 'rename the helper')
      first.expect(action('changes')).toHaveAttribute('disabled', false)
      second.expect(part('changes')).toHaveValue('')
      second.expect(action('changes')).toHaveAttribute('disabled', '')
      first.click(action('changes'))
      assert.deepStrictEqual(
        pendingNamed(first, 'review-card/DecideReview').map(args => Schema.decodeUnknownSync(DecideArgs)(args)),
        [{ reviewId: 'review-t1', decision: 'changes', text: 'rename the helper' }],
      )
      assert.deepStrictEqual(pendingNamed(second, 'review-card/DecideReview'), [])
      second.expect(action('accept')).toHaveAttribute('aria-busy', false)
      first.resolve(DecideReview, ReviewCardMessage.Answered({ review: review('t1', { status: 'changes-requested', decidedBy: 'ana', decidedAt: 1 }) }))
      second.expect(action('accept')).toExist()
    }),
  )
})
