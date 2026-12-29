import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { Effect } from 'effect'
import { vi } from 'vitest'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestAuthor } from '../../../src/domain/pull-request.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTarget,
  makeReviewThread,
  makeSubmittedReview,
} from '../../support/pull-request-fixtures.ts'
import {
  ChangeConversationChoice,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestPanelParams,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage, gotConversationMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { ConversationHiddenLineRef, ConversationRemarkRef } from '../../../src/ui/pull-request-conversation/conversation-load-more.ts'
import { ConversationMessage } from '../../../src/ui/pull-request-conversation/conversation-message.ts'
import { CONVERSATION_FILTER_BUTTON_ID, CONVERSATION_FILTER_MENU_ID } from '../../../src/ui/pull-request-conversation/conversation-toolbar.ts'
import { PullRequestActivityUnreadable } from '../../../src/ui/queries/get-pull-request-activity.ts'
import { makeFoundActivityPage, makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const link = (name: string) => HtmlLocator.role('link', { name })
const textbox = (name: string) => HtmlLocator.role('textbox', { name })
const loadMoreButton = button('Load more')
const loadMoreControl = Locator.attr('data-pr-load-more')
const loadMoreLine = Locator.attr('data-pr-conversation-load-more')
const moreCount = Locator.attr('data-pr-conversation-more-count')
const orderButton = Locator.attr('data-pr-conversation-order')
const filterItem = (key: 'bots' | 'resolved') =>
  Locator.inside(Locator.attr('data-pr-conversation-filter-menu'), Locator.attr('data-pr-conversation-filter-item', key))
const hiddenLine = Locator.attr('data-pr-conversation-hidden')
const hiddenSentence = Locator.attr('data-pr-hidden-sentence')
const bot: PullRequestAuthor = { login: 'dependabot', avatarUrl: 'https://avatars.example/dependabot', isApp: true }

const panelSceneOf = (activity: PullRequestActivity) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
  })

const conversationScene = (activity: PullRequestActivity) =>
  Effect.map(panelSceneOf(activity), s => settleActivityRead(s.click(button('Discussion')), activity))

const succeeded = (activity: PullRequestActivity, depth: number) =>
  PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity), depth })

const focusKeyOf = (s: {
  readonly current: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args?: unknown } }> }
}): string | undefined => {
  const entry = s.current.pending.find(each => each.command.name === 'HtmlCommand.focus')
  const args = entry?.command.args
  if (typeof args !== 'object' || args === null || !('ref' in args)) {
    return undefined
  }
  const ref = args.ref
  if (typeof ref !== 'object' || ref === null || !('key' in ref)) {
    return undefined
  }
  return typeof ref.key === 'string' ? ref.key : undefined
}

const comment = (id: string, createdAt: string, overrides: Parameters<typeof makePullRequestComment>[0] = {}) =>
  makePullRequestComment({ id, createdAt, ...overrides })

const sequenceOf = (s: { readonly root: Parameters<typeof Locator.elements>[0] }, ids: ReadonlyArray<string>, threadIds: ReadonlyArray<string>) => {
  const nodes = Locator.elements(s.root)
  return nodes
    .map(node => {
      const remark = node.attrs?.['data-pr-remark']
      const thread = node.attrs?.['data-pr-thread']
      const load = node.attrs?.['data-pr-conversation-load-more']
      if (load !== undefined) {
        return 'load-more'
      }
      if (thread !== undefined && threadIds.includes(thread)) {
        return `thread:${thread}`
      }
      return remark !== undefined && ids.includes(remark) ? remark : undefined
    })
    .filter((value): value is string => value !== undefined)
}

describe('Pull request panel: load the rest of the conversation', () => {
  it.effect('places Load more after the last read item oldest first and on the other side newest first, with a number sentence', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'thread-1',
        comments: [comment('thread-comment', '2026-12-13T10:00:00Z')],
      })
      const activity = makePullRequestActivity({
        comments: [comment('c1', '2026-12-13T09:00:00Z'), comment('c2', '2026-12-13T11:00:00Z')],
        reviews: [makeSubmittedReview({ id: 'r1', createdAt: '2026-12-13T12:00:00Z', state: 'commented', body: 'Review note' })],
        threads: [thread],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 5,
        reviewsTotalCount: 1,
        threadsTotalCount: 1,
      })
      const s = yield* conversationScene(activity)
      const ids = ['c1', 'c2', 'r1']
      expect(sequenceOf({ root: s.root }, ids, ['thread-1'])).toEqual(['c1', 'thread:thread-1', 'c2', 'load-more', 'r1'])
      s.expect(Locator.inside(Locator.attr('aria-label', 'Discussion timeline'), Locator.attr('data-pr-conversation-row', 'load-more'))).toExist()
      s.expect(moreCount).toHaveText('2 of 5 comments read.')
      s.expect(loadMoreButton).toExist()

      s.click(orderButton)
        .expectExact(ChangeConversationChoice.make({ change: { _tag: 'Order', order: 'newest' } }))
        .resolve(ChangeConversationChoice, gotConversationMessage(ConversationMessage.KeptConversationChoice()))
      expect(sequenceOf({ root: s.root }, ids, ['thread-1'])).toEqual(['r1', 'load-more', 'c2', 'thread:thread-1', 'c1'])
      s.expect(moreCount).toHaveText('2 of 5 comments read.')
    }),
  )

  it.effect('says how many discussions or reviews are left without numbers for reviews', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({ id: 'thread-1' })
      const cutThreads = makePullRequestActivity({
        threads: [thread],
        truncated: true,
        threadsTruncated: true,
        threadsTotalCount: 412,
      })
      const s = yield* conversationScene(cutThreads)
      s.expect(moreCount).toHaveText('1 of 412 discussions read.')

      const cutReviews = makePullRequestActivity({
        reviews: [makeSubmittedReview({ id: 'r1' })],
        truncated: true,
        reviewsTruncated: true,
        reviewsTotalCount: 31,
      })
      const reviews = yield* conversationScene(cutReviews)
      reviews.expect(moreCount).toHaveText('Some reviews were not read.')
    }),
  )

  it.effect('busy button cannot be pressed twice, keeps the shown remarks and a reply being written, then focuses the first new remark', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'thread-1',
        comments: [comment('thread-comment', '2026-12-13T10:00:00Z')],
      })
      const oldComment = comment('c1', '2026-12-13T11:00:00Z')
      const activity = makePullRequestActivity({
        comments: [oldComment],
        threads: [thread],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 5,
      })
      const s = yield* conversationScene(activity)
      s.expect(Locator.attr('data-pr-remark', 'c1')).toExist()

      s.click(Locator.inside(Locator.attr('data-pr-thread', 'thread-1'), button('Reply'))).resolve(HtmlCommand.Focus, { found: true })
      s.type(textbox('Reply to the thread on src/queue.ts, line 2'), 'Still writing')
      s.expect(textbox('Reply to the thread on src/queue.ts, line 2')).toHaveValue('Still writing')

      s.click(loadMoreButton).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.expect(loadMoreControl).toHaveText('Loading more…')
      s.expect(loadMoreControl).toHaveAttribute('aria-busy', 'true')
      s.expect(loadMoreControl).toHaveAttribute('aria-disabled', 'true')
      s.expect(loadMoreControl).toBeDisabled(false)
      s.click(loadMoreControl)
      s.expect(loadMoreControl).toHaveText('Loading more…')
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity').map(entry => entry.command.args)).toEqual([
        { pullRequest: target, depth: 2 },
      ])
      s.expect(Locator.attr('data-pr-remark', 'c1')).toExist()
      s.expect(textbox('Reply to the thread on src/queue.ts, line 2')).toHaveValue('Still writing')

      const deeper = makePullRequestActivity({
        comments: [oldComment, comment('c3', '2026-12-13T12:00:00Z')],
        threads: [thread],
        commentsTotalCount: 2,
      })
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      s.expect(loadMoreButton).toBeAbsent()
      s.expect(Locator.attr('data-pr-remark', 'c3')).toExist()
      s.expect(Locator.attr('data-pr-remark', 'c1')).toExist()
      s.expect(textbox('Reply to the thread on src/queue.ts, line 2')).toHaveValue('Still writing')
      expect(focusKeyOf(s)).toBe(ConversationRemarkRef.at('c3').key)
      s.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('with newest first moves focus to the last new remark shown when the last page arrives', () =>
    Effect.gen(function* () {
      const shallow = makePullRequestActivity({
        comments: [comment('newest-read', '2026-12-13T11:00:00Z')],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 3,
      })
      const s = yield* conversationScene(shallow)
      s.click(orderButton)
        .expectExact(ChangeConversationChoice.make({ change: { _tag: 'Order', order: 'newest' } }))
        .resolve(ChangeConversationChoice, gotConversationMessage(ConversationMessage.KeptConversationChoice()))
      s.click(loadMoreButton).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      const full = makePullRequestActivity({
        comments: [comment('oldest-new', '2026-12-13T09:00:00Z'), comment('old-new', '2026-12-13T10:00:00Z'), comment('newest-read', '2026-12-13T11:00:00Z')],
        commentsTotalCount: 3,
      })
      s.resolve(ReadPullRequestActivity, succeeded(full, 2))
      expect(focusKeyOf(s)).toBe(ConversationRemarkRef.at('oldest-new').key)
      s.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('keeps Load more inside the shared list when there is no row at all', () =>
    Effect.gen(function* () {
      const empty = makePullRequestActivity({
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 2,
      })
      const s = yield* conversationScene(empty)
      s.expect(Locator.inside(Locator.attr('aria-label', 'Discussion timeline'), Locator.attr('data-pr-conversation-row', 'load-more'))).toExist()
      s.expect(Locator.text('Nobody has commented yet.')).toBeAbsent()
      s.expect(loadMoreButton).toExist()
    }),
  )

  it.effect('says why Load more failed next to Try again, keeps the shown remarks, and clears it on success', () =>
    Effect.gen(function* () {
      const oldComment = comment('c1', '2026-12-13T11:00:00Z')
      const activity = makePullRequestActivity({
        comments: [oldComment],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 5,
      })
      const s = yield* conversationScene(activity)
      s.click(loadMoreButton).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
          depth: 2,
        }),
      )
      s.expect(Locator.attr('data-pr-remark', 'c1')).toExist()
      s.expect(loadMoreButton).toBeAbsent()
      s.expect(button('Try again')).toExist()
      s.expect(moreCount).toHaveText('1 of 5 comments read.')
      s.expect(Locator.inside(loadMoreLine, HtmlLocator.role('alert'))).toHaveText('More of the discussion could not be read: rate limited')

      s.click(button('Try again'))
        .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
        .expect(button('Loading more…'))
        .toHaveAttribute('aria-disabled', 'true')
      s.expect(button('Loading more…')).toBeDisabled(false)
      const deeper = makePullRequestActivity({
        comments: [oldComment, comment('c2', '2026-12-13T12:00:00Z')],
        commentsTotalCount: 2,
      })
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      s.expect(loadMoreLine).toBeAbsent()
      s.expect(Locator.attr('data-pr-remark', 'c2')).toExist()
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('keeps the loaded depth on a return to the view and ignores a late shallow answer', () =>
    Effect.gen(function* () {
      const c1 = comment('c1', '2026-12-13T09:00:00Z')
      const c2 = comment('c2', '2026-12-13T10:00:00Z')
      const c3 = comment('c3', '2026-12-13T11:00:00Z')
      const shallow = makePullRequestActivity({
        comments: [c1],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 3,
      })
      const s = yield* conversationScene(shallow)
      s.click(loadMoreButton).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      const second = makePullRequestActivity({
        comments: [c1, c2],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 3,
      })
      s.resolve(ReadPullRequestActivity, succeeded(second, 2))
      s.expect(Locator.attr('data-pr-remark', 'c2')).toExist()

      s.click(button('Summary')).expectNone()
      s.click(button('Discussion')).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(ReadPullRequestActivity, succeeded(shallow, 1))
      s.expect(Locator.attr('data-pr-remark', 'c2')).toExist()
      s.expect(moreCount).toHaveText('2 of 3 comments read.')

      s.click(loadMoreButton).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 3 }))
      const third = makePullRequestActivity({ comments: [c1, c2, c3], commentsTotalCount: 3 })
      s.resolve(ReadPullRequestActivity, succeeded(third, 3))
      s.expect(Locator.attr('data-pr-remark', 'c3')).toExist()
      s.expect(loadMoreLine).toBeAbsent()
      s.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('keeps Load more under filters, counts only hidden remarks, and focuses the hidden line when everything newly loaded is hidden', () =>
    Effect.gen(function* () {
      const human = comment('human', '2026-12-13T09:00:00Z')
      const initial = makePullRequestActivity({
        comments: [human],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 2,
      })
      const s = yield* conversationScene(initial)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedOpen({ triggerId: CONVERSATION_FILTER_BUTTON_ID })).expectMount(
        MoveFocusWithArrows({}),
      )
      s.click(filterItem('bots'))
        .expectExact(ChangeConversationChoice.make({ change: { _tag: 'Filter', filter: 'bots', checked: true } }))
        .resolve(ChangeConversationChoice, gotConversationMessage(ConversationMessage.KeptConversationChoice()))
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(loadMoreButton).toExist()
      s.expect(hiddenLine).toBeAbsent()

      s.click(loadMoreButton).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      const deeper = makePullRequestActivity({
        comments: [human, comment('bot-new', '2026-12-13T10:00:00Z', { author: bot })],
        commentsTotalCount: 2,
      })
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      s.expect(Locator.attr('data-pr-remark', 'bot-new')).toBeAbsent()
      s.expect(Locator.attr('data-pr-remark', 'human')).toExist()
      s.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 from bots.')
      s.expect(loadMoreLine).toBeAbsent()
      expect(focusKeyOf(s)).toBe(ConversationHiddenLineRef.key)
      s.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('at depth 20 says the rest is on the forge with its link and no Load more button', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({ id: 'thread-1' })
      const activity = makePullRequestActivity({
        threads: [thread],
        truncated: true,
        threadsTruncated: true,
        threadsTotalCount: 412,
      })
      const s = yield* conversationScene(activity)
      for (let depth = 2; depth <= 20; depth += 1) {
        s.click(loadMoreButton).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth }))
        s.resolve(ReadPullRequestActivity, succeeded(activity, depth))
      }
      s.expect(loadMoreButton).toBeAbsent()
      s.expect(Locator.attr('data-pr-conversation-load-more', 'forge')).toExist()
      s.expect(moreCount).toHaveText('1 of 412 discussions read.')
      s.expect(Locator.attr('data-pr-conversation-forge-rest')).toHaveText('The rest of the discussion is on the forge. Open the pull request on its forge')
      s.expect(link('Open the pull request on its forge')).toHaveAttribute('href', detail.url)
    }),
  )
})
