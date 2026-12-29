import { UiSchema } from '@effect/ui'
import { Effect, Match, Schema } from 'effect'
import { ReviewThreadCommentsOutput } from '../../contracts/pull-request-activity-contract.ts'
import { PullRequestReviewOutput, ReviewerCandidatesOutput } from '../../contracts/pull-request-review-contracts.ts'
import { QuotedLines } from '../../domain/diff-placement.ts'
import { ReactionContent, ReviewVerdict } from '../../domain/pull-request-activity.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { CloseReopenAction } from './close-reopen.ts'
import { DiffLineRef, DraftReviewComment, PullRequestReviewWrite, ReviewAnchor, reviewAnchorKey, ReviewerRef } from '../../domain/pull-request-review.ts'
import { MentionSuggestion, WritingCompletion } from '../../domain/writing-completion.ts'
import { WritingCompletionRequest, WritingMode } from './writing-state.ts'

export const ReviewField = Schema.TaggedUnion({
  Comment: {},
  Summary: {},
  Reply: { threadId: Schema.NonEmptyString },
  Edit: { commentId: Schema.NonEmptyString, place: Schema.Literals(['conversation', 'thread']) },
  Line: { anchor: ReviewAnchor, quote: QuotedLines },
  Description: { key: Schema.String },
})
export type ReviewField = typeof ReviewField.Type
export type LineField = Extract<ReviewField, { readonly _tag: 'Line' }>

export const reviewFieldKey = (field: ReviewField): string =>
  Match.valueTags(field, {
    Comment: () => 'comment',
    Summary: () => 'summary',
    Reply: reply => `reply:${reply.threadId}`,
    Edit: edit => `edit:${edit.commentId}`,
    Line: line => `line:${reviewAnchorKey(line.anchor)}`,
    Description: description => `description:${description.key}`,
  })

export const FieldText = Schema.Struct({ field: ReviewField, text: Schema.String, started: Schema.optionalKey(Schema.String) })
export type FieldText = typeof FieldText.Type

export const ClosedText = Schema.Struct({ field: ReviewField, text: Schema.String, started: Schema.String })
export type ClosedText = typeof ClosedText.Type

export const KeptComment = Schema.Struct({ ...DraftReviewComment.fields, quote: QuotedLines })
export type KeptComment = typeof KeptComment.Type

export const ReviewDrafts = Schema.Struct({
  comments: Schema.Array(KeptComment),
  texts: Schema.Array(FieldText),
  closedTexts: Schema.Array(ClosedText).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  unanswered: Schema.Array(PullRequestReviewWrite).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
})
export type ReviewDrafts = typeof ReviewDrafts.Type

export const ReviewDraftsChange = Schema.Struct({ before: ReviewDrafts, after: ReviewDrafts })
export type ReviewDraftsChange = typeof ReviewDraftsChange.Type

export const ReviewDialog = Schema.Literals(['submit', 'reviewers'])
export type ReviewDialog = typeof ReviewDialog.Type

export const ReviewMessage = UiSchema.TaggedEnum({
  TypedText: {
    field: ReviewField,
    text: Schema.String,
    selectionStart: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    selectionEnd: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    composing: Schema.optionalKey(Schema.Boolean),
    localPeople: Schema.optionalKey(Schema.Array(MentionSuggestion)),
  },
  SelectedWritingMode: { field: ReviewField, mode: WritingMode, focusTextarea: Schema.Boolean },
  MovedWritingTab: { field: ReviewField, mode: WritingMode },
  WritingFocused: { field: ReviewField },
  WritingBlurred: { fieldKey: Schema.String },
  WritingComposed: { field: ReviewField, text: Schema.String, localPeople: Schema.Array(MentionSuggestion) },
  WritingCaretMoved: {
    fieldKey: Schema.String,
    caret: Schema.Int,
    selectionEnd: Schema.optionalKey(Schema.Int),
    composing: Schema.optionalKey(Schema.Boolean),
    localPeople: Schema.Array(MentionSuggestion),
  },
  WritingCaretProbed: { fieldKey: Schema.String, localPeople: Schema.Array(MentionSuggestion) },
  WritingCompletionReady: { fieldKey: Schema.String, request: WritingCompletionRequest },
  WritingCompletionFound: { fieldKey: Schema.String, request: WritingCompletionRequest, completion: Schema.NullOr(WritingCompletion) },
  WritingCompletionMoved: { fieldKey: Schema.String, delta: Schema.Int },
  WritingCompletionActivated: { fieldKey: Schema.String, index: Schema.Int },
  WritingCompletionPointer: { fieldKey: Schema.String, x: Schema.Finite, y: Schema.Finite },
  WritingCompletionHovered: { fieldKey: Schema.String, index: Schema.Int, x: Schema.Finite, y: Schema.Finite },
  WritingCompletionDismissed: { fieldKey: Schema.String },
  WritingCompletionChosen: { fieldKey: Schema.String, index: Schema.NullOr(Schema.Int) },
  WritingCompletionKeptFocus: {},
  CompletedWritingInsertion: { fieldKey: Schema.String },
  OpenedField: { field: ReviewField, text: Schema.String },
  ClosedField: { field: ReviewField },
  DiscardedFieldText: { field: ReviewField },
  SubmittedField: { field: ReviewField },
  StretchedLines: { from: ReviewAnchor, to: ReviewAnchor, quote: QuotedLines, focusButton: Schema.optionalKey(Schema.Literals(['above', 'below'])) },
  StartedLineDrag: { path: Schema.NonEmptyString, ref: DiffLineRef },
  MovedLineDrag: { ref: DiffLineRef },
  ReleasedLineDrag: { to: DiffLineRef, overPressedButton: Schema.Boolean },
  CancelledLineDrag: {},
  ToggledChooseLines: { field: ReviewField },
  CancelledChooseLines: {},
  RemovedKeptComment: { anchor: ReviewAnchor },
  ClickedDiscardKeptComments: {},
  ConfirmedDiscardKeptComments: {},
  CancelledDiscardKeptComments: {},
  DiscardQuestionSettled: {},
  ToggledThread: { threadId: Schema.String, open: Schema.Boolean },
  ToggledReactionPicker: { subjectId: Schema.NullOr(Schema.String), open: Schema.Boolean },
  PickedReaction: { subjectId: Schema.NullOr(Schema.String), content: ReactionContent, reacted: Schema.Boolean },
  ClickedSetThreadResolved: { threadId: Schema.String, resolved: Schema.Boolean },
  ClickedMoreThreadComments: { threadId: Schema.String, cursor: Schema.String },
  OpenedDialog: { dialog: ReviewDialog },
  ClosedDialog: {},
  ToggledAllReviewersShown: {},
  ClickedSeeChanges: {},
  ClickedReviewOtherCommit: {},
  PickedVerdict: { verdict: ReviewVerdict },
  TypedReviewerSearch: { query: Schema.String },
  ClickedSetReviewerRequested: { reviewer: ReviewerRef, requested: Schema.Boolean },
  ClickedLoadNewCommits: {},
  ClickedQuickApproval: {},
  CancelledQuickApproval: {},
  QuickApprovalCanConfirm: { commit: Schema.String },
  QuickApprovalExpired: { commit: Schema.String },
  ClickedGoToComment: { anchor: ReviewAnchor },
  ClickedCloseReopen: { action: CloseReopenAction, pullRequest: PullRequestTarget, comment: Schema.NullOr(Schema.String) },
  SettledCloseReopen: { action: CloseReopenAction, failure: Schema.NullOr(Schema.String) },
  AbandonedCloseReopen: {},
  ToldWhetherSent: { taskKey: Schema.String, sent: Schema.Boolean },
  RestoredDrafts: { pullRequest: Schema.optionalKey(PullRequestTarget), drafts: ReviewDrafts, setAsideAs: Schema.NullOr(Schema.String) },
  SucceededKeepDrafts: { change: ReviewDraftsChange, setAsideAs: Schema.NullOr(Schema.String) },
  FailedKeepDrafts: {},
  ChangedKeptDrafts: { change: ReviewDraftsChange },
  SucceededWriteReview: { pullRequest: PullRequestTarget, write: PullRequestReviewWrite, output: PullRequestReviewOutput },
  FailedWriteReview: { pullRequest: PullRequestTarget, write: PullRequestReviewWrite, message: Schema.String },
  SucceededReadThreadComments: { threadId: Schema.String, cursor: Schema.String, output: ReviewThreadCommentsOutput },
  FailedReadThreadComments: { threadId: Schema.String, cursor: Schema.String, message: Schema.String },
  SucceededFindReviewers: { output: ReviewerCandidatesOutput },
  FailedFindReviewers: { message: Schema.String },
  CompletedFocusField: {},
  CompletedFocusAfterDiscard: { found: Schema.Boolean },
})
export type ReviewMessage = typeof ReviewMessage.Type
