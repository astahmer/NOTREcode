import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import { makePullRequestDetail, makePullRequestFile, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { PullRequestDetailPanel, ReadPullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request' })
const anchor = { path: 'src/queue.ts', start: null, end: { side: 'new' as const, line: 2 } }
const firstAnchor = { path: 'src/queue.ts', start: null, end: { side: 'new' as const, line: 1 } }
const quote = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), anchor) ?? { before: null, lines: [''], after: null }
const firstQuote = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), firstAnchor) ?? { before: null, lines: [''], after: null }
const comment = { anchor, quote, body: 'Why open?' }
const firstComment = { anchor: firstAnchor, quote: firstQuote, body: 'What is this?' }
const drafts = { ...noReviewDrafts, comments: [firstComment, comment] }

const story = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: [] })
  })

describe('a discard question on a moving panel', () => {
  it.effect('clears the question on another pull request and a late confirm discards nothing', () =>
    Effect.gen(function* () {
      const s = yield* story()
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.RestoredDrafts({ drafts, setAsideAs: null }) }))
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedDiscardKeptComments() }))
      expect(s.model.review.discardQuestion).toEqual({ asked: [firstComment, comment], open: true })

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: {} }))
      expect(s.model.target).toBeNull()
      expect(s.model.review.discardQuestion).toBeNull()
      s.send(
        PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
          params: writePullRequestPanelParams(otherTarget),
        }),
      )
      expect(s.model.target?.number).toBe(8)
      expect(s.model.review.discardQuestion).toBeNull()
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ConfirmedDiscardKeptComments() }))
      expect(s.model.review.drafts.comments).toEqual([firstComment, comment])
      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), linkedThreads: [] })
    }),
  )

  it.effect('keeps the question when the same pull request is read again', () =>
    Effect.gen(function* () {
      const s = yield* story()
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.RestoredDrafts({ drafts, setAsideAs: null }) }))
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedDiscardKeptComments() }))
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      expect(s.model.review.discardQuestion).toEqual({ asked: [firstComment, comment], open: true })
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: [] })
    }),
  )
})
