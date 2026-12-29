import { Match, Schema } from 'effect'
import type { ReviewThreadCommentsOutput } from '../../contracts/pull-request-activity-contract.ts'
import type { PullRequestReviewOutput } from '../../contracts/pull-request-review-contracts.ts'
import { PullRequestComment, ReviewThreadCommentsPage, ReviewVerdict } from '../../domain/pull-request-activity.ts'
import type { PullRequestActivity, ReviewThread } from '../../domain/pull-request-activity.ts'
import { anchorBetweenWithinHunk, clampedLineRefInHunks, draftStandingIn, quotedLinesAt } from '../../domain/diff-placement.ts'
import type { DraftStanding, QuotedLines } from '../../domain/diff-placement.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import {
  DiffLineRef,
  isCommentBody,
  isReviewWorthSending,
  PullRequestReviewWrite,
  reviewAnchorKey,
  ReviewerCandidates,
} from '../../domain/pull-request-review.ts'
import type { ReviewAnchor, ReviewSubmission } from '../../domain/pull-request-review.ts'
import type { MentionSuggestion } from '../../domain/writing-completion.ts'
import { PullRequestWriteFailure, writeFailureOf } from '../pull-request-actions/pull-request-action-state.ts'
import { closeReopenClickAccepted, CloseReopenState, closeReopenIsRunning } from './close-reopen.ts'
import type { CloseReopenAction } from './close-reopen.ts'
import { samePullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { HandoffSubject } from '../pull-request-handoff/handoff-state.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'
import { parsedHunksOf } from '../pull-request-detail/parsed-patch-hunks.ts'
import { KeptComment, ReviewDialog, ReviewDrafts, reviewFieldKey } from './pull-request-review-message.ts'
import {
  addedUnansweredKeys,
  askedCommentsStillUnchanged,
  draftsAfterDiscardingComments,
  matchesWrite,
  noReviewDrafts,
  shownDraftsAfterKeeping,
  storedDraftsAfter,
} from './review-drafts-change.ts'
import { reactionTaskKey, threadCommentsTaskKey, writeTaskKey } from './review-task-keys.ts'
import { closedTextOf, keptCommentAt, withClosedText, withOpenFieldText, withoutClosedText, withoutFieldText } from './review-closed-texts.ts'
import type { ReviewField, ReviewMessage } from './pull-request-review-message.ts'
import {
  caretAfterTextEdit,
  noWritingState,
  resetWritingField,
  withWritingMode,
  withoutWritingField,
  writingAfterTexts,
  writingCaretMoved,
  writingCompletionActivated,
  writingCompletionAnswered,
  writingCompletionBlurred,
  writingCompletionChosen,
  writingCompletionDismissed,
  writingCompletionHovered,
  writingCompletionMoved,
  writingCompletionPointerSeen,
  writingCompletionProbed,
  writingCompletionReady,
  writingFieldOf,
  WritingState,
} from './writing-state.ts'
import type { WritingCompletionRequest } from './writing-state.ts'
import { acceptedReviewAfterWrite, cancelQuickApprovalArmed, quickApprovalClickOf, quickApprovalWriteAccepted, settleQuickApproval } from './quick-approval.ts'

const AcceptedReview = Schema.Struct({
  verdict: Schema.Literals(['approve', 'request-changes']),
  commitSha: Schema.NonEmptyString,
})

export const ReviewTask = Schema.Struct({
  key: Schema.String,
  failure: Schema.NullOr(PullRequestWriteFailure),
  textDiscarded: Schema.optionalKey(Schema.Boolean),
})
export type ReviewTask = typeof ReviewTask.Type

const ReviewerSearch = Schema.Struct({
  query: Schema.String,
  searching: Schema.Boolean,
  found: Schema.NullOr(ReviewerCandidates),
  problem: Schema.NullOr(Schema.String),
})
type ReviewerSearch = typeof ReviewerSearch.Type

const ThreadCommentsReading = Schema.Struct({ cursor: Schema.String, comments: Schema.Array(PullRequestComment), minimumCount: Schema.Int })

export const PullRequestReviewState = Schema.Struct({
  restored: Schema.Boolean,
  drafts: ReviewDrafts,
  kept: ReviewDrafts,
  fieldStarts: Schema.Record(Schema.String, Schema.String),
  refusedWrites: Schema.Array(PullRequestReviewWrite),
  keepingRefused: Schema.Boolean,
  setAsideAs: Schema.NullOr(Schema.String),
  heldReplies: Schema.Array(Schema.String),
  fieldToFocusOnClose: Schema.NullOr(Schema.String),
  tasks: Schema.Array(ReviewTask),
  verdict: Schema.NullOr(ReviewVerdict),
  verdictToPick: Schema.Boolean,
  dialog: Schema.NullOr(ReviewDialog),
  shownShas: Schema.Array(Schema.String),
  threadFolds: Schema.Record(Schema.String, Schema.Boolean),
  reactionPicker: Schema.NullOr(Schema.String),
  laterComments: Schema.Record(Schema.String, ReviewThreadCommentsPage),
  threadReadings: Schema.Record(Schema.String, ThreadCommentsReading),
  reviewerSearch: ReviewerSearch,
  handedOff: Schema.NullOr(
    Schema.Struct({
      subject: HandoffSubject,
      threadTitle: Schema.NullOr(Schema.String),
      unread: Schema.Boolean,
      cut: Schema.Boolean,
      remarks: Schema.optionalKey(Schema.Int),
    }),
  ),
  approvalArmedOn: Schema.NullOr(Schema.String),
  approvalConfirmable: Schema.Boolean,
  approvalSentOn: Schema.NullOr(Schema.String),
  acceptedReview: Schema.NullOr(AcceptedReview),
  approvalSettledElsewhere: Schema.Boolean,
  choosing: Schema.NullOr(Schema.Struct({ path: Schema.NonEmptyString, from: DiffLineRef, to: DiffLineRef })),
  choosingLines: Schema.NullOr(Schema.Struct({ fieldKey: Schema.String, path: Schema.NonEmptyString })),
  allReviewersShown: Schema.Boolean,
  discardQuestion: Schema.NullOr(Schema.Struct({ asked: Schema.Array(KeptComment), open: Schema.Boolean })),
  writing: WritingState,
  writingRequestId: Schema.Int,
  closeReopen: Schema.NullOr(CloseReopenState),
})
export type PullRequestReviewState = typeof PullRequestReviewState.Type

const idleReviewerSearch: ReviewerSearch = { query: '', searching: false, found: null, problem: null }

export const initialReviewState: PullRequestReviewState = {
  restored: false,
  drafts: noReviewDrafts,
  kept: noReviewDrafts,
  fieldStarts: {},
  refusedWrites: [],
  keepingRefused: false,
  setAsideAs: null,
  heldReplies: [],
  fieldToFocusOnClose: null,
  tasks: [],
  verdict: null,
  verdictToPick: false,
  dialog: null,
  shownShas: [],
  threadFolds: {},
  reactionPicker: null,
  laterComments: {},
  threadReadings: {},
  reviewerSearch: idleReviewerSearch,
  handedOff: null,
  approvalArmedOn: null,
  approvalConfirmable: false,
  approvalSentOn: null,
  acceptedReview: null,
  approvalSettledElsewhere: false,
  choosing: null,
  choosingLines: null,
  allReviewersShown: false,
  discardQuestion: null,
  writing: noWritingState,
  writingRequestId: 1,
  closeReopen: null,
}

export interface ReviewFacts {
  readonly headSha: string | null
  readonly shownHeadSha: string | null
  readonly newestHeadSha: string | null
  readonly detailHeadSha: string | null
  readonly detailReading: boolean
  readonly pullRequestOpen: boolean
  readonly dialogOpen: boolean
  readonly loadingNewCommits: boolean
  readonly viewerApproved: boolean
  readonly diffOnScreen: boolean
  readonly verdicts: ReadonlyArray<ReviewVerdict>
  readonly diff: { readonly _tag: 'Reading' } | { readonly _tag: 'Unreadable' } | { readonly _tag: 'Read'; readonly files: ReadonlyArray<PullRequestFile> }
  readonly filesTruncated: boolean
  readonly filesAtLimit: boolean
  readonly newCommits: 'none' | 'waiting' | 'loading'
}

export type ShownDraftStanding = DraftStanding | 'not-loaded' | 'not-listed'

export const FILE_NOT_LISTED_SENTENCE = 'GitHub does not list this file: remove this comment before the review can be sent.'

export type ReviewAsk =
  | { readonly _tag: 'Write'; readonly write: PullRequestReviewWrite }
  | { readonly _tag: 'ReadThreadComments'; readonly threadId: string; readonly cursor: string }
  | { readonly _tag: 'FindReviewers'; readonly query: string }
  | { readonly _tag: 'FocusField'; readonly field: ReviewField }
  | { readonly _tag: 'FocusWritingTab'; readonly field: ReviewField; readonly mode: 'write' | 'preview' }
  | { readonly _tag: 'WaitWritingCompletion'; readonly fieldKey: string; readonly request: WritingCompletionRequest }
  | { readonly _tag: 'FindWritingCompletion'; readonly fieldKey: string; readonly request: WritingCompletionRequest }
  | { readonly _tag: 'ReadWritingCaret'; readonly fieldKey: string; readonly localPeople: ReadonlyArray<MentionSuggestion> }
  | {
      readonly _tag: 'InsertWritingCompletion'
      readonly fieldKey: string
      readonly start: number
      readonly end: number
      readonly replacement: string
      readonly expected: string
      readonly composing?: boolean
    }
  | { readonly _tag: 'FocusLineButton'; readonly field: ReviewField; readonly direction: 'above' | 'below' }
  | { readonly _tag: 'FocusAfterDiscard'; readonly field: ReviewField }
  | { readonly _tag: 'FocusViewButton' }
  | { readonly _tag: 'ShowFile'; readonly path: string }
  | { readonly _tag: 'ReadAgain' }
  | { readonly _tag: 'LoadNewCommits' }
  | { readonly _tag: 'ReadDiff' }
  | { readonly _tag: 'ShowFiles' }
  | { readonly _tag: 'FocusQuickApproval' }
  | { readonly _tag: 'RunCloseReopenAction'; readonly action: CloseReopenAction; readonly pullRequest: PullRequestTarget }

export interface ReviewStep {
  readonly review: PullRequestReviewState
  readonly asks: ReadonlyArray<ReviewAsk>
}

// oxlint-disable-next-line antislop/no-export-bag -- the review state transitions: the panel, views, conversation helpers and review tests share the state schema, task running, verdict, write and activity helpers
export const fieldTextOf = (review: PullRequestReviewState, field: ReviewField): string | null => {
  const key = reviewFieldKey(field)
  return review.drafts.texts.find(held => reviewFieldKey(held.field) === key)?.text ?? null
}

const isAt = (anchor: ReviewAnchor) => {
  const key = reviewAnchorKey(anchor)
  return (comment: { readonly anchor: ReviewAnchor }) => reviewAnchorKey(comment.anchor) === key
}

export const taskOf = (review: Pick<PullRequestReviewState, 'tasks'>, key: string): ReviewTask | null => review.tasks.find(task => task.key === key) ?? null

export const isTaskRunning = (task: ReviewTask | null): boolean => task !== null && task.failure === null

const hasCommit = (sha: string | null): sha is string => sha !== null && sha !== ''

export const loadedHeadShaOf = (facts: Pick<ReviewFacts, 'headSha' | 'detailHeadSha'>): string | null => facts.headSha ?? facts.detailHeadSha

export const refusalNamesLoadedCommit = (refusal: { readonly _tag: string; readonly headSha?: string } | null, loadedHeadSha: string | null): boolean =>
  refusal?._tag === 'HeadMoved' && refusal.headSha !== undefined && hasCommit(refusal.headSha) && refusal.headSha === loadedHeadSha

export const newCommitsOfReview = (
  review: PullRequestReviewState,
  facts: ReviewFacts,
): { readonly newCommits: ReviewFacts['newCommits']; readonly newestHeadSha: string | null } => {
  const failure = taskOf(review, 'summary')?.failure ?? null
  const loadedHeadSha = loadedHeadShaOf(facts)
  return facts.newCommits === 'none' && failure?._tag === 'HeadMoved' && !refusalNamesLoadedCommit(failure, loadedHeadSha)
    ? { newCommits: 'waiting', newestHeadSha: failure.headSha === '' ? facts.newestHeadSha : failure.headSha }
    : { newCommits: facts.newCommits, newestHeadSha: facts.newestHeadSha }
}

const withoutTask = (review: PullRequestReviewState, key: string) => review.tasks.filter(task => task.key !== key)

export const verdictInForce = (review: PullRequestReviewState, offered: ReadonlyArray<ReviewVerdict>): ReviewVerdict | null => {
  if (review.verdictToPick) {
    return null
  }
  if (review.verdict !== null && offered.includes(review.verdict)) {
    return review.verdict
  }
  return offered.includes('comment') ? 'comment' : (offered[0] ?? null)
}

const unsavedEditsOf = (review: PullRequestReviewState): ReadonlyArray<ReviewAnchor> =>
  review.drafts.comments.flatMap(({ anchor, body }) => {
    const text = fieldTextOf(review, { _tag: 'Line', anchor, quote: '' })
    return text === null || text === body ? [] : [anchor]
  })

export const unansweredWriteOf = (review: Pick<PullRequestReviewState, 'tasks' | 'drafts'>, taskKey: string): PullRequestReviewWrite | null =>
  isTaskRunning(taskOf(review, taskKey)) ? null : (review.drafts.unanswered.find(write => writeTaskKey(write) === taskKey) ?? null)

export const reviewBeingSent = (review: Pick<PullRequestReviewState, 'tasks'>): boolean => isTaskRunning(taskOf(review, 'summary'))

export const reviewSendNotConfirmed = (review: Pick<PullRequestReviewState, 'tasks' | 'drafts'>): boolean => unansweredWriteOf(review, 'summary') !== null

const discardCommentsBlocked = (review: Pick<PullRequestReviewState, 'tasks' | 'drafts'>): boolean => reviewBeingSent(review) || reviewSendNotConfirmed(review)

const discardPlanIn = (review: PullRequestReviewState): ReadonlyArray<KeptComment> =>
  review.discardQuestion === null ? [] : askedCommentsStillUnchanged(review.discardQuestion.asked, review.drafts.comments)

const discardQuestionSettled = (review: PullRequestReviewState): PullRequestReviewState => {
  if (review.discardQuestion === null || !review.discardQuestion.open) {
    return review
  }
  if (discardCommentsBlocked(review) || discardPlanIn(review).length === 0) {
    return { ...review, discardQuestion: { ...review.discardQuestion, open: false } }
  }
  return review
}

export type SubmissionBlock =
  | { readonly _tag: 'NoVerdict' }
  | { readonly _tag: 'VerdictToPick' }
  | { readonly _tag: 'DiffReading' }
  | { readonly _tag: 'DiffUnreadable' }
  | { readonly _tag: 'CommitUnknown' }
  | { readonly _tag: 'OtherCommit'; readonly diffHeadSha: string; readonly pageHeadSha: string; readonly newer: 'none' | 'page' | 'other' }
  | { readonly _tag: 'MaybeSent' }
  | { readonly _tag: 'UnsavedEdit'; readonly anchor: ReviewAnchor }
  | { readonly _tag: 'LinesMissing' }
  | { readonly _tag: 'LinesNotLoaded' }
  | { readonly _tag: 'FileNotListed' }
  | { readonly _tag: 'SummaryTooLong' }
  | { readonly _tag: 'SummaryMissing'; readonly verdict: ReviewVerdict }

export type SubmissionStanding =
  | { readonly _tag: 'Ready'; readonly submission: ReviewSubmission }
  | { readonly _tag: 'Blocked'; readonly block: SubmissionBlock }

const blocked = (block: SubmissionBlock): SubmissionStanding => ({ _tag: 'Blocked', block })

export const submissionStandingOf = (review: PullRequestReviewState, facts: ReviewFacts): SubmissionStanding => {
  const verdict = verdictInForce(review, facts.verdicts)
  const { diff, headSha } = facts
  const { comments } = review.drafts
  const body = fieldTextOf(review, { _tag: 'Summary' }) ?? ''
  const [unsaved] = unsavedEditsOf(review)
  if (verdict === null) {
    return blocked({ _tag: facts.verdicts.length === 0 ? 'NoVerdict' : 'VerdictToPick' })
  }
  if (diff._tag !== 'Read') {
    return blocked({ _tag: diff._tag === 'Reading' ? 'DiffReading' : 'DiffUnreadable' })
  }
  if (headSha === null || headSha === '') {
    return blocked({ _tag: 'CommitUnknown' })
  }
  const differing = review.shownShas.filter(shown => shown !== headSha)
  const waiting = newCommitsOfReview(review, facts)
  if (differing.length > 0 || waiting.newCommits === 'waiting') {
    const newest = waiting.newCommits === 'waiting' && hasCommit(waiting.newestHeadSha) && waiting.newestHeadSha !== headSha ? waiting.newestHeadSha : null
    const pageHeadSha = differing.at(-1) ?? newest ?? headSha
    return blocked({
      _tag: 'OtherCommit',
      diffHeadSha: headSha,
      pageHeadSha,
      newer: waiting.newCommits === 'waiting' ? (newest !== null && newest === pageHeadSha ? 'page' : 'other') : 'none',
    })
  }
  if (unansweredWriteOf(review, reviewFieldKey({ _tag: 'Summary' })) !== null) {
    return blocked({ _tag: 'MaybeSent' })
  }
  if (unsaved !== undefined) {
    return blocked({ _tag: 'UnsavedEdit', anchor: unsaved })
  }
  if (
    comments.some(
      comment =>
        draftStandingIn(diff.files, comment) === 'missing' && (diff.files.some(file => file.path === comment.anchor.path) || facts.filesTruncated !== true),
    )
  ) {
    return blocked({ _tag: 'LinesMissing' })
  }
  if (comments.some(comment => !diff.files.some(file => file.path === comment.anchor.path) && facts.filesTruncated === true)) {
    return blocked({ _tag: facts.filesAtLimit ? 'FileNotListed' : 'LinesNotLoaded' })
  }
  if (body.trim() !== '' && !isCommentBody(body)) {
    return blocked({ _tag: 'SummaryTooLong' })
  }
  if (!isReviewWorthSending({ verdict, body, comments })) {
    return blocked({ _tag: 'SummaryMissing', verdict })
  }
  return {
    _tag: 'Ready',
    submission: {
      _tag: 'SubmitReview',
      verdict,
      body,
      comments: comments.map(({ anchor, body: said }) => ({ anchor, body: said })),
      expectedHeadSha: headSha,
    },
  }
}

export const threadCommentsOf = (thread: ReviewThread, review: PullRequestReviewState): ReviewThreadCommentsPage => {
  const later = review.laterComments[thread.id]
  if (later === undefined) {
    return { comments: thread.comments, nextCommentsCursor: thread.nextCommentsCursor }
  }
  const first = new Set(thread.comments.map((comment: PullRequestComment) => comment.id))
  return { comments: [...thread.comments, ...later.comments.filter(comment => !first.has(comment.id))], nextCommentsCursor: later.nextCommentsCursor }
}

const step = (review: PullRequestReviewState, ...asks: ReadonlyArray<ReviewAsk>): ReviewStep => ({ review, asks })

const startedTask = (review: PullRequestReviewState, key: string): PullRequestReviewState => ({
  ...review,
  tasks: [...withoutTask(review, key), { key, failure: null }],
})

const failedTask = (review: PullRequestReviewState, key: string, failure: PullRequestWriteFailure): PullRequestReviewState => {
  const held = taskOf(review, key)
  return {
    ...review,
    tasks: [...withoutTask(review, key), { ...held, key, failure }],
  }
}

const without = <A>(record: Readonly<Record<string, A>>, key: string): Readonly<Record<string, A>> => {
  const { [key]: _gone, ...rest } = record
  return rest
}

const threadReadAgain = (review: PullRequestReviewState, threadId: string, activity: PullRequestActivity): ReviewStep => {
  const cursor = activity.threads.find(({ id }) => id === threadId)?.nextCommentsCursor ?? null
  const key = threadCommentsTaskKey(threadId)
  if (cursor === null) {
    return step({
      ...review,
      tasks: withoutTask(review, key),
      laterComments: without(review.laterComments, threadId),
      threadReadings: without(review.threadReadings, threadId),
    })
  }
  const reading = review.threadReadings[threadId]
  const shown = review.laterComments[threadId]?.comments.length ?? 0
  const minimumCount = reading === undefined ? shown : Math.max(reading.minimumCount, shown + 1)
  return step(
    { ...startedTask(review, key), threadReadings: { ...review.threadReadings, [threadId]: { cursor, comments: [], minimumCount } } },
    { _tag: 'ReadThreadComments', threadId, cursor },
  )
}

export const afterActivityRead = (review: PullRequestReviewState, activity: PullRequestActivity): ReviewStep => {
  let next = review
  const asks: Array<ReviewAsk> = []
  for (const threadId of new Set([...Object.keys(review.laterComments), ...Object.keys(review.threadReadings)])) {
    const reread = threadReadAgain(next, threadId, activity)
    next = reread.review
    asks.push(...reread.asks)
  }
  return step(next, ...asks)
}

const threadCommentsRead = (review: PullRequestReviewState, threadId: string, cursor: string, output: ReviewThreadCommentsOutput): ReviewStep => {
  const reading = review.threadReadings[threadId]
  if (reading === undefined || reading.cursor !== cursor) {
    return step(review)
  }
  const key = threadCommentsTaskKey(threadId)
  const threadReadings = without(review.threadReadings, threadId)
  if (output._tag !== 'Found') {
    return step(failedTask({ ...review, threadReadings }, key, { _tag: 'Failed', message: readFailureMessage(output) }))
  }
  const held = new Set(reading.comments.map(({ id }) => id))
  const comments = [...reading.comments, ...output.page.comments.filter(({ id }) => !held.has(id))]
  const { nextCommentsCursor } = output.page
  return nextCommentsCursor !== null && comments.length < reading.minimumCount
    ? step(
        { ...review, threadReadings: { ...threadReadings, [threadId]: { ...reading, cursor: nextCommentsCursor, comments } } },
        { _tag: 'ReadThreadComments', threadId, cursor: nextCommentsCursor },
      )
    : step({
        ...review,
        threadReadings,
        tasks: withoutTask(review, key),
        laterComments: { ...review.laterComments, [threadId]: { comments, nextCommentsCursor } },
      })
}

const showsTwiceWhenRepeated = (write: PullRequestReviewWrite): boolean =>
  write._tag === 'Comment' || write._tag === 'Reply' || write._tag === 'SubmitReview' || write._tag === 'EditComment'

const withoutUnanswered = (drafts: ReviewDrafts, taskKey: string): ReviewDrafts => ({
  ...drafts,
  unanswered: drafts.unanswered.filter(write => writeTaskKey(write) !== taskKey),
})

const fieldOfWrite = (write: PullRequestReviewWrite): ReviewField | null =>
  Match.valueTags(write, {
    Comment: (): ReviewField | null => ({ _tag: 'Comment' }),
    Reply: (reply): ReviewField | null => ({ _tag: 'Reply', threadId: reply.threadId }),
    EditComment: (edit): ReviewField | null => ({ _tag: 'Edit', commentId: edit.commentId, place: edit.place }),
    SubmitReview: (): null => null,
    SetThreadResolved: (): null => null,
    SetReaction: (): null => null,
    SetReviewerRequested: (): null => null,
  })

const writeTextHeld = (drafts: ReviewDrafts, field: ReviewField): boolean =>
  drafts.texts.some(entry => reviewFieldKey(entry.field) === reviewFieldKey(field)) ||
  drafts.closedTexts.some(entry => reviewFieldKey(entry.field) === reviewFieldKey(field))

const unansweredFor = (drafts: ReviewDrafts, taskKey: string): PullRequestReviewWrite | null =>
  drafts.unanswered.find(write => writeTaskKey(write) === taskKey) ?? null

const writeBodyOf = (write: PullRequestReviewWrite | null): string | null => (write !== null && 'body' in write ? write.body : null)

const textDiscardedOf = (review: Pick<PullRequestReviewState, 'tasks'>, taskKey: string): boolean => taskOf(review, taskKey)?.textDiscarded === true

const withTextBack = (review: PullRequestReviewState, write: PullRequestReviewWrite): ReviewDrafts => {
  const key = writeTaskKey(write)
  const drafts = withoutUnanswered(review.drafts, key)
  const field = fieldOfWrite(write)
  return field === null || !('body' in write) || textDiscardedOf(review, key) || writeTextHeld(drafts, field)
    ? drafts
    : withOpenFieldText(drafts, field, write.body, review.fieldStarts[reviewFieldKey(field)])
}

const restoreWriteText = (review: PullRequestReviewState, write: PullRequestReviewWrite): ReviewDrafts => {
  const key = writeTaskKey(write)
  const field = fieldOfWrite(write)
  return field === null || !('body' in write) || textDiscardedOf(review, key) || writeTextHeld(review.drafts, field)
    ? review.drafts
    : withOpenFieldText(review.drafts, field, write.body, review.fieldStarts[reviewFieldKey(field)])
}

const withUnanswered = (drafts: ReviewDrafts, write: PullRequestReviewWrite): ReviewDrafts => ({
  ...drafts,
  unanswered: [...withoutUnanswered(drafts, writeTaskKey(write)).unanswered, write],
})

const sent = (review: PullRequestReviewState, write: PullRequestReviewWrite): ReviewStep => {
  const key = writeTaskKey(write)
  if (isTaskRunning(taskOf(review, key)) || unansweredWriteOf(review, key) !== null) {
    return step(review)
  }
  const drafts = showsTwiceWhenRepeated(write) ? withUnanswered(review.drafts, write) : review.drafts
  const refusedWrites = review.refusedWrites.filter(each => writeTaskKey(each) !== key)
  return step(startedTask({ ...review, drafts, refusedWrites, handedOff: null }, key), { _tag: 'Write', write })
}

const writeOfField = (field: Extract<ReviewField, { readonly _tag: 'Comment' | 'Reply' | 'Edit' }>, body: string): PullRequestReviewWrite =>
  Match.valueTags(field, {
    Comment: (): PullRequestReviewWrite => ({ _tag: 'Comment', body }),
    Reply: (reply): PullRequestReviewWrite => ({ _tag: 'Reply', threadId: reply.threadId, body }),
    Edit: (edit): PullRequestReviewWrite => ({ _tag: 'EditComment', commentId: edit.commentId, place: edit.place, body }),
  })

const submittedField = (review: PullRequestReviewState, field: ReviewField, facts: ReviewFacts): ReviewStep => {
  if (field._tag === 'Description' || (field._tag === 'Comment' && closeReopenIsRunning(review.closeReopen))) {
    return step(review)
  }
  if (field._tag === 'Summary') {
    const standing = submissionStandingOf(review, facts)
    return standing._tag === 'Ready' ? sent(review, standing.submission) : step(review)
  }
  const text = fieldTextOf(review, field) ?? ''
  if (!isCommentBody(text)) {
    return step(review)
  }
  if (field._tag !== 'Line') {
    return sent(review, writeOfField(field, text))
  }
  const comment: KeptComment = { anchor: field.anchor, quote: field.quote, body: text }
  const fieldKey = reviewFieldKey(field)
  const { comments } = withoutFieldText(review.drafts, fieldKey)
  const others = withoutClosedText(withoutFieldText(review.drafts, fieldKey), field)
  const held = comments.some(isAt(field.anchor))
  const { [fieldKey]: _started, ...fieldStarts } = review.fieldStarts
  return step({
    ...review,
    fieldStarts,
    drafts: { ...others, comments: held ? comments.map(kept => (isAt(field.anchor)(kept) ? comment : kept)) : [...comments, comment] },
  })
}

const openedField = (review: PullRequestReviewState, field: ReviewField, text: string): ReviewStep => {
  const key = reviewFieldKey(field)
  const closed = closedTextOf(review.drafts, field)
  const kept = field._tag === 'Line' ? keptCommentAt(review.drafts, field.anchor) : null
  const inFlight = taskOf(review, key)?.textDiscarded === true ? null : writeBodyOf(unansweredFor(review.drafts, key))
  const started = fieldTextOf(review, field) ?? closed?.text ?? inFlight ?? kept?.body ?? text
  const freshStart = field._tag === 'Line' ? (kept?.body ?? text) : text
  const baseline = review.fieldStarts[key] ?? closed?.started ?? freshStart
  return step(
    {
      ...review,
      choosing: null,
      fieldStarts: { ...review.fieldStarts, [key]: baseline },
      drafts: withOpenFieldText(review.drafts, field, started, baseline),
      writing: withWritingMode(resetWritingField(review.writing, key), key, 'write'),
    },
    { _tag: 'FocusField', field },
  )
}

const stretchedLines = (
  review: PullRequestReviewState,
  from: ReviewAnchor,
  to: ReviewAnchor,
  quote: QuotedLines,
  focusButton?: 'above' | 'below',
): ReviewStep => {
  const field: ReviewField = { _tag: 'Line', anchor: to, quote }
  const text = fieldTextOf(review, { _tag: 'Line', anchor: from, quote: '' })
  const same = reviewAnchorKey(from) === reviewAnchorKey(to)
  if (same) {
    if (text === null) {
      return step(review)
    }
    const cleared = closedChoosingLines(review, reviewFieldKey({ _tag: 'Line', anchor: from, quote: '' }))
    return step(cleared, focusButton === undefined ? { _tag: 'FocusField', field } : { _tag: 'FocusLineButton', field, direction: focusButton })
  }
  const closedThere = review.drafts.closedTexts.some(entry => entry.field._tag === 'Line' && reviewAnchorKey(entry.field.anchor) === reviewAnchorKey(to))
  const taken = review.drafts.comments.some(isAt(to)) || review.drafts.comments.some(isAt(from)) || fieldTextOf(review, field) !== null || closedThere
  if (text === null || taken) {
    return step(review)
  }
  const left = withoutFieldText(review.drafts, reviewFieldKey({ _tag: 'Line', anchor: from, quote: '' }))
  const cleared = closedChoosingLines(review, reviewFieldKey({ _tag: 'Line', anchor: from, quote: '' }))
  return step(
    { ...cleared, drafts: withOpenFieldText(left, field, text) },
    focusButton === undefined ? { _tag: 'FocusField', field } : { _tag: 'FocusLineButton', field, direction: focusButton },
  )
}

const draftsAfter = (drafts: ReviewDrafts, write: PullRequestReviewWrite, preserveText: boolean = false): ReviewDrafts => {
  if (!('body' in write)) {
    return drafts
  }
  const match = matchesWrite(write)
  const key = writeTaskKey(write)
  const texts = preserveText
    ? drafts.texts
    : drafts.texts
        .filter(entry => !match.text(entry))
        .map(entry =>
          write._tag === 'EditComment' && entry.field._tag === 'Edit' && reviewFieldKey(entry.field) === key ? { ...entry, started: write.body } : entry,
        )
  const closedTexts = preserveText
    ? drafts.closedTexts
    : write._tag === 'SubmitReview'
      ? drafts.closedTexts
      : drafts.closedTexts
          .filter(entry => !match.text({ field: entry.field, text: entry.text }))
          .map(entry =>
            write._tag === 'EditComment' && entry.field._tag === 'Edit' && reviewFieldKey(entry.field) === key ? { ...entry, started: write.body } : entry,
          )
  return {
    ...withoutUnanswered(drafts, key),
    texts,
    closedTexts,
    comments: drafts.comments.filter(entry => !match.comment(entry)),
  }
}

const writeTaken = (review: PullRequestReviewState, write: PullRequestReviewWrite, shownShas: ReadonlyArray<string> = []): ReviewStep => {
  const taskKey = writeTaskKey(write)
  const { [taskKey]: _started, ...fieldStarts } = review.fieldStarts
  const taken = {
    ...review,
    fieldStarts,
    tasks: withoutTask(review, taskKey),
    drafts: draftsAfter(review.drafts, write, textDiscardedOf(review, taskKey)),
  }
  return Match.valueTags(write, {
    SubmitReview: write => {
      const quick = quickApprovalWriteAccepted(review, write)
      if (quick !== null) {
        return step(quick, { _tag: 'ReadAgain' }, { _tag: 'FocusQuickApproval' })
      }
      const next = {
        ...taken,
        verdict: null,
        verdictToPick: false,
        dialog: review.dialog === 'submit' ? null : review.dialog,
        shownShas,
        approvalArmedOn: null,
        approvalConfirmable: false,
        approvalSentOn: null,
        acceptedReview: acceptedReviewAfterWrite(review, write),
      }
      return step(next, { _tag: 'ReadAgain' })
    },
    SetReviewerRequested: () =>
      review.dialog === 'reviewers'
        ? step(taken, { _tag: 'ReadAgain' }, { _tag: 'FindReviewers', query: review.reviewerSearch.query })
        : step(taken, { _tag: 'ReadAgain' }),
    SetThreadResolved: write => {
      const { [write.threadId]: _fold, ...threadFolds } = review.threadFolds
      return step({ ...taken, threadFolds }, { _tag: 'ReadAgain' })
    },
    Reply: write => step({ ...taken, heldReplies: review.heldReplies.filter(threadId => threadId !== write.threadId) }, { _tag: 'ReadAgain' }),
    Comment: () => step(taken, { _tag: 'ReadAgain' }),
    EditComment: () => step(taken, { _tag: 'ReadAgain' }),
    SetReaction: () => step(taken, { _tag: 'ReadAgain' }),
  })
}

const writeAnswered = (
  review: PullRequestReviewState,
  pullRequest: PullRequestTarget,
  write: PullRequestReviewWrite,
  output: PullRequestReviewOutput,
): ReviewStep => {
  const key = writeTaskKey(write)
  const afterComment =
    write._tag === 'Comment' && review.closeReopen?._tag === 'Commenting' && samePullRequestTarget(review.closeReopen.pullRequest, pullRequest)
      ? review.closeReopen
      : null
  const refused = (output: Exclude<PullRequestReviewOutput, { readonly _tag: 'Done' | 'HeldInPendingReview' | 'Unconfirmed' }>): ReviewStep => {
    const refusedWrites = showsTwiceWhenRepeated(write) ? [...review.refusedWrites.filter(each => writeTaskKey(each) !== key), write] : review.refusedWrites
    const failed = failedTask(
      { ...review, drafts: withTextBack(review, write), refusedWrites, ...(afterComment === null ? null : { closeReopen: null }) },
      key,
      writeFailureOf(output),
    )
    return step(failed)
  }
  return Match.valueTags(output, {
    Done: (): ReviewStep => {
      const taken = writeTaken(review, write)
      if (afterComment !== null) {
        return {
          review: {
            ...taken.review,
            closeReopen: {
              _tag: 'Acting',
              action: afterComment.action,
              pullRequest: afterComment.pullRequest,
              commentPosted: true,
              failure: null,
              awaitingRead: false,
            },
          },
          asks: [{ _tag: 'RunCloseReopenAction', action: afterComment.action, pullRequest: afterComment.pullRequest }],
        }
      }
      return taken
    },
    HeldInPendingReview: (): ReviewStep => {
      const taken = writeTaken(review, write)
      const settled = afterComment === null ? taken : { ...taken, review: { ...taken.review, closeReopen: null } }
      return write._tag === 'Reply' ? { ...settled, review: { ...settled.review, heldReplies: [...settled.review.heldReplies, write.threadId] } } : settled
    },
    Unconfirmed: (output): ReviewStep => {
      const withText = { ...review, drafts: restoreWriteText(review, write) }
      const failed = failedTask(withText, key, { _tag: 'Failed', message: output.message })
      return step(afterComment === null ? failed : { ...failed, closeReopen: null })
    },
    HeadMoved: refused,
    NotPermitted: refused,
    Blocked: refused,
    SignInRequired: refused,
    NotFound: refused,
    UnsupportedHost: refused,
    ForgeRequestFailed: refused,
  })
}

const toldWhetherSent = (review: PullRequestReviewState, taskKey: string, arrived: boolean, facts: ReviewFacts): ReviewStep => {
  const write = unansweredWriteOf(review, taskKey)
  if (write === null) {
    return step(review)
  }
  const clearsClose = taskKey === 'comment' && review.closeReopen?._tag === 'Commenting'
  if (!arrived) {
    return step({ ...review, drafts: withTextBack(review, write), tasks: withoutTask(review, taskKey), ...(clearsClose ? { closeReopen: null } : null) })
  }
  const shownShas = write._tag === 'SubmitReview' && review.dialog === 'submit' ? shownShasWhenClosed(review, facts) : review.shownShas
  const taken = writeTaken(review, write, shownShas)
  const asks = taken.asks.filter(ask => ask._tag !== 'FocusQuickApproval')
  const cleared = clearsClose ? { ...taken, review: { ...taken.review, closeReopen: null } } : taken
  return write._tag === 'SubmitReview' && write.verdict === 'approve' && review.dialog === null
    ? { ...cleared, asks: [...asks, { _tag: 'FocusQuickApproval' }] }
    : { ...cleared, asks }
}

const restoredDrafts = (review: PullRequestReviewState, kept: ReviewDrafts): ReviewDrafts => {
  const localTextKeys = new Set([
    ...review.drafts.texts.map(entry => reviewFieldKey(entry.field)),
    ...review.drafts.closedTexts.map(entry => reviewFieldKey(entry.field)),
  ])
  return {
    comments: [...kept.comments.filter(comment => !review.drafts.comments.some(isAt(comment.anchor))), ...review.drafts.comments],
    texts: [...kept.texts.filter(entry => !localTextKeys.has(reviewFieldKey(entry.field))), ...review.drafts.texts],
    closedTexts: [...kept.closedTexts.filter(entry => !localTextKeys.has(reviewFieldKey(entry.field))), ...review.drafts.closedTexts],
    unanswered: [
      ...kept.unanswered.filter(write => !review.drafts.unanswered.some(own => writeTaskKey(own) === writeTaskKey(write))),
      ...review.drafts.unanswered,
    ],
  }
}

const searchedReviewers = (review: PullRequestReviewState, query: string): ReviewStep =>
  step({ ...review, reviewerSearch: { ...review.reviewerSearch, query, searching: true, problem: null } }, { _tag: 'FindReviewers', query })

const addingShownShas = (shownShas: ReadonlyArray<string>, sha: string | null): ReadonlyArray<string> =>
  hasCommit(sha) ? [...shownShas.filter(each => each !== sha), sha] : shownShas

export const shownShasWithDiffOnScreen = (review: PullRequestReviewState, diffOnScreen: boolean): ReadonlyArray<string> =>
  diffOnScreen && review.dialog !== 'submit' ? [] : review.shownShas

const shownShasWhenClosed = (review: PullRequestReviewState, facts: ReviewFacts): ReadonlyArray<string> =>
  facts.diffOnScreen
    ? []
    : facts.diff._tag === 'Read' && hasCommit(facts.headSha) && review.shownShas.every(sha => sha === facts.headSha)
      ? []
      : review.shownShas

const clickedQuickApproval = (review: PullRequestReviewState, facts: ReviewFacts): ReviewStep => {
  const click = quickApprovalClickOf(review, facts)
  return Match.valueTags(click, {
    Arm: click => step({ ...review, approvalArmedOn: click.commit, approvalConfirmable: false }),
    Send: click => {
      const sentStep = sent(review, { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: click.commit })
      return sentStep.asks.length === 0
        ? step({ ...review, approvalArmedOn: null, approvalConfirmable: false })
        : step(
            {
              ...sentStep.review,
              approvalArmedOn: null,
              approvalConfirmable: false,
              approvalSentOn: click.commit,
            },
            ...sentStep.asks,
          )
    },
    Cancel: () => step(cancelQuickApprovalArmed(review)),
    Ignore: () => step(review),
  })
}

const hunksInDiff = (facts: ReviewFacts, path: string) => {
  if (facts.diff._tag !== 'Read') {
    return []
  }
  const file = facts.diff.files.find(each => each.path === path)
  return file === undefined || file.patch === null ? [] : parsedHunksOf(file, file.patch)
}

const closedChoosingLines = (review: PullRequestReviewState, key: string): PullRequestReviewState =>
  review.choosingLines?.fieldKey === key ? { ...review, choosingLines: null } : review

const dragChoosing = (
  review: PullRequestReviewState,
  message: Extract<ReviewMessage, { _tag: 'MovedLineDrag' }>,
  facts: ReviewFacts,
): PullRequestReviewState => {
  const { choosing } = review
  if (choosing === null) {
    return review
  }
  const to = clampedLineRefInHunks(hunksInDiff(facts, choosing.path), choosing.from, message.ref) ?? choosing.to
  if (to.side === choosing.to.side && to.line === choosing.to.line) {
    return review
  }
  return { ...review, choosing: { ...choosing, to } }
}

const startedLineDrag = (review: PullRequestReviewState, message: Extract<ReviewMessage, { _tag: 'StartedLineDrag' }>, facts: ReviewFacts): ReviewStep => {
  if (review.choosingLines !== null) {
    return step(review)
  }
  const hunks = hunksInDiff(facts, message.path)
  const ref = clampedLineRefInHunks(hunks, message.ref, message.ref)
  return ref === null ? step(review) : step({ ...review, choosing: { path: message.path, from: ref, to: ref } })
}

const releasedLineDrag = (review: PullRequestReviewState, message: Extract<ReviewMessage, { _tag: 'ReleasedLineDrag' }>, facts: ReviewFacts): ReviewStep => {
  const { choosing } = review
  if (choosing === null) {
    return step(review)
  }
  const cleared = { ...review, choosing: null }
  if (message.overPressedButton) {
    return step(cleared)
  }
  const hunks = hunksInDiff(facts, choosing.path)
  const reached = clampedLineRefInHunks(hunks, choosing.from, message.to) ?? choosing.to
  const found = anchorBetweenWithinHunk(hunks, choosing.path, choosing.from, reached)
  const quote = found === null ? null : quotedLinesAt([{ header: '', lines: found.lines }], found.anchor)
  if (found === null || quote === null) {
    return step(cleared)
  }
  const field: ReviewField = { _tag: 'Line', anchor: found.anchor, quote }
  return openedField(cleared, field, '')
}

const toggledChooseLines = (review: PullRequestReviewState, field: ReviewField): ReviewStep => {
  if (field._tag !== 'Line') {
    return step(review)
  }
  const fieldKey = reviewFieldKey(field)
  if (review.choosingLines?.fieldKey === fieldKey) {
    return step({ ...review, choosingLines: null })
  }
  return step({ ...review, choosing: null, choosingLines: { fieldKey, path: field.anchor.path } })
}

const reviewMessageAfter = (review: PullRequestReviewState, message: ReviewMessage, facts: ReviewFacts): ReviewStep => {
  return Match.valueTags(message, {
    TypedText: message => {
      const key = reviewFieldKey(message.field)
      const previous = review.drafts.texts.find(entry => reviewFieldKey(entry.field) === key)?.text ?? ''
      const caret = message.selectionStart ?? message.selectionEnd ?? caretAfterTextEdit(previous, message.text)
      const people = message.localPeople ?? writingFieldOf(review.writing, key).localPeople
      const written = writingCaretMoved(review.writing, key, {
        text: message.text,
        caret,
        people,
        requestId: review.writingRequestId ?? 1,
        ...(message.composing === undefined ? null : { composing: message.composing }),
        ...(message.selectionEnd === undefined || message.selectionEnd === null ? null : { selectionEnd: message.selectionEnd }),
      })
      return step({ ...review, drafts: withOpenFieldText(review.drafts, message.field, message.text), writing: written.writing }, ...written.asks)
    },
    SelectedWritingMode: message => {
      const key = reviewFieldKey(message.field)
      const written = { ...review, writing: withWritingMode(review.writing, key, message.mode) }
      return message.mode === 'write' && message.focusTextarea ? step(written, { _tag: 'FocusField', field: message.field }) : step(written)
    },
    MovedWritingTab: message => {
      const key = reviewFieldKey(message.field)
      return step(
        { ...review, writing: withWritingMode(review.writing, key, message.mode) },
        { _tag: 'FocusWritingTab', field: message.field, mode: message.mode },
      )
    },
    WritingFocused: message => {
      const key = reviewFieldKey(message.field)
      return step({ ...review, writing: withWritingMode(review.writing, key, 'write') })
    },
    WritingBlurred: message => {
      const writing = writingCompletionBlurred(review.writing, message.fieldKey)
      return writing === review.writing ? step(review) : step({ ...review, writing })
    },
    WritingComposed: message => {
      const key = reviewFieldKey(message.field)
      return step(
        {
          ...review,
          drafts: withOpenFieldText(review.drafts, message.field, message.text),
          writing: resetWritingField(review.writing, key),
        },
        { _tag: 'ReadWritingCaret', fieldKey: key, localPeople: message.localPeople },
      )
    },
    WritingCaretMoved: message => {
      const text = review.drafts.texts.find(entry => reviewFieldKey(entry.field) === message.fieldKey)?.text ?? ''
      const written = writingCaretMoved(review.writing, message.fieldKey, {
        text,
        caret: message.caret,
        people: message.localPeople,
        requestId: review.writingRequestId ?? 1,
        ...(message.composing === undefined ? null : { composing: message.composing }),
        ...(message.selectionEnd === undefined ? null : { selectionEnd: message.selectionEnd }),
      })
      return written.writing === review.writing ? step(review) : step({ ...review, writing: written.writing }, ...written.asks)
    },
    WritingCaretProbed: message => {
      const probed = writingCompletionProbed(review.writing, message.fieldKey, message.localPeople)
      return step(review, ...probed.asks)
    },
    WritingCompletionReady: message => {
      const written = writingCompletionReady(review.writing, message.fieldKey, message.request)
      return written.writing === review.writing ? step(review) : step({ ...review, writing: written.writing }, ...written.asks)
    },
    WritingCompletionFound: message => {
      const written = writingCompletionAnswered(review.writing, message.fieldKey, message.request, message.completion)
      return written.writing === review.writing ? step(review) : step({ ...review, writing: written.writing }, ...written.asks)
    },
    WritingCompletionMoved: message => {
      const writing = writingCompletionMoved(review.writing, message.fieldKey, message.delta)
      return writing === review.writing ? step(review) : step({ ...review, writing })
    },
    WritingCompletionDismissed: message => {
      const writing = writingCompletionDismissed(review.writing, message.fieldKey)
      return writing === review.writing ? step(review) : step({ ...review, writing })
    },
    WritingCompletionActivated: message => {
      const writing = writingCompletionActivated(review.writing, message.fieldKey, message.index)
      return writing === review.writing ? step(review) : step({ ...review, writing })
    },
    WritingCompletionPointer: message => {
      const writing = writingCompletionPointerSeen(review.writing, message.fieldKey, message.x, message.y)
      return writing === review.writing ? step(review) : step({ ...review, writing })
    },
    WritingCompletionHovered: message => {
      const writing = writingCompletionHovered(review.writing, message.fieldKey, message.index, message.x, message.y)
      return writing === review.writing ? step(review) : step({ ...review, writing })
    },
    WritingCompletionChosen: message => {
      const text = review.drafts.texts.find(entry => reviewFieldKey(entry.field) === message.fieldKey)?.text ?? ''
      const written = writingCompletionChosen(review.writing, message.fieldKey, message.index, text)
      return written.writing === review.writing ? step(review) : step({ ...review, writing: written.writing }, ...written.asks)
    },
    WritingCompletionKeptFocus: () => {
      return step(review)
    },
    CompletedWritingInsertion: () => {
      return step(review)
    },
    OpenedField: message => {
      return openedField(closedChoosingLines(review, reviewFieldKey(message.field)), message.field, message.text)
    },
    ClosedField: message => {
      const key = reviewFieldKey(message.field)
      const closed = closedChoosingLines(review, key)
      const cleared = { ...closed, writing: withoutWritingField(closed.writing, key) }
      const text = fieldTextOf(review, message.field)
      if (message.field._tag === 'Comment' || message.field._tag === 'Summary') {
        const drafts = withoutFieldText(review.drafts, key)
        return isTaskRunning(taskOf(review, key))
          ? step({ ...cleared, drafts })
          : step({ ...cleared, drafts: withoutUnanswered(drafts, key), tasks: withoutTask(review, key) })
      }
      if (text === null) {
        return step(cleared)
      }
      const task = taskOf(review, key)
      const running = isTaskRunning(task)
      const discarded = task?.textDiscarded === true
      const unanswered = review.drafts.unanswered.some(write => writeTaskKey(write) === key)
      const kept = message.field._tag === 'Line' ? keptCommentAt(review.drafts, message.field.anchor) : null
      const openEntry = review.drafts.texts.find(entry => reviewFieldKey(entry.field) === key)
      const closedBefore = closedTextOf(review.drafts, message.field)
      const started = review.fieldStarts[key] ?? closedBefore?.started ?? openEntry?.started ?? (message.field._tag === 'Line' ? (kept?.body ?? '') : '')
      const sentBody = running && !discarded ? writeBodyOf(unansweredFor(review.drafts, key)) : null
      const worthKeeping =
        text.trim() !== '' && (discarded ? text !== started : running ? sentBody !== null && text !== sentBody : text !== started || unanswered)
      let drafts = withoutClosedText(withoutFieldText(review.drafts, key), message.field)
      if (worthKeeping) {
        drafts = withClosedText(drafts, { field: message.field, text, started })
      }
      if (!running && !unanswered) {
        drafts = withoutUnanswered(drafts, key)
      }
      const tasks = running || unanswered ? review.tasks : withoutTask(review, key)
      const { [key]: _started, ...fieldStarts } = review.fieldStarts
      return step({ ...cleared, drafts, tasks, fieldStarts: running ? review.fieldStarts : fieldStarts })
    },
    DiscardedFieldText: message => {
      const key = reviewFieldKey(message.field)
      const task = taskOf(review, key)
      const running = isTaskRunning(task)
      const drafts = withoutClosedText(withoutFieldText(review.drafts, key), message.field)
      const { [key]: _started, ...fieldStarts } = review.fieldStarts
      if (running) {
        const tasks = review.tasks.map(each => (each.key === key ? { ...each, textDiscarded: true } : each))
        return step({ ...review, drafts, tasks, fieldStarts }, { _tag: 'FocusAfterDiscard', field: message.field })
      }
      return step(
        { ...review, drafts: withoutUnanswered(drafts, key), tasks: withoutTask(review, key), fieldStarts },
        { _tag: 'FocusAfterDiscard', field: message.field },
      )
    },
    SubmittedField: message => {
      const key = reviewFieldKey(message.field)
      const submitted = submittedField({ ...review, writing: resetWritingField(review.writing, key) }, message.field, facts)
      return message.field._tag === 'Line' ? { ...submitted, review: closedChoosingLines(submitted.review, key) } : submitted
    },
    StretchedLines: message => {
      return stretchedLines(review, message.from, message.to, message.quote, message.focusButton)
    },
    StartedLineDrag: message => {
      return startedLineDrag(review, message, facts)
    },
    MovedLineDrag: message => {
      return step(dragChoosing(review, message, facts))
    },
    ReleasedLineDrag: message => {
      return releasedLineDrag(review, message, facts)
    },
    CancelledLineDrag: () => {
      return review.choosing === null ? step(review) : step({ ...review, choosing: null })
    },
    ToggledChooseLines: message => {
      return toggledChooseLines(review, message.field)
    },
    CancelledChooseLines: () => {
      return review.choosingLines === null ? step(review) : step({ ...review, choosingLines: null })
    },
    RemovedKeptComment: message => {
      const stays = review.drafts.comments.filter(comment => !isAt(message.anchor)(comment))
      return step(discardQuestionSettled({ ...review, drafts: { ...review.drafts, comments: stays } }))
    },
    ClickedDiscardKeptComments: () => {
      if (review.discardQuestion?.open === true || review.drafts.comments.length < 2 || discardCommentsBlocked(review)) {
        return step(review)
      }
      return step({ ...review, discardQuestion: { asked: [...review.drafts.comments], open: true } })
    },
    CancelledDiscardKeptComments: () => {
      return review.discardQuestion?.open === true ? step({ ...review, discardQuestion: { ...review.discardQuestion, open: false } }) : step(review)
    },
    ConfirmedDiscardKeptComments: () => {
      const question = review.discardQuestion
      if (question === null || !question.open || discardCommentsBlocked(review)) {
        return step(review)
      }
      const discarded = discardPlanIn(review)
      if (discarded.length === 0) {
        return step({ ...review, discardQuestion: { ...question, open: false } })
      }
      return step({
        ...review,
        drafts: draftsAfterDiscardingComments(review.drafts, discarded),
        discardQuestion: { ...question, open: false },
      })
    },
    DiscardQuestionSettled: () => {
      return step(review.discardQuestion === null || review.discardQuestion.open ? review : { ...review, discardQuestion: null })
    },
    ToggledThread: message => {
      return step({ ...review, threadFolds: { ...review.threadFolds, [message.threadId]: message.open } })
    },
    ToggledReactionPicker: message => {
      return step({ ...review, reactionPicker: message.open ? reactionTaskKey(message.subjectId) : null })
    },
    PickedReaction: message => {
      const { subjectId, content, reacted } = message
      return sent({ ...review, reactionPicker: null }, { _tag: 'SetReaction', subjectId, content, reacted })
    },
    ClickedSetThreadResolved: message => {
      return sent(review, { _tag: 'SetThreadResolved', threadId: message.threadId, resolved: message.resolved })
    },
    ClickedMoreThreadComments: message => {
      const { threadId, cursor } = message
      const key = threadCommentsTaskKey(threadId)
      const reading = { cursor, comments: review.laterComments[threadId]?.comments ?? [], minimumCount: 0 }
      return isTaskRunning(taskOf(review, key))
        ? step(review)
        : step(
            { ...startedTask(review, key), threadReadings: { ...review.threadReadings, [threadId]: reading } },
            { _tag: 'ReadThreadComments', threadId, cursor },
          )
    },
    OpenedDialog: message => {
      const opened = { ...cancelQuickApprovalArmed(review), discardQuestion: null }
      if (message.dialog === 'reviewers') {
        return searchedReviewers({ ...opened, dialog: 'reviewers', reviewerSearch: idleReviewerSearch }, '')
      }
      const shownShas = facts.diffOnScreen ? (hasCommit(facts.headSha) ? [facts.headSha] : []) : addingShownShas(review.shownShas, facts.shownHeadSha)
      return facts.diff._tag === 'Read'
        ? step({ ...opened, dialog: 'submit', shownShas })
        : step({ ...opened, dialog: 'submit', shownShas }, { _tag: 'ReadDiff' })
    },
    ClosedDialog: () => {
      if (review.dialog === 'reviewers') {
        return step({ ...review, dialog: null, discardQuestion: null })
      }
      return step({ ...review, dialog: null, discardQuestion: null, shownShas: shownShasWhenClosed(review, facts) })
    },
    ToggledAllReviewersShown: () => {
      return step({ ...review, allReviewersShown: !review.allReviewersShown })
    },
    ClickedSeeChanges: () => {
      return step(cancelQuickApprovalArmed({ ...review, dialog: null, shownShas: [] }), { _tag: 'ShowFiles' })
    },
    ClickedReviewOtherCommit: () => {
      const diffHeadSha = facts.headSha
      return step({
        ...review,
        shownShas: hasCommit(diffHeadSha) ? [diffHeadSha] : review.shownShas,
      })
    },
    PickedVerdict: message => {
      return step({ ...review, verdict: message.verdict, verdictToPick: false })
    },
    TypedReviewerSearch: message => {
      return searchedReviewers(review, message.query)
    },
    ClickedSetReviewerRequested: message => {
      return sent(review, { _tag: 'SetReviewerRequested', reviewer: message.reviewer, requested: message.requested })
    },
    ClickedLoadNewCommits: () => {
      return step(review, { _tag: 'LoadNewCommits' })
    },
    ClickedQuickApproval: () => {
      return clickedQuickApproval(review, facts)
    },
    CancelledQuickApproval: () => {
      return step(cancelQuickApprovalArmed(review))
    },
    QuickApprovalCanConfirm: message => {
      return step(review.approvalArmedOn === message.commit ? { ...review, approvalConfirmable: true } : review)
    },
    QuickApprovalExpired: message => {
      return step(review.approvalArmedOn === message.commit ? cancelQuickApprovalArmed(review) : review)
    },
    ClickedGoToComment: message => {
      const { anchor } = message
      return step(
        cancelQuickApprovalArmed({ ...review, dialog: null, shownShas: [], fieldToFocusOnClose: reviewFieldKey({ _tag: 'Line', anchor, quote: '' }) }),
        { _tag: 'ShowFile', path: anchor.path },
        { _tag: 'FocusField', field: { _tag: 'Line', anchor, quote: '' } },
      )
    },
    ClickedCloseReopen: message => {
      if (closeReopenIsRunning(review.closeReopen)) {
        return step(review)
      }
      const { action, pullRequest, comment } = message
      const accepted = closeReopenClickAccepted({
        state: review.closeReopen,
        action,
        comment,
        commentTaskRunning: isTaskRunning(taskOf(review, 'comment')),
        commentUnanswered: unansweredWriteOf(review, 'comment') !== null,
      })
      if (!accepted) {
        return step(review)
      }
      if (comment !== null) {
        return sent({ ...review, closeReopen: { _tag: 'Commenting', action, pullRequest } }, { _tag: 'Comment', body: comment })
      }
      const previous = review.closeReopen?._tag === 'Failed' && review.closeReopen.action === action ? review.closeReopen : null
      return step(
        {
          ...review,
          closeReopen: {
            _tag: 'Acting',
            action,
            pullRequest,
            commentPosted: previous?.commentPosted ?? false,
            failure: previous?.message ?? null,
            awaitingRead: false,
          },
        },
        { _tag: 'RunCloseReopenAction', action, pullRequest },
      )
    },
    SettledCloseReopen: message => {
      const pending = review.closeReopen
      if (pending?._tag !== 'Acting' || pending.action !== message.action) {
        return step(review)
      }
      if (message.failure === null) {
        return step({ ...review, closeReopen: { ...pending, failure: null, awaitingRead: true } })
      }
      return step({
        ...review,
        closeReopen: {
          _tag: 'Failed',
          action: pending.action,
          pullRequest: pending.pullRequest,
          commentPosted: pending.commentPosted,
          message: message.failure,
        },
      })
    },
    AbandonedCloseReopen: () => {
      return review.closeReopen === null ? step(review) : step({ ...review, closeReopen: null })
    },
    ToldWhetherSent: message => {
      return toldWhetherSent(review, message.taskKey, message.sent, facts)
    },
    RestoredDrafts: message => {
      const localTextKeys = new Set(review.drafts.texts.map(entry => reviewFieldKey(entry.field)))
      const fieldStarts = { ...review.fieldStarts }
      for (const entry of message.drafts.texts) {
        if (entry.field._tag === 'Edit' && entry.started !== undefined) {
          const key = reviewFieldKey(entry.field)
          if (!localTextKeys.has(key)) {
            Object.assign(fieldStarts, { [key]: entry.started })
          }
        }
      }
      return step({
        ...review,
        restored: true,
        drafts: restoredDrafts(review, message.drafts),
        kept: message.drafts,
        fieldStarts,
        setAsideAs: message.setAsideAs,
      })
    },
    SucceededKeepDrafts: message => {
      return step({
        ...review,
        kept: storedDraftsAfter(review.kept, message.change),
        keepingRefused: false,
        setAsideAs: message.setAsideAs ?? review.setAsideAs,
      })
    },
    FailedKeepDrafts: () => {
      return step({ ...review, keepingRefused: true })
    },
    ChangedKeptDrafts: message => {
      const { change } = message
      const runningUnanswered = review.drafts.unanswered.filter(write => isTaskRunning(taskOf(review, writeTaskKey(write))))
      const runningKeys = new Set(runningUnanswered.map(writeTaskKey))
      const added = new Set(addedUnansweredKeys(change))
      const refusedWrites = review.refusedWrites.filter(write => !added.has(writeTaskKey(write)))
      const changed = shownDraftsAfterKeeping(review.drafts, change, runningUnanswered, refusedWrites)
      const drafts = {
        ...changed,
        unanswered: [...changed.unanswered.filter(write => !runningKeys.has(writeTaskKey(write))), ...runningUnanswered],
      }
      const stillUnanswered = new Set(drafts.unanswered.map(writeTaskKey))
      const goneWrites = review.drafts.unanswered.filter(write => !stillUnanswered.has(writeTaskKey(write)))
      const gone = new Set(goneWrites.map(writeTaskKey))
      const tasks = review.tasks.filter(task => task.failure === null || !gone.has(task.key))
      const pickedAway = goneWrites.some(write => write._tag === 'SubmitReview') && review.verdict !== null
      const removedApproval = goneWrites.some(write => write._tag === 'SubmitReview' && write.verdict === 'approve')
      const removedSubmitReview =
        goneWrites.some(write => write._tag === 'SubmitReview') ||
        change.before.unanswered.some(
          write => write._tag === 'SubmitReview' && !change.after.unanswered.some(kept => writeTaskKey(kept) === writeTaskKey(write)),
        )
      const next = discardQuestionSettled({
        ...review,
        kept: storedDraftsAfter(review.kept, change),
        drafts,
        refusedWrites,
        tasks,
        verdict: pickedAway ? null : review.verdict,
        verdictToPick: pickedAway ? true : review.verdictToPick,
        ...(removedSubmitReview ? { approvalArmedOn: null, approvalConfirmable: false } : null),
        approvalSettledElsewhere: review.approvalSettledElsewhere || removedApproval,
      })
      return removedApproval ? step(next, { _tag: 'ReadAgain' }) : step(next)
    },
    SucceededWriteReview: message => {
      return writeAnswered(review, message.pullRequest, message.write, message.output)
    },
    FailedWriteReview: message => {
      const withText = { ...review, drafts: restoreWriteText(review, message.write) }
      const failed = failedTask(withText, writeTaskKey(message.write), { _tag: 'Failed', message: message.message })
      const clearsClose =
        message.write._tag === 'Comment' &&
        review.closeReopen?._tag === 'Commenting' &&
        samePullRequestTarget(review.closeReopen.pullRequest, message.pullRequest)
      return step(clearsClose ? { ...failed, closeReopen: null } : failed)
    },
    SucceededReadThreadComments: message => {
      return threadCommentsRead(review, message.threadId, message.cursor, message.output)
    },
    FailedReadThreadComments: message => {
      const { threadId } = message
      return review.threadReadings[threadId]?.cursor === message.cursor
        ? step(
            failedTask({ ...review, threadReadings: without(review.threadReadings, threadId) }, threadCommentsTaskKey(threadId), {
              _tag: 'Failed',
              message: message.message,
            }),
          )
        : step(review)
    },
    SucceededFindReviewers: message => {
      const { output } = message
      const { reviewerSearch } = review
      return step({
        ...review,
        reviewerSearch:
          output._tag === 'Found'
            ? { ...reviewerSearch, searching: false, found: output.reviewers, problem: null }
            : { ...reviewerSearch, searching: false, problem: readFailureMessage(output) },
      })
    },
    FailedFindReviewers: message => {
      return step({ ...review, reviewerSearch: { ...review.reviewerSearch, searching: false, problem: message.message } })
    },
    CompletedFocusField: () => {
      return step(review)
    },
    CompletedFocusAfterDiscard: message => {
      return step(review, ...(message.found ? [] : [{ _tag: 'FocusViewButton' as const }]))
    },
  })
}

const withoutMissingChoosingLines = (review: PullRequestReviewState): PullRequestReviewState => {
  const { choosingLines } = review
  if (choosingLines === null) {
    return review
  }
  const held = review.drafts.texts.some(({ field }) => field._tag === 'Line' && reviewFieldKey(field) === choosingLines.fieldKey)
  return held ? review : { ...review, choosingLines: null }
}

export const reviewAfter = (review: PullRequestReviewState, message: ReviewMessage, facts: ReviewFacts): ReviewStep => {
  const current = message._tag === 'ClickedQuickApproval' ? review : settleQuickApproval(review, facts)
  const result = reviewMessageAfter(current, message, facts)
  const waited = result.asks.find(ask => ask._tag === 'WaitWritingCompletion')
  const counted =
    waited === undefined ? result.review : { ...result.review, writingRequestId: Math.max(result.review.writingRequestId ?? 1, waited.request.id + 1) }
  const focused = result.asks.find(ask => ask._tag === 'FocusField')
  const textsKept = writingAfterTexts(
    counted.writing,
    review.drafts.texts.map(({ field, text }) => ({ fieldKey: reviewFieldKey(field), text })),
    counted.drafts.texts.map(({ field, text }) => ({ fieldKey: reviewFieldKey(field), text })),
    message._tag === 'TypedText' ? reviewFieldKey(message.field) : null,
  )
  const keptWriting =
    review.dialog === 'submit' && counted.dialog !== 'submit' ? withoutWritingField(textsKept, reviewFieldKey({ _tag: 'Summary' })) : textsKept
  const writing = focused === undefined ? keptWriting : withWritingMode(keptWriting, reviewFieldKey(focused.field), 'write')
  const settled = withoutMissingChoosingLines(settleQuickApproval(counted, facts))
  return { review: writing === settled.writing ? settled : { ...settled, writing }, asks: result.asks }
}
