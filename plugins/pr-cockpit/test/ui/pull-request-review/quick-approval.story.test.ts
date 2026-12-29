import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ReviewSubmission } from '../../../src/domain/pull-request-review.ts'
import { FIXTURE_HEAD_SHA, makePullRequestActivity, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  makeDetailOutcomePage,
  makeFoundActivityPage,
  makeFoundChecksPage,
  makeFoundDetailPage,
  settleDetailReads,
} from '../../support/ui/pull-request-detail-pages.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { taskOf } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

const detail = makePullRequestDetail({ number: 7, headSha: FIXTURE_HEAD_SHA })

const approvalWrite = (commit = FIXTURE_HEAD_SHA): ReviewSubmission => ({
  _tag: 'SubmitReview',
  verdict: 'approve',
  body: '',
  comments: [],
  expectedHeadSha: commit,
})

const baseStory = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(detail),
      activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }),
    })
  })

const refusedQuickApproval = () =>
  Effect.gen(function* () {
    const s = yield* baseStory()

    s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedQuickApproval() }))
    s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA }) }))
    s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedQuickApproval() }))
      .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      .resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
    return s
  })

describe('Pull request panel: quick approval story', () => {
  it.effect('cancels the confirmation when another pull request is opened', () =>
    Effect.gen(function* () {
      const s = yield* baseStory()
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedQuickApproval() }))
      expect(s.model.review.approvalArmedOn).toBe(FIXTURE_HEAD_SHA)
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.review.approvalArmedOn).toBeNull()
      settleDetailReads(s, {
        detail: makeFoundDetailPage(makePullRequestDetail({ number: 8, headSha: FIXTURE_HEAD_SHA })),
        activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }),
      })
    }),
  )

  it.effect('does not end a load without a diff when a detail read already in flight lands while the refresh still runs', () =>
    Effect.gen(function* () {
      const s = yield* refusedQuickApproval()
      expect(s.model.heldHead).toBe(pushedHead)
      s.send(PullRequestDetailPanelMessage.TickedDetailTimer())
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedLoadNewCommits() }))
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/RefreshPullRequest')).toBe(true)
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      expect(s.model.loadingNewCommits).toBe(true)
      expect(s.model.heldHead).toBe(pushedHead)
      expect(taskOf(s.model.review, 'summary')?.failure).toEqual({ _tag: 'HeadMoved', headSha: pushedHead })
      expect(s.model.detailReadAsked).toBe(true)
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }),
      })

      const failed = yield* refusedQuickApproval()
      failed.send(PullRequestDetailPanelMessage.TickedDetailTimer())
      failed.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedLoadNewCommits() }))
      expect(failed.current.pending.some(entry => entry.command.name === 'pr-cockpit/RefreshPullRequest')).toBe(true)
      failed.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.FailedReadPullRequestDetail({
          failure: new PullRequestDetailUnreadable({ message: 'the connection dropped' }),
        }),
      )
      expect(failed.model.loadingNewCommits).toBe(true)
      expect(failed.model.heldHead).toBe(pushedHead)
      expect(taskOf(failed.model.review, 'summary')?.failure).toEqual({ _tag: 'HeadMoved', headSha: pushedHead })
      expect(failed.model.loadFailure).toBeNull()
      failed.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      expect(failed.model.loadingNewCommits).toBe(false)
      expect(failed.model.loadFailure).toBe('the connection dropped')
      settleDetailReads(failed, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }),
      })
    }),
  )

  it.effect('ends a load without a diff that answers with a failure and says why', () =>
    Effect.gen(function* () {
      const s = yield* refusedQuickApproval()
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedLoadNewCommits() }))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })),
        }),
      )
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeDetailOutcomePage({ _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'rate limited' }),
        }),
      )
      expect(s.model.loadingNewCommits).toBe(false)
      expect(s.model.loadFailure).toBe('GitHub could not be read: rate limited')
      expect(s.model.detailReadAsked).toBe(false)
    }),
  )
})
