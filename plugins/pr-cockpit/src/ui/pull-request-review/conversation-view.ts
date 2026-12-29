import { Mount } from '@effect/ui'
import { processState } from '@notrecode/kernel/process-state'
import { Match } from 'effect'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import type { ConversationEntry, PullRequestActivity, SubmittedReviewState } from '../../domain/pull-request-activity.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import type { PullRequestTimelineState } from '../pull-request-timeline/timeline-state.ts'
import { latestTimelineOf, timelineReadFailureOf } from '../pull-request-timeline/timeline-state.ts'
import { conversationTimelineOf } from './conversation-timeline.ts'
import type { ConversationTimelineRow } from './conversation-timeline.ts'
import { TimelineFailureLine, TimelineLoadEarlier, TimelineRow } from './timeline-view.ts'
import { verdictFreshnessOf } from '../../domain/verdict-freshness.ts'
import { BEFORE_LATEST_COMMITS } from '../components/pull-request-status-icons.ts'
import { css } from '@notrecode/design/css'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import { ConversationMessage } from '../pull-request-conversation/conversation-message.ts'
import {
  conversationMissingIndex,
  ConversationHiddenLineRef,
  ConversationLoadMore,
  ConversationRemarkRef,
} from '../pull-request-conversation/conversation-load-more.ts'
import type { ConversationLoadState } from '../pull-request-conversation/conversation-load-more.ts'
import {
  cachedConversationEntries,
  conversationEntryDependencyKey,
  conversationEntryKeyOf,
  sharedEntryContextKey,
} from '../pull-request-conversation/conversation-entry-key.ts'
import { ConversationScrollAnchor, conversationScrollLayoutKey } from '../pull-request-conversation/conversation-scroll-anchor.ts'
import { filterConversationEntries, hiddenRemarksSentence } from '../pull-request-conversation/conversation-filter.ts'
import type { ConversationHiddenCounts } from '../pull-request-conversation/conversation-filter.ts'
import type { ConversationState } from '../pull-request-conversation/conversation-state.ts'
import { ConversationArrivalNoticeRef, RemarkMarkTimer } from '../pull-request-conversation/remark-arrival.ts'
import type { RemarkArrival, RemarkArrivalTarget } from '../pull-request-conversation/remark-arrival.ts'
import { ConversationToolbar } from '../pull-request-conversation/conversation-toolbar.ts'
import { gotConversationMessage, PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { reviewFieldKey, ReviewMessage } from './pull-request-review-message.ts'
import type { ReviewField } from './pull-request-review-message.ts'
import { fieldTextOf, isTaskRunning, taskOf, threadCommentsOf, unansweredWriteOf } from './pull-request-review-state.ts'
import { isCommentBody } from '../../domain/pull-request-review.ts'
import {
  closeReopenBusyLabel,
  closeReopenClickAccepted,
  closeReopenFailureOf,
  closeReopenFailureText,
  closeReopenIsRunning,
  closeReopenLabel,
} from './close-reopen.ts'
import { ReactionBar, remarkHasHandoffFeedback, Remark } from './remark-view.ts'
import { reviewCardClasses } from './review-card-style.ts'
import { reviewing } from './review-context.ts'
import type { ActivityDisplay, ReviewContext, ReviewH } from './review-context.ts'
import { ReviewFieldForm, TaskProblem } from './review-field-view.ts'
import { MaybeSentNotice } from './review-notices.ts'
import { LostClosedTextLine } from './closed-text-view.ts'
import { closedTextOf } from './review-closed-texts.ts'
import { ThreadCard } from './review-thread-view.ts'

const styles = {
  conversation: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    minWidth: 0,
    '& > [data-pr-conversation-toolbar]': { marginBottom: 1 },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  listItem: css.class({ minWidth: 0 }),
  entry: css.class({
    paddingTop: 1,
    paddingInline: 1.5,
    paddingBottom: 1.5,
    minWidth: 0,
    contentVisibility: 'auto',
    containIntrinsicSize: 'auto 180px',
    scrollMarginTop: 'var(--pr-conversation-scroll-margin, 96px)',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  entryFocus: css.class({
    minWidth: 0,
    contentVisibility: 'auto',
    containIntrinsicSize: 'auto 180px',
    scrollMarginTop: 'var(--pr-conversation-scroll-margin, 96px)',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  bareEntry: css.class({
    paddingBlock: 0.5,
    paddingInline: 1.5,
    minWidth: 0,
    contentVisibility: 'auto',
    containIntrinsicSize: 'auto 120px',
    scrollMarginTop: 'var(--pr-conversation-scroll-margin, 96px)',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  lost: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    fontFamily: 'sans',
  }),
  lostNote: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  lostText: css.class({ margin: 0, color: 'fg', fontSize: 'sm', lineHeight: 'base', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  lostActions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75 }),
  line: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0 }),
  waitingText: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  toDiffButton: css.class({ marginLeft: 'auto' }),
  hiddenLine: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    minWidth: 0,
    paddingInline: 1.5,
    color: 'fg-muted',
    fontSize: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  arrivalNotice: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    minWidth: 0,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'accent-subtle',
    color: 'fg',
    fontSize: 'sm',
    scrollMarginTop: 'var(--pr-conversation-scroll-margin, 96px)',
  }),
  arrivalSentence: css.class({ margin: 0, overflowWrap: 'anywhere' }),
  lockedComposer: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  closeFailure: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.75, minWidth: 0 }),
  closeFailureText: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  arrivalLink: css.class({
    color: 'accent-ink',
    textUnderlineOffset: '3px',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
}

const reviewTexts = {
  approved: 'approved these changes',
  'changes-requested': 'requested changes',
  commented: 'reviewed',
  dismissed: 'left a review that was dismissed',
} satisfies Readonly<Record<SubmittedReviewState, string>>

interface RemarkMark {
  readonly target: RemarkArrivalTarget
  readonly markSeq: number
}

const Entry = (h: ReviewH, entry: ConversationEntry, context: ReviewContext, mark: RemarkMark | null) => {
  return Match.valueTags(entry, {
    Comment: entry => {
      const marked = mark !== null && mark.target._tag === 'Entry' && mark.target.entryId === entry.comment.id
      const cardClass = marked ? reviewCardClasses.markedCard : reviewCardClasses.card
      return h.div
        .key(conversationEntryKeyOf(entry))
        .ref(ConversationRemarkRef.at(entry.comment.id))
        .attr('data-pr-conversation-entry', conversationEntryKeyOf(entry))
        .attr('tabindex', '-1')
        .class(`${cardClass} ${styles.entry} ${reviewCardClasses.markable}`)
        .children(
          Remark(h, {
            remark: entry.comment,
            context,
            place: 'conversation',
            said: 'commented',
            fixable: true,
            marked,
          }),
        )
    },
    Review: entry => {
      const freshness = verdictFreshnessOf(entry.review, context.newestHeadSha)
      const said = `${reviewTexts[entry.review.state]}${freshness === 'before-latest-commits' ? BEFORE_LATEST_COMMITS : ''}`
      const bare = entry.review.body.trim() === '' && entry.review.reactions.length === 0 && !remarkHasHandoffFeedback(context, entry.review.id)
      const marked = mark !== null && mark.target._tag === 'Entry' && mark.target.entryId === entry.review.id
      const cardClass = bare
        ? styles.bareEntry
        : `${freshness === 'before-latest-commits' ? (marked ? reviewCardClasses.markedDashedCard : reviewCardClasses.dashedCard) : marked ? reviewCardClasses.markedCard : reviewCardClasses.card} ${styles.entry}`
      return h.div
        .key(conversationEntryKeyOf(entry))
        .ref(ConversationRemarkRef.at(entry.review.id))
        .attr('data-pr-conversation-entry', conversationEntryKeyOf(entry))
        .attr('tabindex', '-1')
        .class(`${cardClass} ${reviewCardClasses.markable} ${bare && marked ? reviewCardClasses.marked : ''}`)
        .attr('data-pr-verdict', entry.review.state)
        .attr('data-pr-verdict-freshness', freshness ?? undefined)
        .children(
          Remark(h, {
            remark: entry.review,
            context,
            place: 'conversation',
            said,
            fixable: true,
            verdict: { state: entry.review.state, freshness },
            marked,
          }),
        )
    },
    Thread: entry => {
      const comment = mark !== null && mark.target._tag === 'ThreadComment' && mark.target.threadId === entry.thread.id ? mark.target.commentId : null
      return h.div
        .key(conversationEntryKeyOf(entry))
        .ref(ConversationRemarkRef.at(entry.thread.id))
        .attr('data-pr-conversation-entry', conversationEntryKeyOf(entry))
        .attr('tabindex', '-1')
        .class(styles.entryFocus)
        .children(
          ThreadCard(h, {
            thread: entry.thread,
            context,
            onItsLine: false,
            markedCommentId: comment,
          }),
        )
    },
  })
}

interface MemoizedEntryInput {
  readonly entry: ConversationEntry
  readonly context: ReviewContext
  readonly mark: RemarkMark | null
}

const renderMemoizedEntry = (h: ReviewH, input: MemoizedEntryInput) => Entry(h, input.entry, input.context, input.mark)

const entryMemo = processState({
  key: '@notrecode/pr-cockpit/conversation-view#entryMemo',
  make: () => new WeakMap<ConversationEntry, { readonly key: string; readonly input: MemoizedEntryInput }>(),
})

const MemoizedEntry = (h: ReviewH, entry: ConversationEntry, context: ReviewContext, sharedKey: string, mark: RemarkMark | null) => {
  const markKey =
    mark === null
      ? ''
      : `${mark.markSeq}:${mark.target._tag}:${mark.target._tag === 'Entry' ? mark.target.entryId : `${mark.target.threadId}:${mark.target.commentId}`}`
  const key = `${sharedKey}|${conversationEntryDependencyKey(entry, context.review, context.reactors)}|${markKey}`
  const held = entryMemo.get(entry)
  if (held !== undefined && held.key === key) {
    return h.lazy(renderMemoizedEntry, held.input)
  }
  const input: MemoizedEntryInput = { entry, context, mark }
  entryMemo.set(entry, { key, input })
  return h.lazy(renderMemoizedEntry, input)
}

const comment: ReviewField = { _tag: 'Comment' }

const CloseReopenFailure = (h: ReviewH, context: ReviewContext, failure: NonNullable<ReturnType<typeof closeReopenFailureOf>>) => {
  const label = failure.busy ? closeReopenBusyLabel(failure.action) : closeReopenLabel(failure.action, false)
  const accepted = closeReopenClickAccepted({
    state: context.review.closeReopen,
    action: failure.action,
    comment: null,
    commentTaskRunning: isTaskRunning(taskOf(context.review, 'comment')),
    commentUnanswered: unansweredWriteOf(context.review, 'comment') !== null,
    actionRunning: context.actionRunning === true,
  })
  return h.div
    .class(styles.closeFailure)
    .attr('role', 'alert')
    .attr('data-pr-close-reopen-failure', failure.action)
    .children(
      h.p.class(styles.closeFailureText).children(closeReopenFailureText(failure.action, failure.commentPosted, failure.message)),
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
        .attr('data-pr-close-reopen-retry', failure.action)
        .attr('aria-busy', String(failure.busy))
        .disabled(!accepted)
        .on('click', reviewing(ReviewMessage.ClickedCloseReopen({ action: failure.action, pullRequest: failure.pullRequest, comment: null })))
        .children(label),
    )
}

const CloseReopenButton = (
  h: ReviewH,
  context: ReviewContext,
  options: {
    readonly action: 'close' | 'reopen'
    readonly withComment: boolean
    readonly busy: boolean
    readonly busyAction: 'close' | 'reopen' | null
    readonly disabled: boolean
  },
) => {
  const label = options.busy && options.busyAction !== null ? closeReopenBusyLabel(options.busyAction) : closeReopenLabel(options.action, options.withComment)
  return h.button
    .attr('type', 'button')
    .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
    .attr('data-pr-close-reopen', options.action)
    .attr('aria-busy', String(options.busy))
    .disabled(options.disabled)
    .on(
      'click',
      reviewing(
        ReviewMessage.ClickedCloseReopen({
          action: options.action,
          pullRequest: context.pullRequest,
          comment: options.withComment ? (fieldTextOf(context.review, comment) ?? '') : null,
        }),
      ),
    )
    .children(label)
}

const Composer = (h: ReviewH, context: ReviewContext) => {
  const offer = context.closeReopen ?? null
  const state = context.review.closeReopen
  const busy = closeReopenIsRunning(state)
  const busyAction = busy && state !== null && state._tag !== 'Failed' ? state.action : null
  const rawFailure = closeReopenFailureOf(state)
  const failure = rawFailure !== null && rawFailure.action === offer ? rawFailure : null
  const text = fieldTextOf(context.review, comment) ?? ''
  const holdsText = text.trim() !== ''
  const withComment = holdsText && isCommentBody(text)
  const commentTaskRunning = isTaskRunning(taskOf(context.review, 'comment'))
  const unanswered = unansweredWriteOf(context.review, 'comment') !== null
  const failureBusy = failure?.busy === true
  const showMain = offer !== null && !failureBusy && (failure === null || (context.permissions.comment && holdsText))
  const main =
    showMain &&
    CloseReopenButton(h, context, {
      action: offer,
      withComment: context.permissions.comment && withComment,
      busy,
      busyAction,
      disabled: busy || commentTaskRunning || unanswered || context.actionRunning === true || (context.permissions.comment && holdsText && !withComment),
    })
  const failed = failure === null ? null : CloseReopenFailure(h, context, failure)
  if (context.permissions.comment) {
    return ReviewFieldForm(h, {
      field: comment,
      context,
      text,
      label: 'Comment on the pull request',
      placeholder: 'Leave a comment',
      submit: 'Comment',
      submitting: busy ? 'Comment' : 'Commenting…',
      closes: false,
      secondaryAction: main,
      feedback: failed,
      submitDisabled: busy,
    })
  }
  return [
    h.div
      .class(styles.lockedComposer)
      .children(h.p.class(panelClasses.note).children('You cannot comment here: the discussion is locked, or the repository is archived.'), failed, main),
    MaybeSentNotice(h, context, reviewFieldKey(comment)),
  ]
}

const LostOpenText = (
  h: ReviewH,
  options: {
    readonly field: ReviewField
    readonly text: string
    readonly note: string
    readonly context: ReviewContext
    readonly replyId?: string
    readonly editId?: string
  },
) => {
  const { field, text, note, context } = options
  const key = reviewFieldKey(field)
  const card = h.div
    .key(`lost-open:${key}`)
    .class(`${reviewCardClasses.dashedCard} ${styles.lost} ${phoneTargets}`)
    .attr('data-pr-lost-open', field._tag)
    .children(
      h.p.class(styles.lostNote).children(note),
      h.p.class(styles.lostText).children(text),
      TaskProblem(h, taskOf(context.review, key)),
      MaybeSentNotice(h, context, key),
      h.div.class(styles.lostActions).children(
        h.button
          .attr('type', 'button')
          .class(buttonClasses.ghostSm)
          .on('click', reviewing(ReviewMessage.DiscardedFieldText({ field })))
          .children('Discard'),
      ),
    )
  return options.replyId === undefined
    ? options.editId === undefined
      ? card
      : h.div.key(`lost-edit-open:${options.editId}`).attr('data-pr-lost-edit', options.editId).children(card)
    : h.div.key(`lost-reply-open:${options.replyId}`).attr('data-pr-lost-reply', options.replyId).children(card)
}

const LostReplies = (h: ReviewH, activity: PullRequestActivity, context: ReviewContext) => {
  const { texts, closedTexts, unanswered } = context.review.drafts
  const known = new Set(activity.threads.map(({ id }) => id))
  const threadIds = new Set([
    ...texts.flatMap(({ field }) => (field._tag === 'Reply' ? [field.threadId] : [])),
    ...closedTexts.flatMap(({ field }) => (field._tag === 'Reply' ? [field.threadId] : [])),
    ...unanswered.flatMap(write => (write._tag === 'Reply' ? [write.threadId] : [])),
  ])
  const truncatedNote = activity.truncated
  const lostReplies = [...threadIds].flatMap(threadId => {
    if (known.has(threadId)) {
      return []
    }
    const field: ReviewField = { _tag: 'Reply', threadId }
    const replyNote = truncatedNote
      ? 'You wrote this reply to a thread that is not among those read here:'
      : 'You wrote this reply to a thread that is no longer in the pull request:'
    const closed = closedTextOf(context.review.drafts, field)
    if (closed !== null) {
      return [
        h.div
          .key(`lost-reply:${threadId}`)
          .attr('data-pr-lost-reply', threadId)
          .children(LostClosedTextLine(h, { closed, context, note: replyNote, kind: 'reply' })),
      ]
    }
    let replyBody = ''
    for (const write of unanswered) {
      if (write._tag === 'Reply' && write.threadId === threadId) {
        replyBody = write.body
      }
    }
    return [
      LostOpenText(h, {
        field,
        text: fieldTextOf(context.review, field) ?? replyBody,
        note: replyNote,
        context,
        replyId: threadId,
      }),
    ]
  })
  const knownComments = new Set([
    ...activity.comments.map(({ id }) => id),
    ...activity.threads.flatMap(thread => threadCommentsOf(thread, context.review).comments.map(({ id }) => id)),
  ])
  const anyThreadMore = activity.threads.some(thread => threadCommentsOf(thread, context.review).nextCommentsCursor !== null)
  const editFields = new Map<string, ReviewField>()
  for (const { field } of [...texts, ...closedTexts]) {
    if (field._tag === 'Edit') {
      editFields.set(reviewFieldKey(field), field)
    }
  }
  for (const write of unanswered) {
    if (write._tag === 'EditComment') {
      const field: ReviewField = { _tag: 'Edit', commentId: write.commentId, place: write.place }
      editFields.set(reviewFieldKey(field), field)
    }
  }
  const lostEdits = [...editFields.values()].flatMap(field => {
    if (field._tag !== 'Edit' || knownComments.has(field.commentId)) {
      return []
    }
    const editNote =
      activity.truncated || activity.commentsTruncated || activity.threadsTruncated || anyThreadMore
        ? 'You wrote this edit to a comment that is not among those read here:'
        : 'You edited a comment that is no longer in the pull request:'
    const closed = closedTextOf(context.review.drafts, field)
    if (closed !== null) {
      return [
        h.div
          .key(`lost-edit:${reviewFieldKey(field)}`)
          .attr('data-pr-lost-edit', field.commentId)
          .children(LostClosedTextLine(h, { closed, context, note: editNote, kind: 'edit' })),
      ]
    }
    let editBody = ''
    for (const write of unanswered) {
      if (write._tag === 'EditComment' && write.commentId === field.commentId && write.place === field.place) {
        editBody = write.body
      }
    }
    return [
      LostOpenText(h, {
        field,
        text: fieldTextOf(context.review, field) ?? editBody,
        note: editNote,
        context,
        editId: field.commentId,
      }),
    ]
  })
  return [...lostReplies, ...lostEdits]
}

const ToTheDiff = (h: ReviewH, keptComments: number) =>
  h.div.class(styles.line).children(
    keptComments > 0 &&
      h.span
        .class(styles.waitingText)
        .attr('data-pr-kept-comments', String(keptComments))
        .children(`${keptComments} ${keptComments === 1 ? 'comment is' : 'comments are'} waiting for your review to be submitted.`),
    h.button
      .attr('type', 'button')
      .class(`${buttonClasses.secondarySm} ${styles.toDiffButton}`)
      .on('click', PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
      .children('Review the changes'),
  )

const HiddenRemarks = (h: ReviewH, hidden: ConversationHiddenCounts, showAll: boolean) =>
  hidden.total === 0
    ? null
    : h.div
        .class(styles.hiddenLine)
        .ref(ConversationHiddenLineRef)
        .attr('tabindex', '-1')
        .attr('data-pr-conversation-hidden', '')
        .children(
          h.span.attr('data-pr-hidden-sentence', '').children(hiddenRemarksSentence(hidden, showAll)),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.ghostSm)
            .attr('data-pr-show-hidden', '')
            .on('click', gotConversationMessage(ConversationMessage.ToggledShownHiddenRemarks()))
            .children(showAll ? 'Hide them again' : 'Show them'),
        )

export interface ConversationTimelineOptions {
  readonly detail: PullRequestDetail
  readonly timeline: PullRequestTimelineState
}

const rowKeyOf = (row: ConversationTimelineRow): string => {
  if (row._tag === 'Remark') {
    return Match.valueTags(row.entry, {
      Comment: entry => `comment:${entry.comment.id}`,
      Review: entry => `review:${entry.review.id}`,
      Thread: entry => `thread:${entry.thread.id}`,
    })
  }
  if (row._tag === 'Commit') {
    return `commit:${row.commit.id}`
  }
  if (row._tag === 'Commits') {
    return `commits:${row.commits[0]?.id ?? row.at}`
  }
  if (row._tag === 'Labels') {
    return `labels:${row.events[0]?.id ?? row.at}`
  }
  if (row._tag === 'ReviewRequests') {
    return `reviews:${row.events[0]?.id ?? row.at}`
  }
  return `event:${row.event.id}`
}

const isOpenedRow = (row: ConversationTimelineRow): boolean => row._tag === 'Event' && row.event._tag === 'Opened'

const arrivalNoticeOf = (arrival: RemarkArrival) => arrival._tag === 'NotFound' || arrival._tag === 'Failed' || arrival._tag === 'NoText'

const RemarkArrivalNotice = (h: ReviewH, arrival: RemarkArrival, pullRequestUrl: string) => {
  if (!arrivalNoticeOf(arrival)) {
    return null
  }
  const sentence =
    arrival._tag === 'NotFound'
      ? 'This remark was not found in the discussion.'
      : arrival._tag === 'NoText'
        ? 'This review has no text of its own. Its remarks are in the discussions below.'
        : `The discussion could not be read: ${arrival.message}`
  return h.div
    .ref(ConversationArrivalNoticeRef)
    .class(styles.arrivalNotice)
    .attr('data-pr-remark-arrival', arrival._tag)
    .children(
      h.p
        .class(styles.arrivalSentence)
        .attr('role', arrival._tag === 'Failed' ? 'alert' : 'status')
        .children(sentence),
      h.a
        .class(styles.arrivalLink)
        .attr('href', `${pullRequestUrl}#${arrival.anchor}`)
        .attr('target', '_blank')
        .attr('rel', 'noreferrer')
        .children('Open on the forge'),
      h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', PullRequestDetailPanelMessage.DismissedRemarkArrival()).children('Dismiss'),
    )
}

const RemarkMarkTimerMount = (h: ReviewH, arrival: RemarkArrival) => {
  const placeholder = h.span.key('remark-mark-timer').attr('hidden', '').attr('aria-hidden', 'true')
  if (arrival._tag !== 'Arrived') {
    return placeholder
  }
  return placeholder.onMount(
    RemarkMarkTimer({ markSeq: arrival.markSeq }).pipe(Mount.map(seq => gotConversationMessage(ConversationMessage.CompletedRemarkMark({ markSeq: seq })))),
  )
}

export const Conversation = (
  h: ReviewH,
  display: ActivityDisplay,
  context: ReviewContext,
  conversation: ConversationState,
  timelineOptions: ConversationTimelineOptions,
  load: ConversationLoadState,
  depth: number,
  arrival: RemarkArrival,
) => {
  const base = h.section.class(styles.conversation).attr('aria-label', 'Discussion')
  const searching = arrival._tag === 'Searching'
  const markTimer = RemarkMarkTimerMount(h, arrival)
  const section =
    display._tag === 'Found' && typeof document !== 'undefined'
      ? base.onMount(
          ConversationScrollAnchor({
            activity: display.activity,
            layout: conversationScrollLayoutKey(conversation),
            depth,
            hold: arrival._tag === 'Arrived' && arrival.scrolled,
          }),
        )
      : base
  if (display._tag === 'Loading') {
    return section.children(markTimer, PanelParts.loading(h, { label: 'Loading the discussion', rows: 6, marker: 'data-pr-conversation-loading' }))
  }
  if (display._tag === 'Failed') {
    return section.children(
      markTimer,
      arrivalNoticeOf(arrival)
        ? RemarkArrivalNotice(h, arrival, context.pullRequestUrl)
        : PanelParts.error(h, { message: `The discussion could not be read: ${display.message}` }),
    )
  }
  const { activity } = display
  const entries = cachedConversationEntries(activity)
  const filtered = filterConversationEntries(entries, {
    filters: conversation.choice.filters,
    showAll: conversation.showAll,
    revealed: conversation.revealed,
    touchedHere: conversation.touchedHere,
    review: context.review,
    handoffView: context.handoffView,
  })
  const eventsHidden = conversation.choice.filters.events === true
  const newestFirst = conversation.choice.order === 'newest'
  const timeline = timelineOptions.timeline
  const timelineHeld = latestTimelineOf(timeline)
  const rows = conversationTimelineOf(filtered.entries, timelineOptions.detail, timelineHeld, { events: !eventsHidden, newestFirst })
  const readFailure = timelineReadFailureOf(timeline)
  const hasTimelineEvents = timelineHeld !== null && timelineHeld.events.length > 0
  const showToolbar = entries.length > 0 || hasTimelineEvents || eventsHidden || conversation.menuOpen
  const control = eventsHidden ? null : TimelineLoadEarlier(h, { state: timeline })
  const insertionIndex =
    control === null
      ? -1
      : newestFirst
        ? rows.findLastIndex(row => row._tag !== 'Remark' && !isOpenedRow(row))
        : rows.findIndex(row => row._tag !== 'Remark' && !isOpenedRow(row))
  const controlItem = h.li.key('load-earlier').class(styles.listItem).attr('data-pr-conversation-row', 'load-earlier').children(control)
  const sharedKey = sharedEntryContextKey(context)
  const moreIndex = conversationMissingIndex(activity, rows, conversation.choice.order)
  const moreLine =
    moreIndex === null
      ? null
      : ConversationLoadMore(h, {
          activity,
          load,
          depth,
          pullRequestUrl: context.pullRequestUrl,
          panelKey: pullRequestTargetKey(context.pullRequest),
          searching,
        })
  const moreItem = moreLine === null ? null : h.li.key('load-more').class(styles.listItem).attr('data-pr-conversation-row', 'load-more').children(moreLine)
  const mark: RemarkMark | null = arrival._tag === 'Arrived' ? { target: arrival.target, markSeq: arrival.markSeq } : null
  const rowItems = rows.flatMap((row, index) => {
    const content =
      row._tag === 'Remark'
        ? MemoizedEntry(h, row.entry, context, sharedKey, mark)
        : TimelineRow(h, row, context, { startAtIcon: index === 0, endAtIcon: index === rows.length - 1 })
    const item = h.li
      .key(rowKeyOf(row))
      .class(styles.listItem)
      .attr('data-pr-conversation-anchor', rowKeyOf(row))
      .attr('data-pr-conversation-row', row._tag === 'Event' ? row.event._tag : row._tag)
      .children(content)
    return [
      ...(!newestFirst && insertionIndex === index ? [controlItem] : []),
      ...(moreItem !== null && moreIndex === index ? [moreItem] : []),
      item,
      ...(newestFirst && insertionIndex === index ? [controlItem] : []),
    ]
  })
  const allRowItems = [
    ...rowItems,
    ...(control !== null && insertionIndex < 0 ? [controlItem] : []),
    ...(moreItem !== null && moreIndex !== null && moreIndex >= rows.length ? [moreItem] : []),
  ]
  return section.children(
    markTimer,
    display.refetchFailure !== null && PanelParts.error(h, { message: `The discussion could not be read again: ${display.refetchFailure}` }),
    showToolbar && ConversationToolbar(h, { state: conversation }),
    readFailure !== null && !eventsHidden && TimelineFailureLine(h, { message: readFailure }),
    ReactionBar(h, { subjectId: null, reactions: activity.reactions, context }),
    newestFirst && Composer(h, context),
    HiddenRemarks(h, filtered.hidden, conversation.showAll),
    RemarkArrivalNotice(h, arrival, context.pullRequestUrl),
    entries.length === 0 && moreItem === null && h.p.class(panelClasses.note).children('Nobody has commented yet.'),
    allRowItems.length > 0 && h.ol.class(styles.list).attr('aria-label', 'Discussion timeline').children(allRowItems),
    LostReplies(h, activity, context),
    !newestFirst && Composer(h, context),
    activity.permissions.verdicts.length > 0 && ToTheDiff(h, context.review.drafts.comments.length),
  )
}
