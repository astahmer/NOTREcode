import '../support/no-network.ts'
import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import { makePullRequestActivity, makePullRequestComment, makeReviewThread, makeSubmittedReview } from '../support/pull-request-fixtures.ts'
import { conversationEntriesOf, ReviewThread } from '../../src/domain/pull-request-activity.ts'
import { isReviewWorthSending, PullRequestReviewWrite } from '../../src/domain/pull-request-review.ts'

describe('isReviewWorthSending', () => {
  it.each([
    { verdict: 'approve', body: '', comments: [], worth: true },
    { verdict: 'comment', body: ' ', comments: [], worth: false },
    { verdict: 'comment', body: '', comments: ['one'], worth: true },
    { verdict: 'request-changes', body: '', comments: ['one'], worth: false },
    { verdict: 'request-changes', body: 'Split it.', comments: [], worth: true },
  ] as const)('$verdict with "$body" and $comments.length comments: $worth', ({ worth, ...review }) => {
    expect(isReviewWorthSending(review)).toBe(worth)
  })
})

describe('PullRequestReviewWrite', () => {
  const decodes = Schema.is(PullRequestReviewWrite)
  const comment = { anchor: { path: 'a.ts', start: null, end: { side: 'new', line: 3 } }, body: 'Why?' }
  const review = { _tag: 'SubmitReview', verdict: 'comment', body: '', expectedHeadSha: 'abc' }

  it('refuses a blank comment', () => {
    expect(decodes({ _tag: 'Comment', body: '  \n' })).toBe(false)
  })

  it('takes two inline comments at one place of the diff, as the forge does', () => {
    expect(decodes({ ...review, comments: [comment, { ...comment, body: 'Again' }] })).toBe(true)
  })
})

describe('conversationEntriesOf', () => {
  it('orders everything by time, and leaves out a review that only carries its threads', () => {
    const entries = conversationEntriesOf(
      makePullRequestActivity({
        comments: [makePullRequestComment({ createdAt: '2026-12-13T12:00:00Z' })],
        reviews: [makeSubmittedReview({ createdAt: '2026-12-13T11:00:00Z' }), makeSubmittedReview({ id: 'silent', state: 'commented', body: '' })],
        threads: [makeReviewThread()],
      }),
    )
    expect(entries.map(entry => entry._tag)).toEqual(['Thread', 'Review', 'Comment'])
  })
})

describe('ReviewThread', () => {
  it('still decodes older data that has no start side, and takes one when there', () => {
    const thread = {
      id: 'thread-1',
      path: 'src/queue.ts',
      side: 'new',
      line: 8,
      startLine: 3,
      diffHunk: '@@ -1 +1 @@',
      isResolved: false,
      isOutdated: false,
      viewerCanReply: true,
      viewerCanToggleResolved: true,
      comments: [],
      nextCommentsCursor: null,
    }
    expect(Schema.decodeUnknownSync(ReviewThread)(thread)).toMatchObject({ startLine: 3 })
    expect(Schema.decodeUnknownSync(ReviewThread)({ ...thread, startSide: 'old' })).toMatchObject({ startSide: 'old' })
    expect(Schema.decodeUnknownSync(ReviewThread)({ ...thread, startSide: null })).toMatchObject({ startSide: null })
  })
})
