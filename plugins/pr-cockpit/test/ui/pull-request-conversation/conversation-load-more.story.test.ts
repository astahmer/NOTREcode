import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { vi } from 'vitest'
import { HtmlCommand } from '@effect/ui/html'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestActivity, makePullRequestComment, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestDetail,
  ReadPullRequestPanelParams,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { ConversationLoadMoreButtonRef } from '../../../src/ui/pull-request-conversation/conversation-load-more.ts'
import { ConversationMessage } from '../../../src/ui/pull-request-conversation/conversation-message.ts'
import { PullRequestActivityUnreadable } from '../../../src/ui/queries/get-pull-request-activity.ts'
import { makeFoundActivityPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const otherDetail = makePullRequestDetail({ number: 8, title: 'Add the merge queue' })

const c1 = makePullRequestComment({ id: 'c1', createdAt: '2026-12-13T09:00:00Z' })
const c2 = makePullRequestComment({ id: 'c2', createdAt: '2026-12-13T10:00:00Z' })
const c3 = makePullRequestComment({ id: 'c3', createdAt: '2026-12-13T11:00:00Z' })

const shallow = makePullRequestActivity({ comments: [c1], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
const deeper = makePullRequestActivity({ comments: [c1, c2], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
const full = makePullRequestActivity({ comments: [c1, c2, c3], commentsTotalCount: 3 })

const succeeded = (activity: PullRequestActivity, depth: number) =>
  PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity), depth })

const activityStory = (activity: PullRequestActivity = shallow) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
  })

const loadDepthTwo = (s: Effect.Success<ReturnType<typeof activityStory>>) =>
  s
    .send(PullRequestDetailPanelMessage.GotConversationMessage({ message: ConversationMessage.ClickedLoadMoreConversation() }))
    .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
    .resolve(ReadPullRequestActivity, succeeded(deeper, 2))

const detailTimer = `pull-request-detail-timer:${JSON.stringify(pullRequestTargetKey(target))}`

describe('Pull request panel: remember the loaded conversation depth', () => {
  it.effect('uses the loaded depth on a refetch signal after a write', () =>
    Effect.gen(function* () {
      const s = yield* activityStory()
      loadDepthTwo(s)
      expect(s.model.activityDepth).toBe(2)

      s.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity').map(entry => entry.command.args)).toEqual([
        { pullRequest: target, depth: 2 },
      ])
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: deeper })
    }),
  )

  it.effect('ignores a late answer of depth 1 once depth 2 is loaded, and keeps depth 2 for the next load', () =>
    Effect.gen(function* () {
      const s = yield* activityStory()
      loadDepthTwo(s)

      s.send(succeeded(shallow, 1))
      expect(s.model.activityDepth).toBe(2)
      expect(s.model.activity).toEqual({ _tag: 'Success', waiting: false, value: makeFoundActivityPage(deeper) })

      s.send(PullRequestDetailPanelMessage.GotConversationMessage({ message: ConversationMessage.ClickedLoadMoreConversation() }))
      expect(s.pending.map(entry => entry.command.args)).toContainEqual({ pullRequest: target, depth: 3 })
      s.resolve(ReadPullRequestActivity, succeeded(full, 3))
      s.resolve(HtmlCommand.Focus, { found: true })
      expect(s.model.activityDepth).toBe(3)
    }),
  )

  it.effect('ignores a late failed answer of a smaller depth once a deeper answer is loaded', () =>
    Effect.gen(function* () {
      const s = yield* activityStory()
      loadDepthTwo(s)
      const before = s.model.activity
      s.send(
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'old failure' }),
          depth: 1,
        }),
      )
      expect(s.model.activity).toEqual(before)
      expect(s.model.activityDepth).toBe(2)
      expect(s.model.conversationLoad).toEqual({ _tag: 'Idle' })
    }),
  )

  it.effect('starts another pull request again at depth 1', () =>
    Effect.gen(function* () {
      const s = yield* activityStory()
      loadDepthTwo(s)
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.activityDepth).toBe(1)
      expect(s.model.conversationLoad).toEqual({ _tag: 'Idle' })
      expect(s.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')?.command.args).toEqual({
        pullRequest: otherTarget,
      })
      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), activity: shallow })
    }),
  )

  it.effect('answers a press when a background detail re-read interrupts Load more at the held depth', () =>
    Effect.gen(function* () {
      const s = yield* activityStory()
      s.send(PullRequestDetailPanelMessage.GotConversationMessage({ message: ConversationMessage.ClickedLoadMoreConversation() })).expectExact(
        ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }),
      )
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      const pushed = { ...detail, updatedAt: DateTime.makeUnsafe('2026-12-14T00:00:00Z') }
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushed) }))
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity').map(entry => entry.command.args)).toEqual([
        { pullRequest: target, depth: 2 },
      ])
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      expect(s.model.activityDepth).toBe(2)
      expect(s.model.conversationLoad).toEqual({ _tag: 'Idle' })
    }),
  )

  it.effect('answers a press when returning to the conversation interrupts Load more at the held depth', () =>
    Effect.gen(function* () {
      const s = yield* activityStory()
      s.send(PullRequestDetailPanelMessage.GotConversationMessage({ message: ConversationMessage.ClickedLoadMoreConversation() })).expectExact(
        ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }),
      )
      s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'conversation' })).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      expect(s.model.activityDepth).toBe(2)
      expect(s.model.conversationLoad).toEqual({ _tag: 'Idle' })
    }),
  )

  it.effect('puts focus back on this panel’s Load more button without scrolling when more remains, and leaves moved focus alone', () =>
    Effect.gen(function* () {
      const own = yield* activityStory()
      const moved = yield* activityStory()
      const otherPanel = yield* activityStory()
      const clickLoadMore = (s: Effect.Success<ReturnType<typeof activityStory>>) =>
        s
          .send(PullRequestDetailPanelMessage.GotConversationMessage({ message: ConversationMessage.ClickedLoadMoreConversation() }))
          .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))

      clickLoadMore(own)
      const ownButton = { getAttribute: (name: string) => (name === 'data-pr-load-more' ? pullRequestTargetKey(target) : null) }
      vi.stubGlobal('document', { activeElement: ownButton, body: {} })
      own.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      expect(own.pending.find(entry => entry.command.name === 'HtmlCommand.focus')?.command.args).toMatchObject({
        ref: expect.objectContaining({ key: ConversationLoadMoreButtonRef.key }),
        options: { preventScroll: true },
      })
      own.resolve(HtmlCommand.Focus, { found: true })

      clickLoadMore(moved)
      const body = {}
      vi.stubGlobal('document', { activeElement: { getRootNode: () => ({ body }), getAttribute: () => null }, body })
      moved.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      expect(moved.pending.some(entry => entry.command.name === 'HtmlCommand.focus')).toBe(false)

      clickLoadMore(otherPanel)
      const otherButton = { getAttribute: (name: string) => (name === 'data-pr-load-more' ? pullRequestTargetKey(otherTarget) : null) }
      vi.stubGlobal('document', { activeElement: otherButton, body: {} })
      otherPanel.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      expect(otherPanel.pending.some(entry => entry.command.name === 'HtmlCommand.focus')).toBe(false)
    }),
  )

  it.effect('keeps focus in a reply being typed when the last page arrives', () =>
    Effect.gen(function* () {
      const s = yield* activityStory()
      const field = { _tag: 'Reply' as const, threadId: 'thread-1' }
      s.send(reviewing(ReviewMessage.TypedText({ field, text: 'Still writing' })))
      s.send(PullRequestDetailPanelMessage.GotConversationMessage({ message: ConversationMessage.ClickedLoadMoreConversation() })).expectExact(
        ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }),
      )
      const body = {}
      const reply = { getRootNode: () => ({ body }), getAttribute: () => null }
      vi.stubGlobal('document', { activeElement: reply, body })
      s.resolve(ReadPullRequestActivity, succeeded(full, 2))
      expect(s.model.review.drafts.texts).toContainEqual({ field, text: 'Still writing' })
      expect(s.pending.some(entry => entry.command.name === 'HtmlCommand.focus')).toBe(false)
    }),
  )

  it.effect('shows why a deeper read failed and runs the re-read lost under a press again at the held depth', () =>
    Effect.gen(function* () {
      const rejected = yield* activityStory()
      rejected.send(PullRequestDetailPanelMessage.SelectedView({ view: 'conversation' })).expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      rejected
        .send(PullRequestDetailPanelMessage.GotConversationMessage({ message: ConversationMessage.ClickedLoadMoreConversation() }))
        .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      rejected.send(
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
          depth: 2,
        }),
      )
      expect(rejected.model.conversationLoad).toEqual({ _tag: 'Failed', depth: 2, message: 'rate limited' })
      expect(rejected.model.activityDepth).toBe(1)
      expect(rejected.pending.map(entry => entry.command.args)).toContainEqual({ pullRequest: target })
      rejected.resolve(ReadPullRequestActivity, succeeded(shallow, 1))
      expect(rejected.model.activity.waiting).toBe(false)
      expect(rejected.model.conversationLoad).toEqual({ _tag: 'Failed', depth: 2, message: 'rate limited' })

      const unanswered = yield* activityStory()
      unanswered.send(PullRequestDetailPanelMessage.SelectedView({ view: 'conversation' })).expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      unanswered
        .send(PullRequestDetailPanelMessage.GotConversationMessage({ message: ConversationMessage.ClickedLoadMoreConversation() }))
        .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      unanswered.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: {
            answer: { _tag: 'NotFound', message: 'gone' },
            receivedAtMillis: 0,
          },
          depth: 2,
        }),
      )
      expect(unanswered.model.conversationLoad).toEqual({ _tag: 'Failed', depth: 2, message: expect.stringContaining('gone') })
      expect(unanswered.pending.map(entry => entry.command.args)).toContainEqual({ pullRequest: target })
      unanswered.resolve(ReadPullRequestActivity, succeeded(shallow, 1))
    }),
  )
})
