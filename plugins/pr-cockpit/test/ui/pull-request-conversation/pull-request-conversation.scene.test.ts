import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { DateTime, Effect } from 'effect'
import { vi } from 'vitest'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestAuthor } from '../../../src/domain/pull-request.ts'
import type { PullRequestReviewWrite } from '../../../src/domain/pull-request-review.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import {
  makePullRequestActivity,
  makePullRequestTimeline,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTarget,
  makeReviewThread,
  makeSubmittedReview,
} from '../../support/pull-request-fixtures.ts'
import { openFindingsOf, fixAllFindingsPrompt } from '../../../src/ui/pull-request-handoff/handoff-messages.ts'
import {
  ChangeConversationChoice,
  PullRequestDetailPanel,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  ReadReviewThreadComments,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotConversationMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { makeFoundDetailPage, makeFoundTimelinePage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { ReadPullRequestTimeline } from '../../../src/ui/pull-request-timeline/timeline-commands.ts'
import { CONVERSATION_FILTER_BUTTON_ID, CONVERSATION_FILTER_MENU_ID } from '../../../src/ui/pull-request-conversation/conversation-toolbar.ts'
import type { ConversationChoice, ConversationChoiceChange } from '../../../src/ui/pull-request-conversation/conversation-choice.ts'
import { ConversationMessage } from '../../../src/ui/pull-request-conversation/conversation-message.ts'
import {
  changeConversationChoice,
  CONVERSATION_CHOICE_STORAGE_KEY,
  readConversationChoice,
} from '../../../src/ui/pull-request-conversation/conversation-choice-storage.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const bot: PullRequestAuthor = { login: 'dependabot', avatarUrl: 'https://avatars.example/dependabot', isApp: true }
const person: PullRequestAuthor = { login: 'grace', avatarUrl: 'https://avatars.example/grace' }
const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const filterButton = Locator.attr('data-pr-conversation-filter')
const filterMenu = Locator.attr('data-pr-conversation-filter-menu')
const filterItem = (key: 'bots' | 'resolved' | 'events') => Locator.inside(filterMenu, Locator.attr('data-pr-conversation-filter-item', key))
const orderButton = Locator.attr('data-pr-conversation-order')
const hiddenLine = Locator.attr('data-pr-conversation-hidden')
const hiddenSentence = Locator.attr('data-pr-hidden-sentence')
const showHiddenButton = Locator.attr('data-pr-show-hidden')
const toolbar = Locator.attr('data-pr-conversation-toolbar')
const textbox = (name: string) => HtmlLocator.role('textbox', { name })
const inThread = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-pr-thread', id), locator)

const panelSceneOf = (activity: PullRequestActivity, threads: ReadonlyArray<LinkedThread> = []) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity, linkedThreads: threads })
  })

const conversationScene = (activity: PullRequestActivity, threads: ReadonlyArray<LinkedThread> = []) =>
  Effect.map(panelSceneOf(activity, threads), s => settleActivityRead(s.click(button('Discussion')), activity))

const accepted = (write: PullRequestReviewWrite) => reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
const focused = [HtmlCommand.Focus, { found: true }] as const

const openFilterMenu = (s: Effect.Success<ReturnType<typeof conversationScene>>) =>
  s
    .childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedOpen({ triggerId: CONVERSATION_FILTER_BUTTON_ID }))
    .expectMount(MoveFocusWithArrows({}))

const choiceKeyOf = (s: Effect.Success<ReturnType<typeof conversationScene>>) =>
  s.current.subscriptions().find(key => key.startsWith('conversation-choice:')) ?? ''

const loadedChoice = (s: Effect.Success<ReturnType<typeof conversationScene>>, choice: ConversationChoice) => {
  s.subscription(choiceKeyOf(s), gotConversationMessage(ConversationMessage.LoadedConversationChoice({ choice })))
  return s.resolve(
    ReadPullRequestTimeline,
    PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({
      pullRequest: target,
      before: null,
      page: makeFoundTimelinePage(makePullRequestTimeline()),
    }),
  )
}

const resolveChoiceChange = (s: Effect.Success<ReturnType<typeof conversationScene>>, change: ConversationChoiceChange) => {
  s.expectExact(ChangeConversationChoice.make({ change })).resolve(
    ChangeConversationChoice,
    gotConversationMessage(ConversationMessage.KeptConversationChoice()),
  )
  return s
}

const toggleFilter = (s: Effect.Success<ReturnType<typeof conversationScene>>, filter: 'bots' | 'resolved', checked: boolean) => {
  s.click(filterItem(filter))
  return resolveChoiceChange(s, { _tag: 'Filter', filter, checked })
}

const switchOrder = (s: Effect.Success<ReturnType<typeof conversationScene>>, order: 'oldest' | 'newest') => {
  s.click(orderButton)
  return resolveChoiceChange(s, { _tag: 'Order', order })
}

const commentIds = (s: Effect.Success<ReturnType<typeof conversationScene>>) =>
  s.all(Locator.attr('data-pr-remark')).map(node => node.attrs?.['data-pr-remark'] ?? '')

const botNote = makePullRequestComment({ id: 'bot-note', author: bot, body: 'Bot note', createdAt: '2026-12-13T09:00:00Z' })
const humanNote = makePullRequestComment({ id: 'human-note', author: person, body: 'Human note', createdAt: '2026-12-13T09:30:00Z' })
const botApproval = makeSubmittedReview({ id: 'bot-approval', author: bot, state: 'approved', body: 'Looks good', createdAt: '2026-12-13T10:00:00Z' })
const botChanges = makeSubmittedReview({
  id: 'bot-changes',
  author: bot,
  state: 'changes-requested',
  body: 'Please fix',
  createdAt: '2026-12-13T10:30:00Z',
})
const botReviewed = makeSubmittedReview({ id: 'bot-reviewed', author: bot, state: 'commented', body: 'Bot summary', createdAt: '2026-12-13T11:00:00Z' })
const humanDismissed = makeSubmittedReview({
  id: 'human-dismissed',
  author: person,
  state: 'dismissed',
  body: 'Old review',
  createdAt: '2026-12-13T11:30:00Z',
})
const humanThread = makeReviewThread({
  id: 'human-thread',
  path: 'src/queue.ts',
  comments: [makePullRequestComment({ id: 'human-thread-comment', author: person, body: 'Why open?', createdAt: '2026-12-13T12:00:00Z' })],
})
const botThread = makeReviewThread({
  id: 'bot-thread',
  path: 'src/bot.ts',
  comments: [makePullRequestComment({ id: 'bot-thread-comment', author: bot, body: 'Bot remark', createdAt: '2026-12-13T12:30:00Z' })],
})
const resolvedHumanThread = makeReviewThread({
  id: 'resolved-human-thread',
  path: 'src/done.ts',
  isResolved: true,
  comments: [makePullRequestComment({ id: 'resolved-human-comment', author: person, body: 'Done', createdAt: '2026-12-13T13:00:00Z' })],
})
const resolvedBotThread = makeReviewThread({
  id: 'resolved-bot-thread',
  path: 'src/done-bot.ts',
  isResolved: true,
  comments: [makePullRequestComment({ id: 'resolved-bot-comment', author: bot, body: 'Bot done', createdAt: '2026-12-13T13:30:00Z' })],
})

const mixedActivity = () =>
  makePullRequestActivity({
    comments: [botNote, humanNote],
    reviews: [botApproval, botChanges, botReviewed, humanDismissed],
    threads: [humanThread, botThread, resolvedHumanThread, resolvedBotThread],
  })

describe('Pull request panel: filter and order the conversation', () => {
  it.effect(
    'shows no toolbar without a remark, hides bots and resolved remarks with a count, counts a both-reason remark once, and shows them again without changing the choice',
    () =>
      Effect.gen(function* () {
        const empty = yield* conversationScene(makePullRequestActivity())
        empty.expect(toolbar).toBeAbsent()
        empty.expect(Locator.text('Nobody has commented yet.')).toExist()

        const s = yield* conversationScene(mixedActivity())
        s.expect(toolbar).toExist()
        s.expect(filterButton).toHaveText('Filter')
        s.expect(filterButton).toHaveAttribute('data-pr-conversation-filter', '0')
        s.expect(orderButton).toHaveText('Oldest first')
        s.expect(hiddenLine).toBeAbsent()
        expect(commentIds(s)).toEqual([
          'bot-note',
          'human-note',
          'bot-approval',
          'bot-changes',
          'bot-reviewed',
          'human-dismissed',
          'human-thread-comment',
          'bot-thread-comment',
        ])
        expect(s.all(Locator.attr('data-pr-thread'))).toHaveLength(4)

        openFilterMenu(s)
        s.expect(filterMenu).toExist()
        s.expect(filterItem('bots')).toHaveAttribute('aria-checked', 'false')
        s.expect(filterItem('resolved')).toHaveAttribute('aria-checked', 'false')
        toggleFilter(s, 'bots', true)
        s.expect(filterMenu).toExist()
        s.expect(filterItem('bots')).toHaveAttribute('aria-checked', 'true')
        s.expect(filterButton).toHaveText('Filter · 1')
        s.expect(hiddenSentence).toHaveText('4 remarks are hidden: 4 from bots.')
        expect(commentIds(s)).toEqual(['human-note', 'bot-approval', 'bot-changes', 'human-dismissed', 'human-thread-comment'])
        s.expect(Locator.attr('data-pr-thread', 'bot-thread')).toBeAbsent()
        s.expect(Locator.attr('data-pr-thread', 'resolved-bot-thread')).toBeAbsent()
        s.expect(Locator.attr('data-pr-thread', 'resolved-human-thread')).toExist()

        toggleFilter(s, 'resolved', true)
        s.expect(filterMenu).toExist()
        s.expect(filterItem('resolved')).toHaveAttribute('aria-checked', 'true')
        s.expect(filterButton).toHaveText('Filter · 2')
        s.expect(hiddenSentence).toHaveText('6 remarks are hidden: 4 from bots, 2 resolved.')
        expect(commentIds(s)).toEqual(['human-note', 'bot-approval', 'bot-changes', 'human-thread-comment'])
        s.expect(Locator.attr('data-pr-thread', 'resolved-human-thread')).toBeAbsent()

        s.click(showHiddenButton)
        s.expect(showHiddenButton).toHaveText('Hide them again')
        s.expect(hiddenSentence).toHaveText('Showing 6 remarks your filter hides: 4 from bots, 2 resolved.')
        s.expect(filterButton).toHaveText('Filter · 2')
        expect(commentIds(s)).toEqual([
          'bot-note',
          'human-note',
          'bot-approval',
          'bot-changes',
          'bot-reviewed',
          'human-dismissed',
          'human-thread-comment',
          'bot-thread-comment',
        ])
        expect(s.all(Locator.attr('data-pr-thread'))).toHaveLength(4)
        s.click(showHiddenButton)
        s.expect(showHiddenButton).toHaveText('Show them')
        s.expect(hiddenSentence).toHaveText('6 remarks are hidden: 4 from bots, 2 resolved.')
        expect(commentIds(s)).toEqual(['human-note', 'bot-approval', 'bot-changes', 'human-thread-comment'])

        s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
        s.expect(filterMenu).toBeAbsent()
        s.expect(filterButton).toHaveText('Filter · 2')
        s.expect(hiddenLine).toExist()
      }),
  )

  it.effect('keeps the menu open while checking, closes it on Escape, and switches order keeping half-written text and the truncation note', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'thread-1',
        comments: [
          makePullRequestComment({ id: 'thread-old', createdAt: '2026-12-13T12:00:00Z' }),
          makePullRequestComment({ id: 'thread-new', createdAt: '2026-12-13T12:05:00Z' }),
        ],
      })
      const activity = makePullRequestActivity({
        comments: [
          makePullRequestComment({ id: 'first', createdAt: '2026-12-13T09:00:00Z' }),
          makePullRequestComment({ id: 'second', createdAt: '2026-12-13T10:00:00Z' }),
        ],
        threads: [thread],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 12,
      })
      const s = yield* conversationScene(activity)
      const moreNote = Locator.text('2 of 12 comments read.')
      const loadMore = Locator.attr('data-pr-load-more')
      s.expect(moreNote).toExist()
      s.expect(loadMore).toExist()
      const box = textbox('Comment on the pull request')
      s.type(box, 'Half written')

      openFilterMenu(s)
      toggleFilter(s, 'bots', true)
      s.expect(filterMenu).toExist()
      toggleFilter(s, 'resolved', true)
      s.expect(filterMenu).toExist()
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(filterMenu).toBeAbsent()
      s.expect(filterButton).toHaveText('Filter · 2')
      s.expect(filterItem('bots')).toBeAbsent()

      const orderedOldest = ['first', 'second', 'thread-old', 'thread-new']
      expect(commentIds(s)).toEqual(orderedOldest)
      s.expect(box).toHaveValue('Half written')
      switchOrder(s, 'newest')
      s.expect(orderButton).toHaveAttribute('data-pr-conversation-order', 'newest')
      s.expect(orderButton).toHaveText('Newest first')
      expect(commentIds(s)).toEqual(['thread-old', 'thread-new', 'second', 'first'])
      s.expect(inThread('thread-1', Locator.attr('data-pr-remark', 'thread-old'))).toExist()
      s.expect(box).toHaveValue('Half written')
      s.expect(moreNote).toExist()
      switchOrder(s, 'oldest')
      s.expect(orderButton).toHaveAttribute('data-pr-conversation-order', 'oldest')
      s.expect(orderButton).toHaveText('Oldest first')
      expect(commentIds(s)).toEqual(orderedOldest)
      s.expect(box).toHaveValue('Half written')
      s.expect(moreNote).toExist()
    }),
  )

  it.effect('writes nothing on opening, sends only the changed setting, and two open panels do not overwrite each other', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      const activity = makePullRequestActivity({ comments: [botNote, humanNote] })
      const panelA = yield* conversationScene(activity)
      const panelB = yield* conversationScene(activity)
      loadedChoice(panelA, yield* readConversationChoice)
      loadedChoice(panelB, yield* readConversationChoice)
      expect(held.size).toBe(0)
      expect(panelA.current.subscriptions().some(key => key.startsWith('keep-conversation-choice'))).toBe(false)
      expect(panelB.current.subscriptions().some(key => key.startsWith('keep-conversation-choice'))).toBe(false)

      openFilterMenu(panelB)
      toggleFilter(panelB, 'bots', true)
      panelB.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      yield* changeConversationChoice({ _tag: 'Filter', filter: 'bots', checked: true })
      expect(JSON.parse(held.get(CONVERSATION_CHOICE_STORAGE_KEY) ?? '')).toMatchObject({ filters: { bots: true }, order: 'oldest' })

      switchOrder(panelA, 'newest')
      yield* changeConversationChoice({ _tag: 'Order', order: 'newest' })
      panelA.expect(filterButton).toHaveText('Filter')
      panelA.expect(orderButton).toHaveText('Newest first')
      panelB.expect(filterButton).toHaveText('Filter · 1')
      panelB.expect(orderButton).toHaveText('Oldest first')
      expect(JSON.parse(held.get(CONVERSATION_CHOICE_STORAGE_KEY) ?? '')).toMatchObject({
        filters: { bots: true, resolved: false },
        order: 'newest',
      })

      const next = yield* conversationScene(activity)
      const remembered = yield* readConversationChoice
      expect(remembered).toEqual({ filters: { bots: true, resolved: false, events: false }, order: 'newest' })
      loadedChoice(next, remembered)
      next.expect(filterButton).toHaveText('Filter · 1')
      next.expect(orderButton).toHaveText('Newest first')
      next.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 from bots.')
      expect(commentIds(next)).toEqual(['human-note'])
    }),
  )

  it.effect('keeps a discussion whose reply is held in a pending review after a filter change', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'held-thread',
        comments: [makePullRequestComment({ id: 'held-comment', author: bot, body: 'Bot remark' })],
      })
      const activity = makePullRequestActivity({ threads: [thread] })
      const s = yield* conversationScene(activity)
      const reply = { _tag: 'Reply', threadId: 'held-thread', body: 'Because.' } as const
      s.click(inThread('held-thread', button('Reply')))
        .resolve(...focused)
        .type(textbox('Reply to the thread on src/queue.ts, line 2'), reply.body)
        .submit(Locator.attr('data-pr-review-form', 'Reply'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: reply }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reply, output: { _tag: 'HeldInPendingReview' } })),
        )
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.expect(Locator.attr('data-pr-held-reply', 'held-thread')).toExist()
      s.expect(filterMenu).toBeAbsent()
      openFilterMenu(s)
      toggleFilter(s, 'bots', true)
      s.expect(Locator.attr('data-pr-thread', 'held-thread')).toExist()
      s.expect(inThread('held-thread', Locator.attr('data-pr-held-reply', 'held-thread'))).toExist()
      s.expect(hiddenLine).toBeAbsent()
      toggleFilter(s, 'bots', false)
      toggleFilter(s, 'bots', true)
      s.expect(Locator.attr('data-pr-thread', 'held-thread')).toExist()
      s.expect(inThread('held-thread', Locator.attr('data-pr-held-reply', 'held-thread'))).toExist()
    }),
  )

  it.effect('keeps a resolved discussion after a reply succeeds, then hides it when the filter choice changes', () =>
    Effect.gen(function* () {
      const resolved = makeReviewThread({
        id: 'resolved-thread',
        isResolved: true,
        comments: [makePullRequestComment({ id: 'resolved-comment', author: person, body: 'Done' })],
      })
      const activity = makePullRequestActivity({ threads: [resolved] })
      const s = yield* conversationScene(activity)
      openFilterMenu(s)
      toggleFilter(s, 'resolved', true)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-pr-thread', 'resolved-thread')).toBeAbsent()
      s.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 resolved.')
      s.click(showHiddenButton)
      s.expect(Locator.attr('data-pr-thread', 'resolved-thread')).toExist()
      s.click(inThread('resolved-thread', Locator.attr('aria-expanded')))
      s.expect(inThread('resolved-thread', button('Reply'))).toExist()
      const reply = { _tag: 'Reply', threadId: 'resolved-thread', body: 'Because.' } as const
      s.click(inThread('resolved-thread', button('Reply')))
        .resolve(...focused)
        .type(textbox('Reply to the thread on src/queue.ts, line 2'), reply.body)
        .submit(Locator.attr('data-pr-review-form', 'Reply'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: reply }))
        .resolve(WritePullRequestReview, accepted(reply))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.expect(Locator.attr('data-pr-thread', 'resolved-thread')).toExist()
      s.expect(hiddenLine).toBeAbsent()
      openFilterMenu(s)
      toggleFilter(s, 'resolved', false)
      toggleFilter(s, 'resolved', true)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-pr-thread', 'resolved-thread')).toBeAbsent()
      s.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 resolved.')
    }),
  )

  it.effect('keeps a bot discussion after its last comments are loaded here', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'long-bot-thread',
        nextCommentsCursor: 'more',
        comments: [makePullRequestComment({ id: 'bot-first', author: bot, body: 'Bot first' })],
      })
      const activity = makePullRequestActivity({ threads: [thread] })
      const s = yield* conversationScene(activity)
      openFilterMenu(s)
      toggleFilter(s, 'bots', true)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-pr-thread', 'long-bot-thread')).toExist()
      s.expect(hiddenLine).toBeAbsent()
      s.click(inThread('long-bot-thread', button('Load more comments')))
        .expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'long-bot-thread', cursor: 'more' }))
        .resolve(
          ReadReviewThreadComments,
          reviewing(
            ReviewMessage.SucceededReadThreadComments({
              threadId: 'long-bot-thread',
              cursor: 'more',
              output: {
                _tag: 'Found',
                page: { comments: [makePullRequestComment({ id: 'bot-last', author: bot, body: 'Bot last' })], nextCommentsCursor: null },
              },
            }),
          ),
        )
      s.expect(Locator.attr('data-pr-thread', 'long-bot-thread')).toExist()
      s.expect(Locator.attr('data-pr-remark', 'bot-last')).toExist()
      s.expect(hiddenLine).toBeAbsent()
      openFilterMenu(s)
      toggleFilter(s, 'bots', false)
      toggleFilter(s, 'bots', true)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-pr-thread', 'long-bot-thread')).toBeAbsent()
      s.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 from bots.')
    }),
  )

  it.effect('keeps a bot discussion hidden after the conversation is read again and the thread comments are read again', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'long-bot-thread',
        nextCommentsCursor: 'more',
        comments: [makePullRequestComment({ id: 'bot-first', author: bot, body: 'Bot first' })],
      })
      const activity = makePullRequestActivity({ threads: [thread] })
      const s = yield* conversationScene(activity)
      const page = (nextCommentsCursor: string | null) =>
        reviewing(
          ReviewMessage.SucceededReadThreadComments({
            threadId: 'long-bot-thread',
            cursor: 'more',
            output: {
              _tag: 'Found',
              page: {
                comments: [
                  makePullRequestComment({ id: 'bot-first', author: bot, body: 'Bot first' }),
                  makePullRequestComment({ id: 'bot-last', author: bot, body: 'Bot last' }),
                ],
                nextCommentsCursor,
              },
            },
          }),
        )
      s.click(inThread('long-bot-thread', button('Load more comments')))
        .expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'long-bot-thread', cursor: 'more' }))
        .resolve(ReadReviewThreadComments, page(null))
      s.expect(Locator.attr('data-pr-thread', 'long-bot-thread')).toExist()
      openFilterMenu(s)
      toggleFilter(s, 'bots', true)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-pr-thread', 'long-bot-thread')).toBeAbsent()
      s.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 from bots.')
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'long-bot-thread', cursor: 'more' })).resolve(
        ReadReviewThreadComments,
        page(null),
      )
      s.expect(Locator.attr('data-pr-thread', 'long-bot-thread')).toBeAbsent()
      s.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 from bots.')
    }),
  )

  it.effect('keeps a resolved discussion whose unanswered reply the person confirms as sent, then hides it after a filter toggle', () =>
    Effect.gen(function* () {
      const resolved = makeReviewThread({
        id: 'resolved-thread',
        isResolved: true,
        comments: [makePullRequestComment({ id: 'resolved-comment', author: person, body: 'Done' })],
      })
      const activity = makePullRequestActivity({ threads: [resolved] })
      const s = yield* conversationScene(activity)
      openFilterMenu(s)
      toggleFilter(s, 'resolved', true)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.click(showHiddenButton)
      s.click(inThread('resolved-thread', Locator.attr('aria-expanded')))
      const reply = { _tag: 'Reply', threadId: 'resolved-thread', body: 'Because.' } as const
      s.click(inThread('resolved-thread', button('Reply')))
        .resolve(...focused)
        .type(textbox('Reply to the thread on src/queue.ts, line 2'), reply.body)
        .submit(Locator.attr('data-pr-review-form', 'Reply'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: reply }))
        .resolve(WritePullRequestReview, reviewing(ReviewMessage.FailedWriteReview({ pullRequest: target, write: reply, message: 'The connection closed' })))
      s.click(button('It is there'))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.expect(Locator.attr('data-pr-thread', 'resolved-thread')).toExist()
      s.expect(hiddenLine).toBeAbsent()
      openFilterMenu(s)
      toggleFilter(s, 'resolved', false)
      toggleFilter(s, 'resolved', true)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-pr-thread', 'resolved-thread')).toBeAbsent()
      s.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 resolved.')
    }),
  )

  it.effect('does not touch a resolved discussion when an unanswered reply is confirmed not sent', () =>
    Effect.gen(function* () {
      const resolved = makeReviewThread({
        id: 'resolved-thread',
        isResolved: true,
        comments: [makePullRequestComment({ id: 'resolved-comment', author: person, body: 'Done' })],
      })
      const activity = makePullRequestActivity({ threads: [resolved] })
      const s = yield* conversationScene(activity)
      openFilterMenu(s)
      toggleFilter(s, 'resolved', true)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.click(showHiddenButton)
      s.click(inThread('resolved-thread', Locator.attr('aria-expanded')))
      const reply = { _tag: 'Reply', threadId: 'resolved-thread', body: 'Because.' } as const
      s.click(inThread('resolved-thread', button('Reply')))
        .resolve(...focused)
        .type(textbox('Reply to the thread on src/queue.ts, line 2'), reply.body)
        .submit(Locator.attr('data-pr-review-form', 'Reply'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: reply }))
        .resolve(WritePullRequestReview, reviewing(ReviewMessage.FailedWriteReview({ pullRequest: target, write: reply, message: 'The connection closed' })))
      s.click(button('It is not there'))
      s.expect(Locator.attr('data-pr-thread', 'resolved-thread')).toExist()
      s.click(Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), button('Cancel')))
        .expect(Locator.attr('data-pr-review-form', 'Reply'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-thread', 'resolved-thread'))
        .toExist()
        .expect(inThread('resolved-thread', Locator.attr('data-pr-closed-text', 'reply')))
        .toHaveText(/Unfinished reply.*Because\./u)
      s.expect(showHiddenButton).toBeAbsent()
      s.click(inThread('resolved-thread', Locator.attr('data-pr-discard-closed')))
        .resolve(...focused)
        .expect(Locator.attr('data-pr-thread', 'resolved-thread'))
        .toExist()
        .expect(showHiddenButton)
        .toHaveText('Hide them again')
        .click(showHiddenButton)
        .expect(Locator.attr('data-pr-thread', 'resolved-thread'))
        .toBeAbsent()
        .expect(hiddenSentence)
        .toHaveText('1 remark is hidden: 1 resolved.')
        .expect(showHiddenButton)
        .toHaveText('Show them')
    }),
  )

  it.effect('keeps a discussion just resolved here visible while resolved remarks are hidden, until the filter choice changes', () =>
    Effect.gen(function* () {
      const open = makeReviewThread({
        id: 'thread-1',
        comments: [makePullRequestComment({ id: 'thread-comment-1', body: 'Why?' })],
      })
      const activity = () => makePullRequestActivity({ threads: [open] })
      const resolved = () => makePullRequestActivity({ threads: [makeReviewThread({ id: 'thread-1', isResolved: true, comments: open.comments })] })
      const s = yield* conversationScene(activity())
      openFilterMenu(s)
      toggleFilter(s, 'resolved', true)
      s.expect(filterMenu).toExist()
      s.click(inThread('thread-1', button('Resolve')))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: { _tag: 'SetThreadResolved', threadId: 'thread-1', resolved: true } }))
        .resolve(WritePullRequestReview, accepted({ _tag: 'SetThreadResolved', threadId: 'thread-1', resolved: true }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: resolved() })
      s.expectMount(MoveFocusWithArrows({}))
      s.expect(Locator.attr('data-pr-thread', 'thread-1')).toExist()
      s.expect(hiddenLine).toBeAbsent()
      s.expect(filterMenu).toExist()
      toggleFilter(s, 'resolved', false)
      s.expect(filterItem('resolved')).toHaveAttribute('aria-checked', 'false')
      toggleFilter(s, 'resolved', true)
      s.expect(filterItem('resolved')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-pr-thread', 'thread-1')).toBeAbsent()
      s.expect(hiddenSentence).toHaveText('1 remark is hidden: 1 resolved.')
    }),
  )

  it.effect('leaves Fix all open remarks and its prompt unchanged under a filter', () =>
    Effect.gen(function* () {
      const adminThread = makeReviewThread({
        id: 'admin-thread',
        path: 'src/queue.ts',
        comments: [makePullRequestComment({ id: 'admin-comment', author: person, body: 'Why open?', createdAt: '2026-12-13T10:00:00Z' })],
      })
      const botOpenThread = makeReviewThread({
        id: 'bot-open-thread',
        path: 'src/bot.ts',
        comments: [makePullRequestComment({ id: 'bot-open-comment', author: bot, body: 'Bot open remark', createdAt: '2026-12-13T11:00:00Z' })],
      })
      const resolved = makeReviewThread({
        id: 'done-thread',
        path: 'src/done.ts',
        isResolved: true,
        comments: [makePullRequestComment({ id: 'done-comment', body: 'Done', createdAt: '2026-12-13T12:00:00Z' })],
      })
      const activity = makePullRequestActivity({ threads: [adminThread, botOpenThread, resolved] })
      const s = yield* conversationScene(activity, [
        { threadId: ThreadId.make('t1'), title: 'Queue merges', linkedAt: DateTime.makeUnsafe('2026-12-13T09:00:00Z') },
      ])
      const label = 'Fix 2 open remarks in thread'
      const prompt = fixAllFindingsPrompt(detail, openFindingsOf(activity, initialReviewState).findings, { missing: false }).text
      s.expect(button(label)).toExist()

      openFilterMenu(s)
      toggleFilter(s, 'bots', true)
      toggleFilter(s, 'resolved', true)
      s.click(showHiddenButton)
      s.click(showHiddenButton)
      s.childEmit(Dialog, CONVERSATION_FILTER_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(button(label)).toExist()
      s.expect(filterButton).toHaveText('Filter · 2')

      s.click(button(label))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(
          ReadPullRequestLinkedThreads,
          PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({
            output: { threads: [{ threadId: ThreadId.make('t1'), title: 'Queue merges', linkedAt: DateTime.makeUnsafe('2026-12-13T09:00:00Z') }] },
          }),
        )
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't1' } }),
        )
    }),
  )
})
