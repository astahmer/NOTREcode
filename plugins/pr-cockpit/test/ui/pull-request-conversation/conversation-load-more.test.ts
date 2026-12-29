import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import { conversationEntriesOf } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import { makePullRequestActivity, makePullRequestComment, makeReviewThread, makeSubmittedReview } from '../../support/pull-request-fixtures.ts'
import {
  conversationMoreSentence,
  conversationMissingAt,
  conversationMissingIndex,
  conversationFocusAfterLoad,
  loadedRemarkFocusIsFree,
  panelLoadMoreHasFocus,
} from '../../../src/ui/pull-request-conversation/conversation-load-more.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import type { ConversationOrder } from '../../../src/ui/pull-request-conversation/conversation-choice.ts'

const comment = (id: string, createdAt: string) => makePullRequestComment({ id, createdAt })

const baseActivity = (overrides: Partial<PullRequestActivity> = {}) =>
  makePullRequestActivity({
    comments: [comment('c1', '2026-12-13T09:00:00Z'), comment('c2', '2026-12-13T10:00:00Z')],
    ...overrides,
  })

describe('conversation load more', () => {
  it('says the missing remarks boundary is after the earliest last read item of the truncated kinds, in time', () => {
    const cutComments = baseActivity({ truncated: true, commentsTruncated: true, commentsTotalCount: 5 })
    expect(conversationMissingAt(cutComments)).toBe(DateTime.makeUnsafe('2026-12-13T10:00:00Z').epochMilliseconds)

    const cutBoth = baseActivity({
      reviews: [makeSubmittedReview({ id: 'r1', createdAt: '2026-12-13T11:00:00Z' })],
      truncated: true,
      commentsTruncated: true,
      reviewsTruncated: true,
      commentsTotalCount: 5,
      reviewsTotalCount: 2,
    })
    expect(conversationMissingAt(cutBoth)).toBe(DateTime.makeUnsafe('2026-12-13T10:00:00Z').epochMilliseconds)

    const cutReviews = baseActivity({
      comments: [comment('c1', '2026-12-13T09:00:00Z')],
      reviews: [makeSubmittedReview({ id: 'r1', createdAt: '2026-12-13T11:00:00Z' })],
      truncated: true,
      commentsTruncated: false,
      reviewsTruncated: true,
      reviewsTotalCount: 2,
    })
    expect(conversationMissingAt(cutReviews)).toBe(DateTime.makeUnsafe('2026-12-13T11:00:00Z').epochMilliseconds)

    expect(conversationMissingAt(baseActivity())).toBeNull()
  })

  it('places the line after the last read item oldest first, and on the other side of it newest first', () => {
    const cut = baseActivity({
      reviews: [makeSubmittedReview({ id: 'r1', createdAt: '2026-12-13T11:00:00Z' })],
      truncated: true,
      commentsTruncated: true,
      commentsTotalCount: 5,
    })
    const entries = conversationEntriesOf(cut)
    expect(entries.map(entry => entry._tag)).toEqual(['Comment', 'Comment', 'Review'])
    expect(conversationMissingIndex(cut, entries, 'oldest')).toBe(2)
    expect(conversationMissingIndex(cut, entries.toReversed(), 'newest')).toBe(1)
  })

  it('takes the new remark nearest the place of the button: first new shown oldest first, last new shown newest first', () => {
    const oldComment = comment('old', '2026-12-13T09:00:00Z')
    const olderNew = comment('older-new', '2026-12-13T10:00:00Z')
    const newerNew = comment('newer-new', '2026-12-13T11:00:00Z')
    const oldActivity = baseActivity({ comments: [oldComment] })
    const newActivity = baseActivity({ comments: [oldComment, olderNew, newerNew] })
    const focusOf = (order: ConversationOrder) =>
      conversationFocusAfterLoad({
        oldActivity,
        newActivity,
        order,
        filters: {},
        showAll: false,
        revealed: [],
        touchedHere: [],
        review: initialReviewState,
        handoffView: null,
      })
    expect(focusOf('oldest')).toEqual({ _tag: 'Remark', id: 'older-new' })
    expect(focusOf('newest')).toEqual({ _tag: 'Remark', id: 'older-new' })
  })

  it('moves focus for a loaded remark only when the active element is the body or this panel’s Load more button', () => {
    const panelKey = 'github.com/octo-org/octo-repo#7'
    const otherPanelKey = 'github.com/octo-org/octo-repo#8'
    const body = {}
    const reply = { getRootNode: () => ({ body }), getAttribute: () => null }
    const button = { getAttribute: (name: string) => (name === 'data-pr-load-more' ? panelKey : null) }
    const otherButton = { getAttribute: (name: string) => (name === 'data-pr-load-more' ? otherPanelKey : null) }
    expect(loadedRemarkFocusIsFree(panelKey, undefined)).toBe(true)
    expect(loadedRemarkFocusIsFree(panelKey, { activeElement: null, body })).toBe(true)
    expect(loadedRemarkFocusIsFree(panelKey, { activeElement: body, body })).toBe(true)
    expect(loadedRemarkFocusIsFree(panelKey, { activeElement: reply, body })).toBe(false)
    expect(loadedRemarkFocusIsFree(panelKey, { activeElement: button, body })).toBe(true)
    expect(loadedRemarkFocusIsFree(panelKey, { activeElement: otherButton, body })).toBe(false)
    expect(panelLoadMoreHasFocus(panelKey, undefined)).toBe(false)
    expect(panelLoadMoreHasFocus(panelKey, { activeElement: button, body })).toBe(true)
    expect(panelLoadMoreHasFocus(panelKey, { activeElement: otherButton, body })).toBe(false)
  })

  it('words the numbers for discussions and comments, and no numbers for reviews', () => {
    const thread = makeReviewThread()
    expect(
      conversationMoreSentence(
        makePullRequestActivity({
          threads: [thread],
          truncated: true,
          threadsTruncated: true,
          threadsTotalCount: 412,
        }),
      ),
    ).toBe('1 of 412 discussions read.')
    expect(
      conversationMoreSentence(
        baseActivity({
          truncated: true,
          commentsTruncated: true,
          commentsTotalCount: 12,
        }),
      ),
    ).toBe('2 of 12 comments read.')
    expect(
      conversationMoreSentence(
        baseActivity({
          truncated: true,
          commentsTruncated: false,
          reviewsTruncated: true,
          reviewsTotalCount: 31,
        }),
      ),
    ).toBe('Some reviews were not read.')
  })
})
