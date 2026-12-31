import { Dialog } from '@effect/ui-kit'
import { Match } from 'effect'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import type { ReviewVerdict } from '../../domain/pull-request-activity.ts'
import { anchorLabel, draftStandingIn } from '../../domain/diff-placement.ts'
import { reviewAnchorKey } from '../../domain/pull-request-review.ts'
import { oneCommitCoverageTextOf } from '../pull-request-commits/commits-state.ts'
import { css } from '@notrecode/design/css'
import { ReviewMessage } from './pull-request-review-message.ts'
import type { KeptComment, ReviewField } from './pull-request-review-message.ts'
import {
  fieldTextOf,
  fileNotListedSentence,
  isTaskRunning,
  loadedHeadShaOf,
  newCommitsOfReview,
  refusalNamesLoadedCommit,
  reviewBeingSent,
  reviewSendNotConfirmed,
  submissionStandingOf,
  taskOf,
  verdictInForce,
} from './pull-request-review-state.ts'
import type { ReviewFacts, ShownDraftStanding, SubmissionBlock, SubmissionStanding } from './pull-request-review-state.ts'
import { reviewing } from './review-context.ts'
import type { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'
import { ReviewTextArea, SUBMIT_REVIEW_DIALOG_ID, TaskProblem } from './review-field-view.ts'
import { DraftStorageNotices, MaybeSentNotice, NewCommitsNotice } from './review-notices.ts'
import { askedCommentsStillUnchanged } from './review-drafts-change.ts'
import { unfinishedCommentCountForDiscardQuestion, unfinishedCommentCountForSubmit } from './review-closed-texts.ts'
import { APPROVAL_DOES_NOT_COUNT_TEXT } from './quick-approval.ts'

const styles = {
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, margin: 0, minWidth: 0 }),
  verdicts: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, margin: 0, padding: 0, borderWidth: 0, minWidth: 0 }),
  legend: css.class({ marginBottom: 0.5, padding: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  verdictRow: css.class({
    display: 'flex',
    alignItems: 'stretch',
    gap: 0.5,
    minWidth: 0,
    '@media (max-width: 479px)': { flexDirection: 'column' },
  }),
  verdictTile: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 0',
    gap: 0.25,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    cursor: 'pointer',
    transitionProperty: 'background-color, opacity',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    hoverable: { '&:not(:has(input:checked)):hover': { backgroundColor: 'bg-hover' } },
    '&:has(input:checked)': { borderColor: 'accent', backgroundColor: 'accent-subtle' },
    '&:has(input:checked) [data-pr-verdict-label]': { color: 'accent-ink' },
    '&:has(:focus-visible)': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    '@media (prefers-reduced-motion: reduce)': { transitionProperty: 'none' },
    '@media (max-width: 479px)': { flex: 'none' },
  }),
  verdictRadio: css.class({
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: 0,
    padding: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  }),
  verdictLabel: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, fontSize: 'sm', fontWeight: 'medium', lineHeight: 'snug' }),
  commentsBlock: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  commentsHeadingRow: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 0.75, minWidth: 0 }),
  commentsHeading: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  comments: css.class({
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '240px',
    margin: 0,
    padding: 0,
    overflowY: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    listStyle: 'none',
    fontSize: 'sm',
    '& > li + li': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  comment: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 0.75,
    minWidth: 0,
    paddingBlock: 1,
    paddingLeft: 1.5,
    paddingRight: 0.75,
  }),
  commentBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 0', minWidth: 0 }),
  commentText: css.class({ display: 'block', minWidth: 0, color: 'fg', fontSize: 'sm', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  place: css.class({ display: 'block', color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  path: css.class({ fontFamily: 'mono' }),
  range: css.class({ fontFamily: 'sans' }),
  warning: css.class({ margin: 0, color: 'warning-ink', fontSize: 'xs', overflowWrap: 'anywhere' }),
  blocked: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0 }),
  empty: css.class({ display: 'none' }),
  status: css.class({ margin: 0, minWidth: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  statusBlocked: css.class({ margin: 0, minWidth: 0, color: 'fg', fontSize: 'xs', overflowWrap: 'anywhere' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  submit: css.class({ phone: { width: '100%' } }),
  discardSheet: css.class({ maxWidth: '400px', phone: { maxWidth: '100%' } }),
  discardBackdrop: css.class({ position: 'fixed', phone: { position: 'absolute' } }),
}

const verdictTexts = {
  comment: { label: 'Comment', hint: 'Says what you think without deciding.' },
  approve: { label: 'Approve', hint: 'These changes can be merged.' },
  'request-changes': { label: 'Request changes', hint: 'Something must change before the merge. Say what in the summary.' },
} satisfies Readonly<Record<ReviewVerdict, { readonly label: string; readonly hint: string }>>

const standingWarningOf = (standing: Exclude<ShownDraftStanding, 'placed'>, forgeName: string): string => {
  switch (standing) {
    case 'changed':
      return 'These lines or the ones next to them may have changed since you wrote this.'
    case 'missing':
      return 'The diff no longer shows these lines: remove this comment to submit the review.'
    case 'not-loaded':
      return 'This comment is on a file not among the files loaded so far: load more files to check it.'
    case 'not-listed':
      return fileNotListedSentence(forgeName)
  }
}

const missingSummaryTexts = {
  comment: 'Write a summary, or comment on a line of the diff: this review says nothing yet.',
  approve: 'Write a summary.',
  'request-changes': 'Write a summary that says what must change.',
} satisfies Readonly<Record<ReviewVerdict, string>>

const blockText = (block: SubmissionBlock, diffFailure: string | null, forgeName: string): string =>
  Match.valueTags(block, {
    NoVerdict: () => 'You cannot review this pull request: it is locked, its repository is archived, or your permissions could not be read.',
    VerdictToPick: () => 'Your last review was settled in another panel: pick a verdict for this one.',
    DiffReading: () => 'The diff is still being read: the review can be sent once it is on screen.',
    DiffUnreadable: () => `The diff could not be read (${diffFailure ?? 'it is not loaded'}), so there is nothing to review yet: refresh the pull request.`,
    CommitUnknown: () => 'The commit this diff belongs to is not known: refresh the pull request.',
    OtherCommit: other =>
      other.newer === 'page'
        ? `The diff loaded here is on commit ${other.diffHeadSha.slice(0, 7)}, older than ${other.pageHeadSha.slice(0, 7)}, the newest commit. Load the new commits first.`
        : other.newer === 'other'
          ? `The diff loaded here is on commit ${other.diffHeadSha.slice(0, 7)}, and newer commits were pushed. Load them first.`
          : `This pull request changed while you were reading it: the review would be on commit ${other.diffHeadSha.slice(0, 7)}, not on ${other.pageHeadSha.slice(0, 7)}. Look at the changes first, or review commit ${other.diffHeadSha.slice(0, 7)}.`,
    MaybeSent: () => 'Say first whether the review sent earlier is on the forge.',
    UnsavedEdit: edit =>
      `You changed your comment on ${edit.anchor.path}, ${anchorLabel(edit.anchor)}, without updating it. Update it or cancel the change first.`,
    LinesMissing: () => 'The diff no longer shows the lines of one of your comments: remove that comment first.',
    LinesNotLoaded: () => 'A comment is on a file not among the files loaded so far: load more files to check it before sending the review.',
    FileNotListed: () => fileNotListedSentence(forgeName),
    SummaryTooLong: () => 'The summary is too long for the forge: shorten it.',
    SummaryMissing: missing => missingSummaryTexts[missing.verdict],
  })

const BLOCK_ID = 'pull-request-submit-blocked'

const SubmissionStatus = (
  h: ReviewH,
  options: {
    readonly running: boolean
    readonly standing: SubmissionStanding
    readonly diffFailure: string | null
    readonly coverageText: string | null
    readonly forgeName: string
  },
) => {
  const { running, standing, diffFailure, coverageText, forgeName } = options
  const block = !running && standing._tag === 'Blocked' ? standing.block : null
  const commit = !running && standing._tag === 'Ready' ? standing.submission.expectedHeadSha : null
  const text =
    block !== null
      ? blockText(block, diffFailure, forgeName)
      : commit !== null
        ? `This review goes to commit ${commit.slice(0, 7)}.${coverageText === null ? '' : ` ${coverageText}`}`
        : ''
  return h.div.class(text === '' ? styles.empty : styles.blocked).children(
    h.p
      .class(block === null ? styles.status : styles.statusBlocked)
      .attr('id', BLOCK_ID)
      .attr('role', 'status')
      .attr('data-pr-submit-blocked', block === null ? undefined : block._tag)
      .attr('data-pr-submit-commit', commit === null ? undefined : '')
      .children(text),
    block !== null &&
      block._tag === 'UnsavedEdit' &&
      h.button
        .attr('type', 'button')
        .class(buttonClasses.secondarySm)
        .on('click', reviewing(ReviewMessage.ClickedGoToComment({ anchor: block.anchor })))
        .children('Go to the comment'),
    block !== null &&
      block._tag === 'OtherCommit' &&
      block.newer === 'none' &&
      h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', reviewing(ReviewMessage.ClickedSeeChanges())).children('See the changes'),
    block !== null &&
      block._tag === 'OtherCommit' &&
      block.newer === 'none' &&
      h.button
        .attr('type', 'button')
        .class(buttonClasses.secondarySm)
        .on('click', reviewing(ReviewMessage.ClickedReviewOtherCommit()))
        .children(`Review ${block.diffHeadSha.slice(0, 7)}`),
  )
}

const summary: ReviewField = { _tag: 'Summary' }

const KeptCommentRow = (h: ReviewH, comment: KeptComment, standing: ShownDraftStanding, forgeName: string) => {
  const place = `${comment.anchor.path}, ${anchorLabel(comment.anchor)}`
  return h.li
    .key(reviewAnchorKey(comment.anchor))
    .class(styles.comment)
    .attr('data-pr-kept-comment', standing)
    .children(
      h.span
        .class(styles.commentBody)
        .children(
          h.span
            .class(styles.place)
            .children(h.span.class(styles.path).children(comment.anchor.path), h.span.class(styles.range).children(`, ${anchorLabel(comment.anchor)}`)),
          h.span.class(styles.commentText).children(comment.body),
          standing !== 'placed' && h.span.class(styles.warning).children(standingWarningOf(standing, forgeName)),
        ),
      h.button
        .attr('type', 'button')
        .class(buttonClasses.ghostXs)
        .attr('aria-label', `Remove the comment on ${place}`)
        .on('click', reviewing(ReviewMessage.RemovedKeptComment({ anchor: comment.anchor })))
        .children('Remove'),
    )
}

const DISCARD_COMMENTS_DIALOG_ID = 'pull-request-discard-comments'

export const discardQuestionText = (hasSummary: boolean, unfinished: number): string => {
  const base = 'They have not been sent and cannot be brought back.'
  const unfinishedText = unfinished === 1 ? 'unfinished comment' : 'unfinished comments'
  if (hasSummary && unfinished > 0) {
    return `${base} Your review summary and ${unfinishedText} stay.`
  }
  if (hasSummary) {
    return `${base} Your review summary stays.`
  }
  if (unfinished > 0) {
    return `${base} Your ${unfinishedText} ${unfinished === 1 ? 'stays' : 'stay'}.`
  }
  return base
}

const DiscardCommentsQuestion = (
  h: ReviewH,
  options: {
    readonly open: boolean
    readonly count: number
    readonly text: string
    readonly blocked: boolean
    readonly onCancel: PullRequestDetailPanelMessage
    readonly onConfirm: PullRequestDetailPanelMessage
  },
) => {
  const { count, text, blocked } = options
  const countLabel = `${count} ${count === 1 ? 'comment' : 'comments'}`
  return Dialog(h, {
    key: DISCARD_COMMENTS_DIALOG_ID,
    props: { open: options.open, id: DISCARD_COMMENTS_DIALOG_ID, modal: true, disablePointerDismissal: true, forceRenderBackdrop: true },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => options.onCancel,
      Settled: ({ open }) => (open ? undefined : reviewing(ReviewMessage.DiscardQuestionSettled())),
    },
    view: confirmDialog =>
      h.div.children(
        confirmDialog
          .portal(h.dialog)
          ?.attr('role', 'alertdialog')
          .children(
            confirmDialog.backdrop(h.div.class(`${dialogClasses.backdrop} ${styles.discardBackdrop}`)),
            confirmDialog
              .viewport(h.div.class(dialogClasses.layer))
              .children(
                confirmDialog
                  .popup(h.div.class(`${dialogClasses.sheet} ${styles.discardSheet} ${phoneTargets}`).attr('data-pr-discard-comments', ''))
                  .children(
                    confirmDialog.title(h.h2.class(dialogClasses.title)).children(`Delete ${countLabel}?`),
                    confirmDialog.description(h.p.class(styles.note)).children(text),
                    h.div
                      .class(dialogClasses.actions)
                      .children(
                        confirmDialog.initialFocus(
                          h.button
                            .attr('type', 'button')
                            .class(buttonClasses.secondarySm)
                            .attr('data-pr-discard-cancel', '')
                            .on('click', options.onCancel)
                            .children('Cancel'),
                        ),
                        h.button
                          .attr('type', 'button')
                          .class(buttonClasses.danger)
                          .attr('data-pr-discard-confirm', '')
                          .disabled(blocked)
                          .on('click', options.onConfirm)
                          .children(`Delete ${countLabel}`),
                      ),
                  ),
              ),
          ),
      ),
  })
}

export const SubmitReviewDialog = (h: ReviewH, options: { readonly context: ReviewContext; readonly facts: ReviewFacts }) => {
  const { facts } = options
  const { review, permissions } = options.context
  const verdict = verdictInForce(review, facts.verdicts)
  const task = taskOf(review, 'summary')
  const running = isTaskRunning(task)
  const { comments } = review.drafts
  const unfinished = unfinishedCommentCountForSubmit(review)
  const unfinishedInQuestion = unfinishedCommentCountForDiscardQuestion(review)
  const hasSummary = (fieldTextOf(review, summary) ?? '').trim() !== ''
  const discardState = review.discardQuestion
  const discardPlan = discardState === null ? [] : askedCommentsStillUnchanged(discardState.asked, comments)
  const discardBlocked = reviewBeingSent(review) || reviewSendNotConfirmed(review)
  const discardOpen = discardState !== null
  const standing = submissionStandingOf(review, facts)
  const { diff } = facts
  const { newCommits } = newCommitsOfReview(review, facts)
  const loadFailure =
    !running &&
    newCommits !== 'loading' &&
    (newCommits === 'waiting' || (standing._tag === 'Blocked' && standing.block._tag === 'OtherCommit')) &&
    options.context.loadFailure !== null
      ? options.context.loadFailure
      : null
  const close = reviewing(ReviewMessage.ClosedDialog())
  const commentsHeading = `${comments.length} ${comments.length === 1 ? 'comment' : 'comments'} in this review`
  return Dialog(h, {
    key: 'pull-request-submit-review',
    props: { open: true, id: SUBMIT_REVIEW_DIALOG_ID },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => close, Settled: () => undefined },
    view: kitDialog =>
      h.div.attr('data-pr-submit-review', '').children(
        kitDialog.portal(h.dialog)?.children(
          kitDialog.backdrop(h.div.class(dialogClasses.backdrop)),
          kitDialog.viewport(h.div.class(dialogClasses.layer)).children(
            kitDialog.popup(h.div.class(dialogClasses.sheet)).children(
              h.div
                .class(dialogClasses.head)
                .children(kitDialog.title(h.h2.class(dialogClasses.title)).children('Submit review'), closeButton(h, { onPress: close })),
              h.form
                .class(`${styles.form} ${phoneTargets}`)
                .attr('novalidate', '')
                .on('submit', () => reviewing(ReviewMessage.SubmittedField({ field: summary })))
                .children(
                  h.fieldset.class(styles.verdicts).children(
                    h.legend.class(styles.legend).children('Verdict'),
                    h.div.class(styles.verdictRow).children(
                      facts.verdicts.map(offered => {
                        const text = verdictTexts[offered]
                        return h.label
                          .key(offered)
                          .class(styles.verdictTile)
                          .children(
                            h.input
                              .attr('type', 'radio')
                              .attr('name', 'pull-request-review-verdict')
                              .attr('value', offered)
                              .class(styles.verdictRadio)
                              .checked(offered === verdict)
                              .on('change', () => reviewing(ReviewMessage.PickedVerdict({ verdict: offered }))),
                            h.span.attr('data-pr-verdict-label', '').class(styles.verdictLabel).children(text.label),
                            h.span.class(buttonClasses.choiceHint).children(text.hint),
                          )
                      }),
                    ),
                  ),
                  verdict === 'approve' &&
                    !permissions.approvalCounts &&
                    h.p.class(styles.note).attr('data-pr-approval-advisory', '').children(APPROVAL_DOES_NOT_COUNT_TEXT),
                  ReviewTextArea(h, {
                    field: summary,
                    text: fieldTextOf(review, summary) ?? '',
                    label: 'Review summary',
                    placeholder: verdict === 'approve' || (verdict === 'comment' && comments.length > 0) ? 'Summary (optional)' : 'Summarize your review',
                    closes: false,
                    context: options.context,
                    finalFocusOnClose: discardState !== null && !discardState.open && comments.length < 2 ? DISCARD_COMMENTS_DIALOG_ID : null,
                  }),
                  comments.length > 0 &&
                    h.div.class(styles.commentsBlock).children(
                      h.div
                        .class(styles.commentsHeadingRow)
                        .children(
                          h.h3.class(styles.commentsHeading).children(commentsHeading),
                          comments.length >= 2 &&
                            h.button
                              .attr('type', 'button')
                              .class(buttonClasses.ghostXs)
                              .attr('data-pr-discard-all', '')
                              .disabled(discardBlocked)
                              .on('click', reviewing(ReviewMessage.ClickedDiscardKeptComments()))
                              .children('Delete all'),
                        ),
                      h.ul
                        .class(styles.comments)
                        .attr('aria-label', commentsHeading)
                        .children(
                          comments.map(comment =>
                            KeptCommentRow(
                              h,
                              comment,
                              diff._tag === 'Read'
                                ? diff.files.some(file => file.path === comment.anchor.path)
                                  ? draftStandingIn(diff.files, comment)
                                  : facts.filesTruncated === true
                                    ? facts.filesAtLimit
                                      ? 'not-listed'
                                      : 'not-loaded'
                                    : 'missing'
                                : 'placed',
                              options.context.forgeName,
                            ),
                          ),
                        ),
                    ),
                  unfinished > 0 &&
                    h.p
                      .class(styles.note)
                      .attr('data-pr-unfinished-comments', String(unfinished))
                      .children(
                        unfinished === 1
                          ? 'One comment is unfinished in the diff: it stays there.'
                          : `${unfinished} comments are unfinished in the diff: they stay there.`,
                      ),
                  TaskProblem(h, task, refusalNamesLoadedCommit(task?.failure ?? null, loadedHeadShaOf(facts))),
                  newCommits !== 'none' && NewCommitsNotice(h, newCommits),
                  loadFailure !== null &&
                    h.p
                      .class(styles.warning)
                      .attr('role', 'status')
                      .attr('data-pr-load-failure', '')
                      .children(`The new commits could not be loaded: ${loadFailure}`),
                  MaybeSentNotice(h, options.context, 'summary'),
                  DraftStorageNotices(h, review),
                  SubmissionStatus(h, {
                    running,
                    standing,
                    diffFailure: options.context.diffFailure,
                    coverageText: oneCommitCoverageTextOf(options.context.shownDiff),
                    forgeName: options.context.forgeName,
                  }),
                  h.div.class(dialogClasses.actions).children(
                    h.button.attr('type', 'button').class(buttonClasses.ghostSm).on('click', close).children('Cancel'),
                    h.button
                      .attr('type', 'submit')
                      .class(`${buttonClasses.primarySm} ${styles.submit}`)
                      .attr('aria-busy', String(running))
                      .attr('aria-describedby', !running && standing._tag === 'Blocked' ? BLOCK_ID : undefined)
                      .disabled(running || standing._tag === 'Blocked')
                      .children(running ? 'Submitting…' : 'Submit review'),
                  ),
                ),
              discardOpen &&
                DiscardCommentsQuestion(h, {
                  open: discardState?.open === true,
                  count: discardState?.open === true ? discardPlan.length : (discardState?.asked.length ?? 0),
                  text: discardQuestionText(hasSummary, unfinishedInQuestion),
                  blocked: discardBlocked,
                  onCancel: reviewing(ReviewMessage.CancelledDiscardKeptComments()),
                  onConfirm: reviewing(ReviewMessage.ConfirmedDiscardKeptComments()),
                }),
            ),
          ),
        ),
      ),
  })
}
