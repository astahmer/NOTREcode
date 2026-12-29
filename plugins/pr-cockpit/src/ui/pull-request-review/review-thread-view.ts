import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses } from '@notrecode/web-plugin/panel'
import type { ReviewThread } from '../../domain/pull-request-activity.ts'
import { anchorLabel } from '../../domain/diff-placement.ts'
import { chosenLinesLabelOf } from '../pull-request-handoff/chosen-lines-state.ts'
import { parseUnifiedPatch } from '../../domain/unified-patch.ts'
import { css } from '@notrecode/design/css'
import { DiffRow } from '../pull-request-detail/diff-row.ts'
import { reviewFieldKey, ReviewMessage } from './pull-request-review-message.ts'
import type { ReviewField } from './pull-request-review-message.ts'
import { fieldTextOf, isTaskRunning, taskOf, threadCommentsOf } from './pull-request-review-state.ts'
import { AddDiscussionButton, FixFindingButton, HandoffNote, Remark } from './remark-view.ts'
import { reviewCardClasses } from './review-card-style.ts'
import { reviewing } from './review-context.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'
import { ReviewFieldForm, TaskProblem } from './review-field-view.ts'
import { ClosedTextLine, ThreadReplyButtonRef } from './closed-text-view.ts'
import { closedTextOf } from './review-closed-texts.ts'
import { HeldReplyNotice, MaybeSentNotice } from './review-notices.ts'
import { resolveTaskKey, threadCommentsTaskKey } from './review-task-keys.ts'

const styles = {
  thread: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    fontFamily: 'sans',
    fontSize: 'sm',
  }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    width: '100%',
    minWidth: 0,
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderWidth: '0',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color, opacity',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '@media (prefers-reduced-motion: reduce)': { transitionProperty: 'none' },
  }),
  chevron: css.class({ display: 'inline-flex', flex: 'none', width: '14px', height: '14px', '& > span': { width: '14px', height: '14px' } }),
  place: css.class({ minWidth: 0, marginRight: 0.25, fontSize: 'xs', overflowWrap: 'anywhere' }),
  path: css.class({ fontFamily: 'mono' }),
  range: css.class({ fontFamily: 'sans' }),
  rangeGap: css.class({ marginRight: 0.25 }),
  chips: css.class({ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, marginLeft: 'auto' }),
  excerpt: css.class({
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    borderBlockWidth: '1px',
    borderBlockStyle: 'solid',
    borderBlockColor: 'border',
    paddingBlock: 0.5,
  }),
  comments: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    paddingTop: 0.5,
    paddingInline: 1.5,
    paddingBottom: 1.5,
    '& > form': { marginTop: 0.5 },
  }),
  commentList: css.class({ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }),
  loadMore: css.class({ marginLeft: 2, alignSelf: 'flex-start', phone: { marginLeft: -1 } }),
  comment: css.class({ minWidth: 0, marginInline: -1.5, paddingInline: 1.5 }),
  foot: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.25,
    minWidth: 0,
    padding: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  handoff: css.class({ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.25, marginLeft: 'auto' }),
}

const EXCERPT_LINES = 4

const ThreadExcerpt = (h: ReviewH, thread: ReviewThread) =>
  h.div
    .class(styles.excerpt)
    .attr('data-pr-thread-excerpt', '')
    .children(
      parseUnifiedPatch(thread.diffHunk)
        .flatMap(hunk => hunk.lines)
        .slice(-EXCERPT_LINES)
        .map((line, index) => DiffRow(h, { line, tokens: null, commented: false, gutter: null }).key(String(index))),
    )

const threadRangeOf = (thread: ReviewThread): string | null => {
  if (thread.line === null) {
    return null
  }
  const startSide = thread.startSide ?? thread.side
  const startLine = thread.startLine
  const start = startLine === null || (startLine === thread.line && startSide === thread.side) ? null : { side: startSide, line: startLine }
  return anchorLabel({ start, end: { side: thread.side, line: thread.line } })
}

export const threadPlaceOf = (thread: ReviewThread): string => {
  const range = threadRangeOf(thread)
  return range === null ? thread.path : `${thread.path}, ${range}`
}

export const commentCountLabel = (count: number, hasMore: boolean) => `${count}${hasMore ? '+' : ''} ${count === 1 && !hasMore ? 'comment' : 'comments'}`

const threadRangeLabelOf = (thread: ReviewThread): string | null => {
  if (thread.line === null || thread.startLine === null) {
    return null
  }
  const startSide = thread.startSide ?? thread.side
  if (thread.startLine === thread.line && startSide === thread.side) {
    return null
  }
  return chosenLinesLabelOf({
    path: thread.path,
    start: { side: startSide, line: thread.startLine },
    end: { side: thread.side, line: thread.line },
  })
}

export const ThreadCard = (
  h: ReviewH,
  options: {
    readonly thread: ReviewThread
    readonly context: ReviewContext
    readonly onItsLine: boolean
    readonly markedCommentId?: string | null
  },
) => {
  const { thread, context, onItsLine } = options
  const { review } = context
  const open = review.threadFolds[thread.id] ?? !thread.isResolved
  const { comments, nextCommentsCursor } = threadCommentsOf(thread, review)
  const reply: ReviewField = { _tag: 'Reply', threadId: thread.id }
  const replying = fieldTextOf(review, reply)
  const closedReply = closedTextOf(review.drafts, reply)
  const resolving = taskOf(review, resolveTaskKey(thread.id))
  const loading = taskOf(review, threadCommentsTaskKey(thread.id))
  const place = threadPlaceOf(thread)
  const range = threadRangeLabelOf(thread)
  const placeRange = threadRangeOf(thread)
  const canReply = thread.viewerCanReply && replying === null
  const canResolve = thread.viewerCanToggleResolved
  const canHandoff = context.handoffView !== null
  const hasFoot = canReply || canResolve || canHandoff
  return h.section
    .key(`thread:${thread.id}`)
    .class(`${reviewCardClasses.card} ${styles.thread} ${phoneTargets}`)
    .attr('aria-label', `Thread on ${place}`)
    .attr('data-pr-thread', thread.id)
    .children(
      h.button
        .attr('type', 'button')
        .class(styles.head)
        .attr('aria-expanded', String(open))
        .on('click', reviewing(ReviewMessage.ToggledThread({ threadId: thread.id, open: !open })))
        .children(
          h.span
            .class(styles.chevron)
            .attr('aria-hidden', 'true')
            .children(h.span.class(open ? iconMasks.chevronDown : iconMasks.chevron).attr('aria-hidden', 'true')),
          !onItsLine &&
            h.span
              .class(styles.place)
              .children(h.span.class(styles.path).children(thread.path), placeRange !== null && h.span.class(styles.range).children(`, ${placeRange}`)),
          onItsLine && range !== null && h.span.class(`${styles.range} ${styles.rangeGap}`).attr('data-pr-thread-range', '').children(range),
          h.span.children(commentCountLabel(comments.length, nextCommentsCursor !== null)),
          (thread.isResolved || thread.isOutdated) &&
            h.span
              .class(styles.chips)
              .children(
                thread.isResolved && h.span.class(`${panelClasses.chip} ${panelClasses.chipSuccess}`).attr('data-pr-thread-resolved', '').children('Resolved'),
                thread.isOutdated && h.span.class(panelClasses.chip).attr('data-pr-thread-outdated', '').children('Outdated'),
              ),
        ),
      open && !onItsLine && h.lazy(ThreadExcerpt, thread),
      open &&
        h.div.class(styles.comments).children(
          h.div.class(styles.commentList).children(
            comments.map(comment => {
              const marked = options.markedCommentId === comment.id
              return h.div
                .key(`comment:${comment.id}`)
                .class(`${styles.comment} ${reviewCardClasses.markable} ${marked ? reviewCardClasses.marked : ''}`)
                .children(
                  Remark(h, {
                    remark: comment,
                    context,
                    place: 'thread',
                    said: 'commented',
                    fixable: false,
                    marked,
                  }),
                )
            }),
          ),
          nextCommentsCursor !== null &&
            h.button
              .attr('type', 'button')
              .class(`${buttonClasses.ghostSm} ${styles.loadMore}`)
              .attr('aria-busy', String(isTaskRunning(loading)))
              .disabled(isTaskRunning(loading))
              .on('click', reviewing(ReviewMessage.ClickedMoreThreadComments({ threadId: thread.id, cursor: nextCommentsCursor })))
              .children(isTaskRunning(loading) ? 'Loading more comments…' : 'Load more comments'),
          TaskProblem(h, loading),
          replying !== null &&
            ReviewFieldForm(h, {
              field: reply,
              context,
              text: replying,
              label: `Reply to the thread on ${place}`,
              placeholder: 'Write a reply',
              submit: 'Reply',
              submitting: 'Replying…',
              closes: true,
            }),
          replying === null && closedReply !== null && ClosedTextLine(h, { closed: closedReply, context }),
          replying === null && closedReply === null && MaybeSentNotice(h, context, reviewFieldKey(reply)),
          replying === null && closedReply === null && TaskProblem(h, taskOf(context.review, reviewFieldKey(reply))),
          HeldReplyNotice(h, context, thread.id),
          TaskProblem(h, resolving),
          HandoffNote(h, thread.id, context),
        ),
      open &&
        hasFoot &&
        h.div.class(styles.foot).children(
          canReply &&
            h.button
              .attr('type', 'button')
              .class(buttonClasses.secondarySm)
              .ref(ThreadReplyButtonRef.at(thread.id))
              .on('click', reviewing(ReviewMessage.OpenedField({ field: reply, text: '' })))
              .children('Reply'),
          canResolve &&
            h.button
              .attr('type', 'button')
              .class(buttonClasses.ghostSm)
              .attr('aria-busy', String(isTaskRunning(resolving)))
              .disabled(isTaskRunning(resolving))
              .on('click', reviewing(ReviewMessage.ClickedSetThreadResolved({ threadId: thread.id, resolved: !thread.isResolved })))
              .children(thread.isResolved ? 'Reopen' : 'Resolve'),
          canHandoff && h.span.class(styles.handoff).children(FixFindingButton(h, thread.id, context, 'sm'), AddDiscussionButton(h, thread.id, context, 'sm')),
        ),
    )
}
