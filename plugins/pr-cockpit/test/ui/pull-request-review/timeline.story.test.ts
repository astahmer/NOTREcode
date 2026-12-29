import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestDetail,
  makePullRequestTarget,
  makePullRequestTimeline,
  makeTimelineCommit,
} from '../../support/pull-request-fixtures.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { ReadPullRequestCommitFiles } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { defaultConversationChoice } from '../../../src/ui/pull-request-conversation/conversation-choice.ts'
import { ConversationMessage } from '../../../src/ui/pull-request-conversation/conversation-message.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotConversationMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { initialTimelineState } from '../../../src/ui/pull-request-timeline/timeline-state.ts'
import { ReadPullRequestTimeline } from '../../../src/ui/pull-request-timeline/timeline-commands.ts'
import { PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
import { PullRequestTimelineUnreadable } from '../../../src/ui/queries/get-pull-request-timeline.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import {
  makeFoundActivityPage,
  makeFoundChecksPage,
  makeFoundDetailPage,
  makeFoundTimelinePage,
  settleDetailReads,
  settleDraftsRestored,
} from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const sha = '1111111111111111111111111111111111111111'
const detail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: FIXTURE_HEAD_SHA,
  changeSize: { additions: 1, deletions: 0, changedFiles: 1 },
})
const activity = makePullRequestActivity({ headSha: detail.headSha })
const timeline = makePullRequestTimeline({
  events: [makeTimelineCommit({ id: 'commit-1', sha, message: 'Fix the queue', committedAt: '2026-12-10T09:30:00Z' })],
})
const choiceKey = 'conversation-choice:"github.com/octo-org/octo-repo#7"'
const activityPage = () => makeFoundActivityPage(activity)
const loaded = () => {
  const s = Story.make(PullRequestDetailPanel, {})
  return Effect.gen(function* () {
    const story = yield* s

    story.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }),
    )
    settleDetailReads(story, { detail: makeFoundDetailPage(detail), activity })
    story.subscription(choiceKey, gotConversationMessage(ConversationMessage.LoadedConversationChoice({ choice: defaultConversationChoice })))
    return story
  })
}

const filesLoaded = () =>
  Effect.gen(function* () {
    const s = yield* loaded()

    s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
    s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: activityPage() }))
    s.resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: {
          _tag: 'Found',
          files: { headSha: detail.headSha, files: [], truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    )
    if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
      s.resolve(
        ReadPullRequestViewedFiles,
        PullRequestDetailPanelMessage.GotViewedFilesMessage({
          message: ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq: 1,
            afterWrite: 0,
            output: {
              _tag: 'Found',
              viewedFiles: { headSha: detail.headSha, states: {}, truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            },
          }),
        }),
      )
    }
    return s
  })

const conversationWithFiles = () =>
  Effect.gen(function* () {
    const s = yield* filesLoaded()

    s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'conversation' }))
    s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: activityPage() }))
    s.resolve(
      ReadPullRequestTimeline,
      PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({
        pullRequest: target,
        before: null,
        page: makeFoundTimelinePage(timeline),
      }),
    )
    return s
  })

describe('Pull request timeline story', () => {
  it.effect('keeps shownShas when a commit is picked from the conversation with files loaded', () =>
    Effect.gen(function* () {
      const s = yield* conversationWithFiles()
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.OpenedDialog({ dialog: 'submit' }) }))
      const before = [...s.model.review.shownShas]
      expect(before).toEqual([detail.headSha])

      s.send(PullRequestDetailPanelMessage.ClickedTimelineCommit({ sha }))
      expect(s.model.view).toBe('files')
      expect(s.model.commits.chosen).toMatchObject({ _tag: 'Loading', sha })
      expect(s.model.review.shownShas).toEqual(before)

      s.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({
            pullRequest: target,
            sha,
            output: {
              _tag: 'Found',
              commitFiles: { sha, parentSha: null, isMerge: false, files: [], truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            },
          }),
        }),
      )
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: activityPage() }))
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: {
            _tag: 'Found',
            files: { headSha: detail.headSha, files: [], truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      )
      expect(s.model.review.shownShas).toEqual(before)
    }),
  )

  it.effect('does not force a timeline read on the first detail answer, reads a held timeline again after a change, and forces one on refresh', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      s.subscription(choiceKey, gotConversationMessage(ConversationMessage.LoadedConversationChoice({ choice: defaultConversationChoice })))
      const withTimeline = s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'conversation' })).resolve(
        ReadPullRequestTimeline,
        PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({
          pullRequest: target,
          before: null,
          page: makeFoundTimelinePage(timeline),
        }),
      )
      const firstDetail = withTimeline
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
        .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))
      expect(firstDetail.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')).toHaveLength(0)

      const ready = settleDraftsRestored(
        firstDetail
          .resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], detail.headSha) }))
          .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
          .resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: activityPage() })),
      )
      const pushed = { ...detail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', updatedAt: DateTime.makeUnsafe('2026-12-10T11:00:00Z') }
      const changed = ready
        .send(PullRequestDetailPanelMessage.TickedDetailTimer())
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushed, PAGE_RECEIVED_AT + 1000) }),
        )
      expect(changed.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')).toHaveLength(1)

      const settled = changed
        .resolve(
          ReadPullRequestTimeline,
          PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({
            pullRequest: target,
            before: null,
            page: makeFoundTimelinePage(timeline),
          }),
        )
        .resolve(
          ReadPullRequestActivity,
          PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
            page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushed.headSha })),
          }),
        )
      const refreshed = settled
        .send(PullRequestDetailPanelMessage.ClickedRefresh())
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      expect(refreshed.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')).toHaveLength(1)
      settleDetailReads(refreshed, {
        detail: makeFoundDetailPage(pushed, PAGE_RECEIVED_AT + 2000),
        activity: makePullRequestActivity({ headSha: pushed.headSha }),
      })
    }),
  )

  it.effect('starts one timeline read when the detail becomes readable after both detail and timeline failed', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      s.subscription(choiceKey, gotConversationMessage(ConversationMessage.LoadedConversationChoice({ choice: defaultConversationChoice })))
      const opened = s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'conversation' }))
      const timelineFailed = opened.resolve(
        ReadPullRequestTimeline,
        PullRequestDetailPanelMessage.FailedReadPullRequestTimeline({
          pullRequest: target,
          before: null,
          failure: new PullRequestTimelineUnreadable({ message: 'timeline away' }),
        }),
      )
      const detailFailed = timelineFailed.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.FailedReadPullRequestDetail({ failure: new PullRequestDetailUnreadable({ message: 'detail away' }) }),
      )
      const readingDetail = detailFailed.send(PullRequestDetailPanelMessage.TickedDetailTimer())
      expect(readingDetail.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestDetail')).toHaveLength(1)
      const detailFound = readingDetail
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
        .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))
      expect(detailFound.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')).toHaveLength(1)
      expect(detailFound.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')?.command.args).toEqual({
        pullRequest: target,
        before: null,
      })
      settleDraftsRestored(
        detailFound
          .resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], detail.headSha) }))
          .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
          .resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: activityPage() }))
          .resolve(
            ReadPullRequestTimeline,
            PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({
              pullRequest: target,
              before: null,
              page: makeFoundTimelinePage(timeline),
            }),
          ),
      )
    }),
  )

  it.effect('reads the timeline again from the newest page when a changed detail arrives during a read', () =>
    Effect.gen(function* () {
      const s = yield* loaded()
      const opened = s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'conversation' }))
      const firstTimeline = opened.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')
      expect(firstTimeline).toBeDefined()
      const pushed = { ...detail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', updatedAt: DateTime.makeUnsafe('2026-12-10T11:00:00Z') }
      const changed = opened
        .send(PullRequestDetailPanelMessage.TickedDetailTimer())
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushed, PAGE_RECEIVED_AT + 1000) }),
        )
      const restarted = changed.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')
      expect(restarted).toBeDefined()
      expect(restarted).not.toBe(firstTimeline)
      expect(restarted?.command.args).toEqual({ pullRequest: target, before: null })
      const withTimeline = changed.resolve(
        ReadPullRequestTimeline,
        PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({
          pullRequest: target,
          before: null,
          page: makeFoundTimelinePage(timeline),
        }),
      )
      withTimeline.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushed.headSha })),
        }),
      )
    }),
  )

  it.effect('puts the timeline back to unread when another pull request opens in the panel', () =>
    Effect.gen(function* () {
      const s = yield* conversationWithFiles()
      expect(s.model.timeline.read._tag).toBe('Found')
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.timeline).toEqual(initialTimelineState)
      const otherDetail = makePullRequestDetail({ number: 8, title: detail.title, headSha: detail.headSha })
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(otherDetail) })).emitted(
        IslandEvents.TitleChanged({ title: '#8 Add the merge queue' }),
      )
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], detail.headSha) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity()) }),
      )
    }),
  )
})
