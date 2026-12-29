import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { conversationEntriesOf } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestAuthor } from '../../../src/domain/pull-request.ts'
import { makePullRequestActivity, makePullRequestComment, makeReviewThread, makeSubmittedReview } from '../../support/pull-request-fixtures.ts'
import type { HandoffView } from '../../../src/ui/pull-request-handoff/handoff-state.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import type { PullRequestReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { conversationEntryIdOf, hiddenRemarksSentence, filterConversationEntries } from '../../../src/ui/pull-request-conversation/conversation-filter.ts'
import type { ConversationFilterOptions } from '../../../src/ui/pull-request-conversation/conversation-filter.ts'

const bot: PullRequestAuthor = { login: 'dependabot', avatarUrl: 'https://avatars.example/dependabot', isApp: true }
const person: PullRequestAuthor = { login: 'grace', avatarUrl: 'https://avatars.example/grace' }

const optionsOf = (overrides: Partial<ConversationFilterOptions> = {}): ConversationFilterOptions => ({
  filters: { bots: false, resolved: false },
  showAll: false,
  revealed: [],
  touchedHere: [],
  review: initialReviewState,
  handoffView: null,
  ...overrides,
})

const reviewStateWith = (overrides: Partial<PullRequestReviewState>): PullRequestReviewState => ({ ...initialReviewState, ...overrides })

const botNote = makePullRequestComment({ id: 'bot-comment', author: bot, body: 'Automated note', createdAt: '2026-12-13T10:00:00Z' })
const humanNote = makePullRequestComment({ id: 'human-comment', author: person, body: 'Human note', createdAt: '2026-12-13T09:00:00Z' })
const botApproval = makeSubmittedReview({ id: 'bot-approval', author: bot, state: 'approved', createdAt: '2026-12-13T11:00:00Z' })
const botChanges = makeSubmittedReview({ id: 'bot-changes', author: bot, state: 'changes-requested', createdAt: '2026-12-13T11:30:00Z' })
const botReviewed = makeSubmittedReview({ id: 'bot-reviewed', author: bot, state: 'commented', body: 'Bot summary', createdAt: '2026-12-13T12:00:00Z' })
const botDismissed = makeSubmittedReview({ id: 'bot-dismissed', author: bot, state: 'dismissed', createdAt: '2026-12-13T12:30:00Z' })
const botThread = makeReviewThread({
  id: 'bot-thread',
  comments: [makePullRequestComment({ id: 'bot-thread-comment', author: bot, body: 'Bot remark', createdAt: '2026-12-13T13:00:00Z' })],
})
const mixedThread = makeReviewThread({
  id: 'mixed-thread',
  comments: [
    makePullRequestComment({ id: 'mixed-one', author: bot, body: 'Bot first', createdAt: '2026-12-13T14:00:00Z' }),
    makePullRequestComment({ id: 'mixed-two', author: person, body: 'Person second', createdAt: '2026-12-13T14:05:00Z' }),
  ],
})
const resolvedThread = makeReviewThread({
  id: 'resolved-thread',
  isResolved: true,
  comments: [makePullRequestComment({ id: 'resolved-comment', author: person, body: 'Done', createdAt: '2026-12-13T15:00:00Z' })],
})
const resolvedBotThread = makeReviewThread({
  id: 'resolved-bot-thread',
  isResolved: true,
  comments: [makePullRequestComment({ id: 'resolved-bot-comment', author: bot, body: 'Bot done', createdAt: '2026-12-13T15:30:00Z' })],
})

const idsOf = (activity: PullRequestActivity, options: Partial<ConversationFilterOptions> = {}) =>
  filterConversationEntries(conversationEntriesOf(activity), optionsOf(options)).entries.map(conversationEntryIdOf)

describe('conversation filter', () => {
  it('shows everything oldest first by default', () => {
    const activity = makePullRequestActivity({ comments: [botNote, humanNote], threads: [resolvedThread, mixedThread] })
    const entries = conversationEntriesOf(activity)
    const filtered = filterConversationEntries(entries, optionsOf())
    expect(filtered.hidden).toEqual({ total: 0, bots: 0, resolved: 0 })
    expect(filtered.entries.map(entry => entry.at)).toEqual(entries.map(entry => entry.at))
  })

  it('hides comments by bots and bot reviews except approvals and change requests', () => {
    const activity = makePullRequestActivity({
      comments: [botNote, humanNote],
      reviews: [botApproval, botChanges, botReviewed, botDismissed],
      threads: [botThread, mixedThread],
    })
    expect(idsOf(activity, { filters: { bots: true, resolved: false } })).toEqual(['human-comment', 'bot-approval', 'bot-changes', 'mixed-thread'])
    const filtered = filterConversationEntries(conversationEntriesOf(activity), optionsOf({ filters: { bots: true, resolved: false } }))
    expect(filtered.hidden).toEqual({ total: 4, bots: 4, resolved: 0 })
  })

  it('keeps a bot discussion while it has comments left to load, hides it once all loaded comments are bots, and keeps it when its further comments were loaded here', () => {
    const unread = makeReviewThread({
      id: 'unread-bot-thread',
      nextCommentsCursor: 'more',
      comments: [makePullRequestComment({ id: 'first-bot', author: bot })],
    })
    const activity = makePullRequestActivity({ threads: [unread, botThread] })
    expect(idsOf(activity, { filters: { bots: true, resolved: false } })).toEqual(['unread-bot-thread'])
    const loaded = reviewStateWith({
      laterComments: {
        'unread-bot-thread': {
          comments: [makePullRequestComment({ id: 'second-bot', author: bot })],
          nextCommentsCursor: null,
        },
      },
    })
    expect(idsOf(activity, { filters: { bots: true, resolved: false }, review: loaded })).toEqual([])
    expect(idsOf(activity, { filters: { bots: true, resolved: false }, review: loaded, touchedHere: ['unread-bot-thread'] })).toEqual(['unread-bot-thread'])
  })

  it('hides resolved discussions and dismissed reviews', () => {
    const activity = makePullRequestActivity({
      reviews: [botDismissed, botApproval],
      threads: [resolvedThread, botThread],
    })
    expect(idsOf(activity, { filters: { bots: false, resolved: true } })).toEqual(['bot-approval', 'bot-thread'])
    const filtered = filterConversationEntries(conversationEntriesOf(activity), optionsOf({ filters: { bots: false, resolved: true } }))
    expect(filtered.hidden).toEqual({ total: 2, bots: 0, resolved: 2 })
  })

  it('counts a remark hidden by both reasons once and says how many are hidden', () => {
    const activity = makePullRequestActivity({ threads: [resolvedBotThread, resolvedThread] })
    const filtered = filterConversationEntries(conversationEntriesOf(activity), optionsOf({ filters: { bots: true, resolved: true } }))
    expect(filtered.hidden).toEqual({ total: 2, bots: 1, resolved: 1 })
    expect(hiddenRemarksSentence(filtered.hidden)).toBe('2 remarks are hidden: 1 from bots, 1 resolved.')
    expect(hiddenRemarksSentence({ total: 1, bots: 1, resolved: 0 })).toBe('1 remark is hidden: 1 from bots.')
    expect(hiddenRemarksSentence({ total: 5, bots: 3, resolved: 2 })).toBe('5 remarks are hidden: 3 from bots, 2 resolved.')
    expect(hiddenRemarksSentence({ total: 1, bots: 1, resolved: 0 }, true)).toBe('Showing 1 remark your filter hides: 1 from bots.')
    expect(hiddenRemarksSentence({ total: 5, bots: 3, resolved: 2 }, true)).toBe('Showing 5 remarks your filter hides: 3 from bots, 2 resolved.')
  })

  it('never hides a remark where a reply or edit is being written', () => {
    const activity = makePullRequestActivity({
      comments: [botNote],
      reviews: [botDismissed],
      threads: [resolvedBotThread],
    })
    const reply = reviewStateWith({
      drafts: { ...initialReviewState.drafts, texts: [{ field: { _tag: 'Reply', threadId: 'resolved-bot-thread' }, text: 'Half written' }] },
    })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: reply })).toEqual(['resolved-bot-thread'])
    const edit = reviewStateWith({
      drafts: { ...initialReviewState.drafts, texts: [{ field: { _tag: 'Edit', commentId: 'bot-comment', place: 'conversation' }, text: 'Fix' }] },
    })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: edit })).toEqual(['bot-comment'])
    const editInThread = reviewStateWith({
      drafts: { ...initialReviewState.drafts, texts: [{ field: { _tag: 'Edit', commentId: 'resolved-bot-comment', place: 'thread' }, text: 'Fix' }] },
    })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: editInThread })).toEqual(['resolved-bot-thread'])
  })

  it('never hides a remark with a write that has no answer or failed, or with a running or failed task', () => {
    const activity = makePullRequestActivity({
      comments: [botNote],
      reviews: [botDismissed],
      threads: [resolvedBotThread],
    })
    const unanswered = reviewStateWith({
      drafts: {
        ...initialReviewState.drafts,
        unanswered: [
          { _tag: 'Reply', threadId: 'resolved-bot-thread', body: 'Sent' },
          { _tag: 'EditComment', commentId: 'bot-comment', place: 'conversation', body: 'Edited' },
        ],
      },
    })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: unanswered })).toEqual(['bot-comment', 'resolved-bot-thread'])

    const failedReaction = reviewStateWith({
      tasks: [{ key: 'reaction:bot-comment', failure: { _tag: 'Failed', message: 'away' } }],
    })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: failedReaction })).toEqual(['bot-comment'])
    const runningResolve = reviewStateWith({ tasks: [{ key: 'resolve:resolved-bot-thread', failure: null }] })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: runningResolve })).toEqual(['resolved-bot-thread'])
    const failedReply = reviewStateWith({ tasks: [{ key: 'reply:resolved-bot-thread', failure: { _tag: 'Failed', message: 'away' } }] })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: failedReply })).toEqual(['resolved-bot-thread'])
    const runningEdit = reviewStateWith({ tasks: [{ key: 'edit:bot-comment', failure: null }] })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: runningEdit })).toEqual(['bot-comment'])
  })

  it('never hides a remark where a handoff message is displayed, or a discussion whose reply is held in a pending review', () => {
    const activity = makePullRequestActivity({ comments: [botNote], threads: [resolvedThread, resolvedBotThread] })
    const handedOff = reviewStateWith({
      handedOff: { subject: { _tag: 'Finding', subjectId: 'bot-comment' }, threadTitle: 'Queue', unread: false, cut: false },
    })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: handedOff })).toEqual(['bot-comment'])
    const handoffView: HandoffView = {
      targets: { _tag: 'None' },
      running: null,
      problem: { subject: { _tag: 'Discussion', subjectId: 'resolved-thread' }, kind: { _tag: 'OtherDialogOpen' }, message: 'Another dialog is open.' },
      chooser: null,
      threadStarting: false,
    }
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, handoffView })).toEqual(['resolved-thread'])
    const held = reviewStateWith({ heldReplies: ['resolved-bot-thread'] })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, review: held })).toEqual(['resolved-bot-thread'])
    expect(idsOf(activity, { filters: { bots: false, resolved: true }, review: held })).toEqual(['bot-comment', 'resolved-bot-thread'])
  })

  it('never hides remarks or discussions touched here, including a thread comment id', () => {
    const activity = makePullRequestActivity({ comments: [botNote], threads: [resolvedBotThread, mixedThread] })
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, touchedHere: ['bot-comment'] })).toEqual(['bot-comment', 'mixed-thread'])
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, touchedHere: ['resolved-bot-thread'] })).toEqual(['mixed-thread', 'resolved-bot-thread'])
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, touchedHere: ['resolved-bot-comment'] })).toEqual(['mixed-thread', 'resolved-bot-thread'])
    expect(idsOf(activity, { filters: { bots: true, resolved: true }, touchedHere: ['mixed-one'] })).toEqual(['mixed-thread'])
  })

  it('shows hidden remarks when Show them is pressed or a remark id is revealed, and does not count a revealed remark as hidden', () => {
    const activity = makePullRequestActivity({ comments: [botNote, humanNote], reviews: [botReviewed] })
    const all = filterConversationEntries(conversationEntriesOf(activity), optionsOf({ filters: { bots: true, resolved: false }, showAll: true }))
    expect(all.entries.map(conversationEntryIdOf)).toEqual(['human-comment', 'bot-comment', 'bot-reviewed'])
    expect(all.hidden).toEqual({ total: 2, bots: 2, resolved: 0 })
    expect(hiddenRemarksSentence(all.hidden, true)).toBe('Showing 2 remarks your filter hides: 2 from bots.')
    const oneRevealed = filterConversationEntries(
      conversationEntriesOf(activity),
      optionsOf({ filters: { bots: true, resolved: false }, revealed: ['bot-comment'] }),
    )
    expect(oneRevealed.entries.map(conversationEntryIdOf)).toEqual(['human-comment', 'bot-comment'])
    expect(oneRevealed.hidden).toEqual({ total: 1, bots: 1, resolved: 0 })
    const allRevealed = filterConversationEntries(
      conversationEntriesOf(activity),
      optionsOf({ filters: { bots: true, resolved: false }, revealed: ['bot-comment', 'bot-reviewed'] }),
    )
    expect(allRevealed.entries.map(conversationEntryIdOf)).toEqual(['human-comment', 'bot-comment', 'bot-reviewed'])
    expect(allRevealed.hidden).toEqual({ total: 0, bots: 0, resolved: 0 })
  })
})
