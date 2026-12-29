import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import type { Steps } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestTimeline, PullRequestTimelineEvent } from '../../../src/domain/pull-request-timeline.ts'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTarget,
  makePullRequestTimeline,
  makeTimelineCommit,
} from '../../support/pull-request-fixtures.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { ReadPullRequestCommitFiles } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import {
  ChangeConversationChoice,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotConversationMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { CONVERSATION_FILTER_BUTTON_ID, CONVERSATION_FILTER_MENU_ID } from '../../../src/ui/pull-request-conversation/conversation-toolbar.ts'
import { ConversationMessage } from '../../../src/ui/pull-request-conversation/conversation-message.ts'
import { defaultConversationChoice } from '../../../src/ui/pull-request-conversation/conversation-choice.ts'
import type { ConversationChoice } from '../../../src/ui/pull-request-conversation/conversation-choice.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { PullRequestTimelineUnreadable } from '../../../src/ui/queries/get-pull-request-timeline.ts'
import { ReadPullRequestTimeline } from '../../../src/ui/pull-request-timeline/timeline-commands.ts'
import { makeFoundActivityPage, makeFoundDetailPage, makeFoundTimelinePage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
  createdAt: '2026-12-10T09:00:00Z',
  updatedAt: '2026-12-10T10:30:00Z',
  headSha: FIXTURE_HEAD_SHA,
})

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const timelineRow = (kind: string) => Locator.attr('data-pr-conversation-row', kind)
const rowKinds = (s: { all(locator: Locator.Locator): ReadonlyArray<Locator.Node> }) =>
  s.all(Locator.attr('data-pr-conversation-row')).map(node => node.attrs?.['data-pr-conversation-row'])

const at = (value: string) => DateTime.makeUnsafe(value)
const filterMenu = Locator.attr('data-pr-conversation-filter-menu')
const filterItem = (key: 'bots' | 'resolved' | 'events') => Locator.inside(filterMenu, Locator.attr('data-pr-conversation-filter-item', key))
const toolbar = Locator.attr('data-pr-conversation-toolbar')
const orderButton = Locator.attr('data-pr-conversation-order')

const openFilterMenu = (s: Scene) =>
  s
    .childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedOpen({ triggerId: CONVERSATION_FILTER_BUTTON_ID }))
    .expectMount(MoveFocusWithArrows({}))

const labeled = (id: string, createdAt: string, login = 'ada', name = 'bug'): PullRequestTimelineEvent => ({
  _tag: 'Labeled',
  id,
  createdAt: at(createdAt),
  author: { login, avatarUrl: '' },
  label: { name, color: 'ff0000' },
})

const reviewRequested = (id: string, createdAt: string, reviewer: string, login = 'ada'): PullRequestTimelineEvent => ({
  _tag: 'ReviewRequested',
  id,
  createdAt: at(createdAt),
  author: { login, avatarUrl: '' },
  reviewer: { kind: 'person', login: reviewer },
})

const forcePushed = (id: string, createdAt: string, login = 'bob'): PullRequestTimelineEvent => ({
  _tag: 'ForcePushed',
  id,
  createdAt: at(createdAt),
  author: { login, avatarUrl: '' },
  beforeSha: '2222222222222222222222222222222222222222',
  afterSha: '3333333333333333333333333333333333333333',
})

const choiceKeyOf = (s: Steps.Steps<typeof PullRequestDetailPanel>) => s.current.subscriptions().find(key => key.startsWith('conversation-choice:')) ?? ''

const loadedChoice = <S extends Steps.Steps<typeof PullRequestDetailPanel>>(s: S, choice: ConversationChoice = defaultConversationChoice): S =>
  s.subscription(choiceKeyOf(s), gotConversationMessage(ConversationMessage.LoadedConversationChoice({ choice })))

const panelScene = (
  activity: PullRequestActivity,
  shown: PullRequestDetail = detail,
  options: { readonly restored?: boolean; readonly choice?: ConversationChoice } = {},
) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    const settled = settleDetailReads(s, { detail: makeFoundDetailPage(shown), activity })
    return options.restored === false ? settled : loadedChoice(settled, options.choice)
  })

const succeededTimeline = (timeline: PullRequestTimeline, before: string | null = null, pullRequest = target) =>
  PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({
    pullRequest,
    before,
    page: makeFoundTimelinePage(timeline),
  })

const conversationScene = (activity: PullRequestActivity, timeline: PullRequestTimeline, shown: PullRequestDetail = detail, choice?: ConversationChoice) =>
  Effect.gen(function* () {
    const s = yield* panelScene(activity, shown, choice === undefined ? {} : { choice })

    return s
      .click(button('Discussion'))
      .resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
      .resolve(ReadPullRequestTimeline, succeededTimeline(timeline))
  })

type Scene = Effect.Success<ReturnType<typeof panelScene>>

const pendingNames = (s: Scene) => s.current.pending.map(entry => entry.command.name)

const anchorsOf = (s: Scene) =>
  s.all(Locator.attr('data-pr-conversation-row')).map(node => ({
    kind: node.attrs?.['data-pr-conversation-row'] ?? null,
    anchor: node.attrs?.['data-pr-conversation-anchor'] ?? null,
  }))

const detailTimer = `pull-request-detail-timer:${JSON.stringify(pullRequestTargetKey(target))}`

describe('Pull request conversation timeline', () => {
  it.effect('shows commits and events at their place in time between remarks, and reads them only when Conversation is shown', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', createdAt: '2026-12-10T10:00:00Z', author: { login: 'grace', avatarUrl: '' } })],
      })
      const timeline = makePullRequestTimeline({
        events: [
          labeled('label-1', '2026-12-10T09:30:00Z', 'ada', 'bug'),
          makeTimelineCommit({
            id: 'commit-1',
            sha: '1111111111111111111111111111111111111111',
            message: 'Fix the queue',
            author: { login: 'bob', avatarUrl: '' },
            committedAt: '2026-12-10T08:00:00Z',
          }),
          forcePushed('force-1', '2026-12-10T09:50:00Z'),
          reviewRequested('review-1', '2026-12-10T10:10:00Z', 'carol'),
        ],
      })
      const s = yield* panelScene(activity)
      expect(pendingNames(s)).not.toContain('pr-cockpit/ReadPullRequestTimeline')

      s.click(button('Discussion'))
      expect(pendingNames(s)).toContain('pr-cockpit/ReadPullRequestTimeline')
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))

      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      s.expect(timelineRow('labels')).toBeAbsent()

      s.resolve(ReadPullRequestTimeline, succeededTimeline(timeline))

      expect(rowKinds(s)).toEqual(['Opened', 'Labels', 'Commit', 'ForcePushed', 'Remark', 'ReviewRequests'])
      s.expect(Locator.inside(timelineRow('Opened'), Locator.text('opened this pull request'))).toExist()
      s.expect(Locator.inside(timelineRow('Labels'), Locator.text('added the label'))).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'bug')).toExist()
      s.expect(button(/1111111 Fix the queue/u)).toExist()
      s.expect(Locator.inside(timelineRow('Commit'), Locator.text('pushed'))).toExist()
      s.expect(Locator.inside(timelineRow('Commit'), Locator.tag('time'))).toHaveAttribute('datetime', '2026-12-10T08:00:00.000Z')
      s.expect(Locator.inside(timelineRow('ForcePushed'), Locator.text('force-pushed from 2222222 to 3333333'))).toExist()
      s.expect(Locator.inside(timelineRow('ReviewRequests'), Locator.text('requested a review from carol'))).toExist()
      s.expect(Locator.inside(timelineRow('Remark'), Locator.attr('data-pr-remark', 'comment-1'))).toExist()
    }),
  )

  it.effect('keeps Load more inside the timeline list among rows by time, with events hidden and with no row at all', () =>
    Effect.gen(function* () {
      const truncated = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', createdAt: '2026-12-10T09:20:00Z' })],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 2,
      })
      const timeline = makePullRequestTimeline({ events: [labeled('label-1', '2026-12-10T09:30:00Z', 'ada', 'bug')] })
      const visible = yield* conversationScene(truncated, timeline)
      expect(rowKinds(visible)).toEqual(['Opened', 'Remark', 'load-more', 'Labels'])
      const hiddenChoice: ConversationChoice = {
        filters: { ...defaultConversationChoice.filters, events: true },
        order: 'oldest',
      }
      const hidden = yield* panelScene(truncated, detail, { choice: hiddenChoice })
      hidden
        .click(button('Discussion'))
        .resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(truncated) }))
      expect(rowKinds(hidden)).toEqual(['Remark', 'load-more'])
      const empty = makePullRequestActivity({ truncated: true, commentsTruncated: true, commentsTotalCount: 2, comments: [] })
      const none = yield* panelScene(empty, detail, { choice: hiddenChoice })
      none
        .click(button('Discussion'))
        .resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(empty) }))
      expect(rowKinds(none)).toEqual(['load-more'])
    }),
  )

  it.effect('gives every row except Load more and Load earlier a stable anchor key that survives loading more', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', createdAt: '2026-12-10T10:00:00Z' })],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 2,
      })
      const timeline = makePullRequestTimeline({
        events: [
          makeTimelineCommit({
            id: 'commit-1',
            sha: '1111111111111111111111111111111111111111',
            message: 'One',
            author: { login: 'bob', avatarUrl: '' },
            committedAt: '2026-12-10T08:00:00Z',
          }),
          makeTimelineCommit({
            id: 'commit-2',
            sha: '2222222222222222222222222222222222222222',
            message: 'Two',
            author: { login: 'bob', avatarUrl: '' },
            committedAt: '2026-12-10T08:05:00Z',
          }),
          labeled('label-1', '2026-12-10T09:30:00Z', 'ada', 'bug'),
        ],
        hasEarlier: true,
        earlierCursor: 'cursor-0',
      })
      const s = yield* conversationScene(activity, timeline)
      const rows = anchorsOf(s)
      expect(rows.find(row => row.kind === 'load-more')).toEqual({ kind: 'load-more', anchor: null })
      expect(rows.find(row => row.kind === 'load-earlier')).toEqual({ kind: 'load-earlier', anchor: null })
      expect(rows.find(row => row.kind === 'Opened')?.anchor).toBe(`event:opened:${detail.url}`)
      expect(rows.find(row => row.kind === 'Commits')?.anchor).toBe('commits:commit-1')
      expect(rows.find(row => row.kind === 'Labels')?.anchor).toBe('labels:label-1')
      expect(rows.find(row => row.kind === 'Remark')?.anchor).toBe('comment:comment-1')
      const eventAnchors = rows.flatMap(row => (row.kind === 'Remark' || row.kind === 'load-more' || row.kind === 'load-earlier' ? [] : [row.anchor]))

      s.click(button('Load more')).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      const deeper = makePullRequestActivity({
        comments: [
          makePullRequestComment({ id: 'comment-1', createdAt: '2026-12-10T10:00:00Z' }),
          makePullRequestComment({ id: 'comment-2', createdAt: '2026-12-10T10:10:00Z' }),
        ],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 3,
      })
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(deeper), depth: 2 }))
      const after = anchorsOf(s).flatMap(row => (row.kind === 'Remark' || row.kind === 'load-more' || row.kind === 'load-earlier' ? [] : [row.anchor]))
      expect(after).toEqual(eventAnchors)
    }),
  )

  it.effect('keeps the conversation when the timeline read fails, says so with Try again, and reads it again', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1' })] })
      const s = yield* panelScene(activity)
      s.click(button('Discussion')).resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }),
      )

      s.resolve(
        ReadPullRequestTimeline,
        PullRequestDetailPanelMessage.FailedReadPullRequestTimeline({
          pullRequest: target,
          before: null,
          failure: new PullRequestTimelineUnreadable({ message: 'answered 502' }),
        }),
      )

      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-timeline-failure'), Locator.attr('role', 'alert'))).toHaveText(
        'Commits and events could not be read. answered 502',
      )
      s.click(button('Try again')).expectExact(ReadPullRequestTimeline.make({ pullRequest: target, before: null }))
      s.resolve(ReadPullRequestTimeline, succeededTimeline(makePullRequestTimeline({ events: [labeled('label-1', '2026-12-10T09:30:00Z')] })))

      s.expect(Locator.attr('data-pr-timeline-failure')).toBeAbsent()
      s.expect(timelineRow('Labels')).toExist()
    }),
  )

  it.effect('loads earlier events where they are missing and keeps those already shown', () =>
    Effect.gen(function* () {
      const newest = makePullRequestTimeline({
        events: [labeled('label-2', '2026-12-10T11:00:00Z', 'ada', 'urgent')],
        hasEarlier: true,
        earlierCursor: 'cursor-1',
      })
      const s = yield* conversationScene(makePullRequestActivity(), newest)

      expect(rowKinds(s)).toEqual(['Opened', 'load-earlier', 'Labels'])
      s.click(button('Load earlier events')).expectExact(ReadPullRequestTimeline.make({ pullRequest: target, before: 'cursor-1' }))
      const before = 'cursor-1'
      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(makePullRequestTimeline({ events: [labeled('label-1', '2026-12-10T09:30:00Z', 'ada', 'bug')] }), before),
      )

      expect(rowKinds(s)).toEqual(['Opened', 'Labels', 'Labels'])
      s.expect(Locator.attr('data-pr-timeline-label', 'bug')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toExist()
      s.expect(button('Load earlier events')).toBeAbsent()
    }),
  )

  it.effect('keeps the shown events when earlier events fail, and retries the same cursor', () =>
    Effect.gen(function* () {
      const newest = makePullRequestTimeline({
        events: [labeled('label-2', '2026-12-10T11:00:00Z', 'ada', 'urgent')],
        hasEarlier: true,
        earlierCursor: 'cursor-1',
      })
      const s = yield* conversationScene(makePullRequestActivity(), newest)
      s.click(button('Load earlier events'))
      s.resolve(
        ReadPullRequestTimeline,
        PullRequestDetailPanelMessage.FailedReadPullRequestTimeline({
          pullRequest: target,
          before: 'cursor-1',
          failure: new PullRequestTimelineUnreadable({ message: 'away' }),
        }),
      )

      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-timeline-failure', 'earlier'), Locator.attr('role', 'alert'))).toHaveText(
        'Earlier commits and events could not be read. away',
      )
      s.click(button('Try again')).expectExact(ReadPullRequestTimeline.make({ pullRequest: target, before: 'cursor-1' }))
      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(
          makePullRequestTimeline({ events: [labeled('label-1', '2026-12-10T09:30:00Z', 'ada', 'bug')], hasEarlier: false, earlierCursor: null }),
          'cursor-1',
        ),
      )
    }),
  )

  it.effect('keeps Load earlier events in place with aria-disabled during a re-read, and counts a press once', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity()
      const newest = makePullRequestTimeline({
        events: [labeled('newest', '2026-12-10T11:00:00Z', 'ada', 'urgent')],
        hasEarlier: true,
        earlierCursor: 'cursor-1',
      })
      const s = yield* conversationScene(activity, newest)
      const pushed = { ...detail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', updatedAt: DateTime.makeUnsafe('2026-12-10T11:00:00Z') }
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushed, PAGE_RECEIVED_AT + 1000) }),
      )
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushed.headSha })),
        }),
      )
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')).toHaveLength(1)
      s.expect(button('Load earlier events')).toExist()
      s.expect(button('Load earlier events')).toHaveAttribute('aria-disabled', 'true')
      s.expect(button('Load earlier events')).toHaveAttribute('disabled', false)
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toExist()

      s.click(button('Load earlier events'))
      s.expect(button('Load earlier events')).toBeAbsent()
      s.expect(Locator.attr('data-pr-timeline-loading-earlier')).toExist()
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')).toHaveLength(1)

      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(
          makePullRequestTimeline({
            events: [labeled('fresh-newest', '2026-12-10T11:30:00Z', 'ada', 'fresh')],
            hasEarlier: true,
            earlierCursor: 'cursor-new',
          }),
        ),
      )
      expect(s.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')?.command.args).toEqual({
        pullRequest: target,
        before: 'cursor-new',
      })
      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(
          makePullRequestTimeline({ events: [labeled('fresh-older', '2026-12-10T10:30:00Z', 'ada', 'fresh-old')], hasEarlier: false, earlierCursor: null }),
          'cursor-new',
        ),
      )
      s.expect(Locator.attr('data-pr-timeline-loading-earlier')).toBeAbsent()
      s.expect(Locator.attr('data-pr-timeline-label', 'fresh-old')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toBeAbsent()
      expect(pendingNames(s)).not.toContain('pr-cockpit/ReadPullRequestTimeline')
    }),
  )

  it.effect('opens a commit alone in Files changed when its button is pressed', () =>
    Effect.gen(function* () {
      const sha = '1111111111111111111111111111111111111111'
      const timeline = makePullRequestTimeline({
        events: [makeTimelineCommit({ id: 'commit-1', sha, message: 'Fix the queue', committedAt: '2026-12-10T09:30:00Z' })],
      })
      const s = yield* conversationScene(makePullRequestActivity(), timeline)
      const commitButton = button(/1111111 Fix the queue/u)
      s.expect(commitButton).toHaveAttribute('type', 'button')
      s.expect(commitButton).toHaveAttribute('data-pr-timeline-commit', sha)

      s.click(commitButton)
      expect(pendingNames(s)).toContain('pr-cockpit/ReadPullRequestCommitFiles')
      expect(s.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestCommitFiles')?.command.args).toEqual({
        pullRequest: target,
        sha,
      })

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
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity()) }),
      )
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
      s.expect(Locator.text('This commit changes no files.')).toExist()
    }),
  )

  it.effect('reads the timeline again when the conversation is read again because the pull request changed, and resets it while another view shows', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1' })] })
      const seen = makePullRequestTimeline({ events: [labeled('label-1', '2026-12-10T09:30:00Z', 'ada', 'bug')] })
      const s = yield* conversationScene(activity, seen)
      const pushed = { ...detail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', updatedAt: DateTime.makeUnsafe('2026-12-10T11:00:00Z') }

      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushed, PAGE_RECEIVED_AT + 1000) }),
      )
      expect(pendingNames(s)).toContain('pr-cockpit/ReadPullRequestActivity')
      expect(pendingNames(s)).toContain('pr-cockpit/ReadPullRequestTimeline')

      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushed.headSha, comments: activity.comments })),
        }),
      )
      s.resolve(ReadPullRequestTimeline, succeededTimeline(makePullRequestTimeline({ events: [labeled('label-2', '2026-12-10T10:30:00Z', 'ada', 'urgent')] })))
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'bug')).toBeAbsent()

      s.click(button('Summary'))
      const pushedAgain = { ...pushed, headSha: '0b1b2c3d4e5f60718293a4b5c6d7e8f901234567', updatedAt: DateTime.makeUnsafe('2026-12-10T12:00:00Z') }
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedAgain, PAGE_RECEIVED_AT + 2000) }),
      )
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushedAgain.headSha, comments: activity.comments })),
        }),
      )
      expect(pendingNames(s)).not.toContain('pr-cockpit/ReadPullRequestTimeline')

      s.click(button('Discussion'))
      expect(pendingNames(s)).toContain('pr-cockpit/ReadPullRequestTimeline')
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushedAgain.headSha, comments: activity.comments })),
        }),
      )
      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(makePullRequestTimeline({ events: [labeled('label-3', '2026-12-10T11:30:00Z', 'ada', 'documentation')] })),
      )
      s.expect(Locator.attr('data-pr-timeline-label', 'documentation')).toExist()
    }),
  )
  it.effect('newest first reverses the remarks and events together, keeping the commits inside a group oldest first', () =>
    Effect.gen(function* () {
      const firstSha = '1111111111111111111111111111111111111111'
      const secondSha = '2222222222222222222222222222222222222222'
      const activity = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', createdAt: '2026-12-10T10:00:00Z' })],
      })
      const timeline = makePullRequestTimeline({
        events: [
          makeTimelineCommit({ id: 'c1', sha: firstSha, message: 'First commit', committedAt: '2026-12-10T09:30:00Z' }),
          makeTimelineCommit({ id: 'c2', sha: secondSha, message: 'Second commit', committedAt: '2026-12-10T09:40:00Z' }),
          labeled('label-1', '2026-12-10T09:50:00Z'),
        ],
      })
      const s = yield* conversationScene(activity, timeline)
      expect(rowKinds(s)).toEqual(['Opened', 'Commits', 'Labels', 'Remark'])

      s.click(orderButton)
        .expectExact(ChangeConversationChoice.make({ change: { _tag: 'Order', order: 'newest' } }))
        .resolve(ChangeConversationChoice, gotConversationMessage(ConversationMessage.KeptConversationChoice()))
      expect(rowKinds(s)).toEqual(['Remark', 'Labels', 'Commits', 'Opened'])
      expect(
        s.all(Locator.inside(timelineRow('Commits'), Locator.attr('data-pr-timeline-commit'))).map(node => node.attrs?.['data-pr-timeline-commit']),
      ).toEqual([firstSha, secondSha])
      s.expect(Locator.inside(timelineRow('Commits'), Locator.tag('time'))).toHaveAttribute('datetime', '2026-12-10T09:40:00.000Z')
    }),
  )

  it.effect('does not read the events before the choice is restored, and reads them once it is restored', () =>
    Effect.gen(function* () {
      const s = yield* panelScene(makePullRequestActivity(), detail, { restored: false })
      s.click(button('Discussion')).resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity()) }),
      )
      expect(pendingNames(s)).not.toContain('pr-cockpit/ReadPullRequestTimeline')

      const restored = loadedChoice(s)
      expect(pendingNames(restored)).toContain('pr-cockpit/ReadPullRequestTimeline')
      restored.resolve(ReadPullRequestTimeline, succeededTimeline(makePullRequestTimeline({ events: [labeled('label-1', '2026-12-10T09:30:00Z')] })))
      restored.expect(timelineRow('Labels')).toExist()
      restored.expect(toolbar).toExist()
    }),
  )

  it.effect('hides commits and events from the Filter menu, reads nothing while on, and reads them when turned off', () =>
    Effect.gen(function* () {
      const hidden: ConversationChoice = { filters: { bots: false, resolved: false, events: true }, order: 'oldest' }
      const s = yield* panelScene(makePullRequestActivity(), detail, { choice: hidden })
      s.click(button('Discussion')).resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity()) }),
      )
      expect(pendingNames(s)).not.toContain('pr-cockpit/ReadPullRequestTimeline')
      s.expect(timelineRow('Opened')).toBeAbsent()
      s.expect(Locator.text('Nobody has commented yet.')).toExist()
      s.expect(toolbar).toExist()

      openFilterMenu(s)
      s.expect(filterItem('events')).toHaveAttribute('aria-checked', 'true')
      s.click(filterItem('events'))
      s.resolve(ChangeConversationChoice, gotConversationMessage(ConversationMessage.KeptConversationChoice()))
      s.expectExact(ReadPullRequestTimeline.make({ pullRequest: target, before: null }))
      s.resolve(ReadPullRequestTimeline, succeededTimeline(makePullRequestTimeline({ events: [labeled('label-1', '2026-12-10T09:30:00Z')] })))
      s.expect(timelineRow('Labels')).toExist()
      s.expect(filterItem('events')).toHaveAttribute('aria-checked', 'false')

      s.click(filterItem('events'))
      s.resolve(ChangeConversationChoice, gotConversationMessage(ConversationMessage.KeptConversationChoice()))
      s.expect(timelineRow('Labels')).toBeAbsent()
      s.expect(toolbar).toExist()
    }),
  )
  it.effect('drops the events of another view on refresh and reads them again when Conversation returns', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity()
      const oldTimeline = makePullRequestTimeline({ events: [labeled('old', '2026-12-10T09:30:00Z', 'ada', 'old')] })
      const s = yield* conversationScene(activity, oldTimeline)
      s.expect(Locator.attr('data-pr-timeline-label', 'old')).toExist()

      s.click(button('Summary'))
      s.click(button('Refresh')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      expect(pendingNames(s)).not.toContain('pr-cockpit/ReadPullRequestTimeline')

      s.click(button('Discussion'))
      expect(pendingNames(s)).toContain('pr-cockpit/ReadPullRequestTimeline')
      s.expect(Locator.attr('data-pr-timeline-label', 'old')).toBeAbsent()
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
      s.resolve(ReadPullRequestTimeline, succeededTimeline(makePullRequestTimeline({ events: [labeled('fresh', '2026-12-10T09:40:00Z', 'ada', 'fresh')] })))
      s.expect(Locator.attr('data-pr-timeline-label', 'old')).toBeAbsent()
      s.expect(Locator.attr('data-pr-timeline-label', 'fresh')).toExist()
    }),
  )

  it.effect('re-reads as many pages as were loaded, keeps the old list meanwhile, and swaps once at the end', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity()
      const newest = makePullRequestTimeline({
        events: [labeled('newest-old', '2026-12-10T11:00:00Z', 'ada', 'urgent')],
        hasEarlier: true,
        earlierCursor: 'cursor-1',
      })
      const s = yield* conversationScene(activity, newest)
      s.click(button('Load earlier events')).expectExact(ReadPullRequestTimeline.make({ pullRequest: target, before: 'cursor-1' }))
      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(
          makePullRequestTimeline({ events: [labeled('older-old', '2026-12-10T10:00:00Z', 'ada', 'bug')], hasEarlier: false, earlierCursor: null }),
          'cursor-1',
        ),
      )
      s.expect(Locator.attr('data-pr-timeline-label', 'bug')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toExist()

      const pushed = { ...detail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', updatedAt: DateTime.makeUnsafe('2026-12-10T11:00:00Z') }
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushed, PAGE_RECEIVED_AT + 1000) }),
      )
      expect(pendingNames(s)).toContain('pr-cockpit/ReadPullRequestTimeline')
      s.expect(Locator.attr('data-pr-timeline-label', 'bug')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toExist()

      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(
          makePullRequestTimeline({
            events: [labeled('fresh-newest', '2026-12-10T11:30:00Z', 'ada', 'fresh')],
            hasEarlier: true,
            earlierCursor: 'cursor-new',
          }),
        ),
      )
      expect(s.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestTimeline')?.command.args).toEqual({
        pullRequest: target,
        before: 'cursor-new',
      })
      s.expect(Locator.attr('data-pr-timeline-label', 'fresh')).toBeAbsent()
      s.expect(Locator.attr('data-pr-timeline-label', 'bug')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toExist()

      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(
          makePullRequestTimeline({ events: [labeled('fresh-older', '2026-12-10T10:30:00Z', 'ada', 'fresh-old')], hasEarlier: false, earlierCursor: null }),
          'cursor-new',
        ),
      )
      s.expect(Locator.attr('data-pr-timeline-label', 'fresh')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'fresh-old')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'bug')).toBeAbsent()
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toBeAbsent()
      expect(pendingNames(s)).not.toContain('pr-cockpit/ReadPullRequestTimeline')
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushed.headSha, comments: activity.comments })),
        }),
      )
    }),
  )

  it.effect('keeps the previous list and says why when a page of the re-read fails, then starts the whole re-read again', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity()
      const newest = makePullRequestTimeline({
        events: [labeled('newest-old', '2026-12-10T11:00:00Z', 'ada', 'urgent')],
        hasEarlier: true,
        earlierCursor: 'cursor-1',
      })
      const s = yield* conversationScene(activity, newest)
      s.click(button('Load earlier events'))
      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(
          makePullRequestTimeline({ events: [labeled('older-old', '2026-12-10T10:00:00Z', 'ada', 'bug')], hasEarlier: false, earlierCursor: null }),
          'cursor-1',
        ),
      )
      const pushed = { ...detail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', updatedAt: DateTime.makeUnsafe('2026-12-10T11:00:00Z') }
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushed, PAGE_RECEIVED_AT + 1000) }),
      )
      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(
          makePullRequestTimeline({
            events: [labeled('fresh-newest', '2026-12-10T11:30:00Z', 'ada', 'fresh')],
            hasEarlier: true,
            earlierCursor: 'cursor-new',
          }),
        ),
      )
      s.resolve(
        ReadPullRequestTimeline,
        PullRequestDetailPanelMessage.FailedReadPullRequestTimeline({
          pullRequest: target,
          before: 'cursor-new',
          failure: new PullRequestTimelineUnreadable({ message: 'away' }),
        }),
      )
      s.expect(Locator.attr('data-pr-timeline-label', 'bug')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'urgent')).toExist()
      s.expect(Locator.attr('data-pr-timeline-label', 'fresh')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-pr-timeline-failure'), Locator.attr('role', 'alert'))).toHaveText('Commits and events could not be read. away')
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushed.headSha, comments: activity.comments })),
        }),
      )
      s.click(button('Try again')).expectExact(ReadPullRequestTimeline.make({ pullRequest: target, before: null }))
      s.resolve(
        ReadPullRequestTimeline,
        succeededTimeline(makePullRequestTimeline({ events: [labeled('after-retry', '2026-12-10T11:40:00Z', 'ada', 'retry')] })),
      )
      s.expect(Locator.attr('data-pr-timeline-label', 'retry')).toExist()
      s.expect(Locator.attr('data-pr-timeline-failure')).toBeAbsent()
    }),
  )

  it.effect('starts a new timeline read when the pull request changes while the timeline is being read', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity()
      const s = yield* panelScene(activity)
      s.click(button('Discussion')).resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }),
      )
      expect(pendingNames(s)).toContain('pr-cockpit/ReadPullRequestTimeline')

      const pushed = { ...detail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', updatedAt: DateTime.makeUnsafe('2026-12-10T11:00:00Z') }
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushed, PAGE_RECEIVED_AT + 1000) }),
      )
      s.resolve(ReadPullRequestTimeline, succeededTimeline(makePullRequestTimeline({ events: [labeled('fresh', '2026-12-10T10:30:00Z', 'ada', 'fresh')] })))
      s.expect(Locator.attr('data-pr-timeline-label', 'fresh')).toExist()
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushed.headSha })) }),
      )
    }),
  )
})
