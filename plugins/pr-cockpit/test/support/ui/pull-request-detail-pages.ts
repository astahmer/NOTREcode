import type { Steps } from '@effect/ui/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { DateTime, Schema } from 'effect'
import type { PullRequestChecksOutput } from '../../../src/contracts/pull-request-checks-contract.ts'
import type { PullRequestDetailOutput } from '../../../src/contracts/pull-request-detail-contract.ts'
import type { ForgeCapabilities } from '../../../src/domain/forge-capabilities.ts'
import { makePullRequestChecks } from '../../../src/domain/pull-request-checks.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestTimeline } from '../../../src/domain/pull-request-timeline.ts'
import type { PullRequestCheck } from '../../../src/domain/pull-request-checks.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import {
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestLinkedThreads,
  RestoreReviewDrafts,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import type { PullRequestDetailPanel } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { tabTitleOf } from '../../../src/ui/pull-request-detail/pull-request-detail-view.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import type { PullRequestActivityPage } from '../../../src/ui/queries/get-pull-request-activity.ts'
import { PullRequestTimelineUnreadable } from '../../../src/ui/queries/get-pull-request-timeline.ts'
import type { PullRequestTimelinePage } from '../../../src/ui/queries/get-pull-request-timeline.ts'
import { ReadPullRequestTimeline } from '../../../src/ui/pull-request-timeline/timeline-commands.ts'
import type { PullRequestChecksPage, PullRequestChecksUnreadable } from '../../../src/ui/queries/get-pull-request-checks.ts'
import type { PullRequestDetailPage, PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
import type { PullRequestLinkedThreadsUnreadable } from '../../../src/ui/queries/list-pull-request-linked-threads.ts'
import { FIXTURE_HEAD_SHA, makePullRequestActivity, makePullRequestTimeline } from '../pull-request-fixtures.ts'
import { PAGE_RECEIVED_AT } from './pull-request-list-pages.ts'

export const GITHUB_CAPABILITIES: ForgeCapabilities = { actions: ['merge', 'ready', 'close', 'reopen', 'revert'], mergeMethods: ['merge', 'squash', 'rebase'] }

export const makeFoundDetailPage = (
  detail: PullRequestDetail,
  receivedAtMillis: number = PAGE_RECEIVED_AT,
  capabilities: ForgeCapabilities = GITHUB_CAPABILITIES,
): PullRequestDetailPage => ({
  answer: {
    _tag: 'Found',
    detail,
    forgeName: 'GitHub',
    capabilities,
    fetchedAt: DateTime.makeUnsafe(receivedAtMillis),
  },
  receivedAtMillis,
})

export const makeDetailOutcomePage = (answer: PullRequestDetailOutput): PullRequestDetailPage => ({ answer, receivedAtMillis: PAGE_RECEIVED_AT })

export const makeFoundChecksPage = (
  checks: ReadonlyArray<PullRequestCheck>,
  headSha = FIXTURE_HEAD_SHA,
  fetchedAtMillis: number = PAGE_RECEIVED_AT,
): PullRequestChecksPage => ({
  answer: { _tag: 'Found', checks: makePullRequestChecks(headSha, checks), fetchedAt: DateTime.makeUnsafe(fetchedAtMillis) },
  receivedAtMillis: PAGE_RECEIVED_AT,
})

export const makeChecksOutcomePage = (answer: PullRequestChecksOutput): PullRequestChecksPage => ({ answer, receivedAtMillis: PAGE_RECEIVED_AT })

export interface DetailPanelReads {
  readonly detail: PullRequestDetailPage | PullRequestDetailUnreadable
  readonly checks?: PullRequestChecksPage | PullRequestChecksUnreadable
  readonly linkedThreads?: ReadonlyArray<LinkedThread> | PullRequestLinkedThreadsUnreadable
  readonly activity?: PullRequestActivity | undefined
  readonly drafts?: ReviewDrafts | undefined
  readonly setAsideAs?: string | null | undefined
}

export const makeFoundTimelinePage = (timeline: PullRequestTimeline, fetchedAtMillis: number = PAGE_RECEIVED_AT): PullRequestTimelinePage => ({
  answer: { _tag: 'Found', timeline, fetchedAt: DateTime.makeUnsafe(fetchedAtMillis) },
  receivedAtMillis: PAGE_RECEIVED_AT,
})

const TimelineReadArgs = Schema.Struct({ pullRequest: PullRequestTarget, before: Schema.NullOr(Schema.String) })

const settlePendingTimeline = <S extends Steps.Steps<typeof PullRequestDetailPanel>>(
  s: S,
  outcome: PullRequestTimeline | { readonly failure: string } = makePullRequestTimeline(),
): S => {
  const entry = s.pending.find(candidate => candidate.command.name === 'pr-cockpit/ReadPullRequestTimeline')
  if (entry === undefined) {
    return s
  }
  const { pullRequest, before } = Schema.decodeUnknownSync(TimelineReadArgs)(entry.command.args)
  return 'failure' in outcome
    ? s.resolve(
        ReadPullRequestTimeline,
        PullRequestDetailPanelMessage.FailedReadPullRequestTimeline({
          pullRequest,
          before,
          failure: new PullRequestTimelineUnreadable({ message: outcome.failure }),
        }),
      )
    : s.resolve(
        ReadPullRequestTimeline,
        PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({ pullRequest, before, page: makeFoundTimelinePage(outcome) }),
      )
}

const settleOpenedReview = <S extends Steps.Steps<typeof PullRequestDetailPanel>>(s: S, reads: DetailPanelReads): S => {
  const pending = (name: string) => s.pending.some(entry => entry.command.name === name)
  const withActivity = pending('pr-cockpit/ReadPullRequestActivity') ? settleActivityRead(s, reads.activity) : s
  const withTimeline = pending('pr-cockpit/ReadPullRequestTimeline') ? settlePendingTimeline(withActivity) : withActivity
  return pending('pr-cockpit/RestoreReviewDrafts') ? settleDraftsRestored(withTimeline, reads.drafts, reads.setAsideAs ?? null) : withTimeline
}

export const settleDetailReads = <S extends Steps.Steps<typeof PullRequestDetailPanel>>(s: S, reads: DetailPanelReads): S => {
  const threads = reads.linkedThreads ?? []
  const { detail } = reads
  const headSha = 'answer' in detail && detail.answer._tag === 'Found' ? detail.answer.detail.headSha : undefined
  const checks = reads.checks ?? makeFoundChecksPage([], headSha)
  const withThreads =
    '_tag' in threads
      ? s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure: threads }))
      : s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads } }))
  const withChecks =
    '_tag' in checks
      ? withThreads.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.FailedReadPullRequestChecks({ failure: checks }))
      : withThreads.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: checks }))
  const settledReads: DetailPanelReads =
    reads.activity !== undefined || headSha === undefined ? reads : { ...reads, activity: makePullRequestActivity({ headSha }) }
  if ('_tag' in detail) {
    return settleOpenedReview(
      withChecks.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.FailedReadPullRequestDetail({ failure: detail })),
      settledReads,
    )
  }
  const title = tabTitleOf(detail)
  const read = withChecks.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: detail }))
  const titled = title === null || read.current.emitted.length === 0 ? read : read.emitted(IslandEvents.TitleChanged({ title }))
  return settleOpenedReview(titled, settledReads)
}

export const makeFoundActivityPage = (activity: PullRequestActivity, fetchedAtMillis: number = PAGE_RECEIVED_AT): PullRequestActivityPage => ({
  answer: { _tag: 'Found', activity, fetchedAt: DateTime.makeUnsafe(fetchedAtMillis) },
  receivedAtMillis: PAGE_RECEIVED_AT,
})

export const settleActivityRead = <S extends Steps.Steps<typeof PullRequestDetailPanel>>(
  s: S,
  activity: PullRequestActivity = makePullRequestActivity(),
  timeline?: PullRequestTimeline | { readonly failure: string },
  depth?: number,
): S => {
  const withActivity = s.resolve(
    ReadPullRequestActivity,
    PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
      page: makeFoundActivityPage(activity),
      ...(depth === undefined ? null : { depth }),
    }),
  )
  return settlePendingTimeline(withActivity, timeline)
}

export const settleDraftsRestored = <S extends Steps.Steps<typeof PullRequestDetailPanel>>(
  s: S,
  drafts: ReviewDrafts = noReviewDrafts,
  setAsideAs: string | null = null,
): S => s.resolve(RestoreReviewDrafts, reviewing(ReviewMessage.RestoredDrafts({ drafts, setAsideAs })))
