import { Mount } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Schema, Stream } from 'effect'
import { PULL_REQUEST_ACTIVITY_DEPTH_MAX } from '../../domain/pull-request-activity.ts'
import type { PullRequestActivity, PullRequestComment } from '../../domain/pull-request-activity.ts'
import { remarkAnchorOfUrl } from '../../domain/pull-request-remark-link.ts'
import { focusIsFree } from '../pull-request-review/focus-quick-approval.ts'
import type { FocusDocument, FocusNode } from '../pull-request-review/focus-quick-approval.ts'
import { threadCommentsOf } from '../pull-request-review/pull-request-review-state.ts'
import type { PullRequestReviewState } from '../pull-request-review/pull-request-review-state.ts'

export const ConversationCommentRef = Html.ref('ConversationComment', 'article')
export const ConversationArrivalNoticeRef = Html.ref('ConversationArrivalNotice', 'div')

export const RemarkArrivalTarget = Schema.TaggedUnion({
  Entry: { entryId: Schema.NonEmptyString },
  ThreadComment: { threadId: Schema.NonEmptyString, commentId: Schema.NonEmptyString },
})
export type RemarkArrivalTarget = typeof RemarkArrivalTarget.Type

const RemarkThreadFailure = Schema.Struct({
  threadId: Schema.NonEmptyString,
  message: Schema.String,
})
type RemarkThreadFailure = typeof RemarkThreadFailure.Type

export const RemarkArrival = Schema.TaggedUnion({
  Idle: {},
  Searching: {
    anchor: Schema.NonEmptyString,
    threadId: Schema.optionalKey(Schema.NonEmptyString),
    tried: Schema.Array(Schema.String),
    reread: Schema.optionalKey(Schema.Boolean),
    threadFailure: Schema.optionalKey(RemarkThreadFailure),
    pendingFailure: Schema.optionalKey(Schema.String),
  },
  Arrived: {
    anchor: Schema.NonEmptyString,
    target: RemarkArrivalTarget,
    markSeq: Schema.Int,
    scrolled: Schema.Boolean,
  },
  NotFound: { anchor: Schema.NonEmptyString },
  NoText: { anchor: Schema.NonEmptyString },
  Failed: { anchor: Schema.NonEmptyString, message: Schema.String },
})
export type RemarkArrival = typeof RemarkArrival.Type

export const initialRemarkArrival: RemarkArrival = { _tag: 'Idle' }

const remarkTargetOfId = (id: string): RemarkArrivalTarget => ({ _tag: 'Entry', entryId: id })

// oxlint-disable-next-line antislop/no-export-bag -- the remark arrival seam: the detail panel and view, conversation and remark views and the remark tests share arrival targets, anchor parsing, focus and timer refs
export const remarkTargetEntryId = (target: RemarkArrivalTarget): string => (target._tag === 'Entry' ? target.entryId : target.threadId)

export type RemarkAnchorKind = 'comment' | 'review' | 'line'

export const remarkAnchorKind = (anchor: string): RemarkAnchorKind | null => {
  if (anchor.startsWith('issuecomment-')) {
    return 'comment'
  }
  if (anchor.startsWith('pullrequestreview-')) {
    return 'review'
  }
  if (anchor.startsWith('discussion_r')) {
    return 'line'
  }
  return null
}

const hasRemarkAnchor = (comment: PullRequestComment, anchor: string): boolean => remarkAnchorOfUrl(comment.url) === anchor

type RemarkLocation = { readonly _tag: 'Found'; readonly target: RemarkArrivalTarget } | { readonly _tag: 'NoText' }

const locateRemark = (activity: PullRequestActivity, review: PullRequestReviewState, anchor: string): RemarkLocation | null => {
  const kind = remarkAnchorKind(anchor)
  if (kind === 'comment') {
    const comment = activity.comments.find(candidate => hasRemarkAnchor(candidate, anchor))
    return comment === undefined ? null : { _tag: 'Found', target: remarkTargetOfId(comment.id) }
  }
  if (kind === 'review') {
    const found = activity.reviews.find(candidate => remarkAnchorOfUrl(candidate.url) === anchor)
    if (found === undefined) {
      return null
    }
    return found.state === 'commented' && found.body.trim() === '' ? { _tag: 'NoText' } : { _tag: 'Found', target: remarkTargetOfId(found.id) }
  }
  if (kind === 'line') {
    for (const thread of activity.threads) {
      const { comments } = threadCommentsOf(thread, review)
      const comment = comments.find(candidate => hasRemarkAnchor(candidate, anchor))
      if (comment !== undefined) {
        return { _tag: 'Found', target: { _tag: 'ThreadComment', threadId: thread.id, commentId: comment.id } }
      }
    }
  }
  return null
}

export const locateRemarkInConversation = (activity: PullRequestActivity, review: PullRequestReviewState, anchor: string): RemarkArrivalTarget | null => {
  const located = locateRemark(activity, review, anchor)
  return located?._tag === 'Found' ? located.target : null
}

export type RemarkSearchAction =
  | { readonly _tag: 'Found'; readonly target: RemarkArrivalTarget }
  | { readonly _tag: 'NoText' }
  | { readonly _tag: 'ReadDeeper' }
  | { readonly _tag: 'ReadThread'; readonly threadId: string; readonly cursor: string }
  | { readonly _tag: 'Wait' }
  | { readonly _tag: 'NotFound' }
  | { readonly _tag: 'Failed'; readonly message: string }

export interface RemarkSearchInputs {
  readonly activity: PullRequestActivity
  readonly review: PullRequestReviewState
  readonly anchor: string
  readonly depth: number
  readonly activityLoading: boolean
  readonly tried: ReadonlyArray<string>
  readonly threadFailure?: RemarkThreadFailure | undefined
}

export const nextRemarkSearchAction = (inputs: RemarkSearchInputs): RemarkSearchAction => {
  const { activity, review, anchor, depth, activityLoading, tried, threadFailure } = inputs
  const located = locateRemark(activity, review, anchor)
  if (located?._tag === 'Found') {
    return { _tag: 'Found', target: located.target }
  }
  if (located?._tag === 'NoText') {
    return { _tag: 'NoText' }
  }
  const kind = remarkAnchorKind(anchor)
  if (kind === null) {
    return { _tag: 'NotFound' }
  }
  const truncated = kind === 'comment' ? activity.commentsTruncated : kind === 'review' ? activity.reviewsTruncated : activity.threadsTruncated
  if (truncated) {
    if (activityLoading) {
      return { _tag: 'Wait' }
    }
    if (depth < PULL_REQUEST_ACTIVITY_DEPTH_MAX) {
      return { _tag: 'ReadDeeper' }
    }
  }
  if (kind !== 'line') {
    return { _tag: 'NotFound' }
  }
  for (const thread of activity.threads) {
    const { nextCommentsCursor } = threadCommentsOf(thread, review)
    if (nextCommentsCursor === null) {
      continue
    }
    const key = `${thread.id}:${nextCommentsCursor}`
    if (review.threadReadings[thread.id] !== undefined) {
      return { _tag: 'Wait' }
    }
    if (tried.includes(key)) {
      continue
    }
    return { _tag: 'ReadThread', threadId: thread.id, cursor: nextCommentsCursor }
  }
  if (threadFailure !== undefined) {
    return { _tag: 'Failed', message: threadFailure.message }
  }
  return { _tag: 'NotFound' }
}

export const threadCursorKey = (threadId: string, cursor: string): string => `${threadId}:${cursor}`

const focusBlockingRoles: ReadonlySet<string> = new Set(['dialog', 'alertdialog', 'menu', 'listbox'])

const attributeOf = (node: FocusNode, name: string): string | null => (typeof node.getAttribute === 'function' ? node.getAttribute(name) : null)

const containsRemarkPanel = (node: FocusNode): boolean => {
  if (typeof node.querySelector !== 'function') {
    return false
  }
  return node.querySelector('[data-pr-cockpit="pull-request"]') !== null
}

const blocksRemarkFocus = (node: FocusNode): boolean => {
  let current: FocusNode | null = node
  while (current !== null) {
    if (current.isContentEditable === true) {
      return true
    }
    const tag = typeof current.tagName === 'string' ? current.tagName.toLowerCase() : null
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      return true
    }
    const editable = attributeOf(current, 'contenteditable')
    if (editable !== null && editable.toLowerCase() !== 'false') {
      return true
    }
    const role = attributeOf(current, 'role')
    const roleBlocks =
      role !== null &&
      role
        .toLowerCase()
        .split(/\s+/u)
        .some(part => focusBlockingRoles.has(part))
    if ((tag === 'dialog' || roleBlocks) && !containsRemarkPanel(current)) {
      return true
    }
    const hasPopup = attributeOf(current, 'aria-haspopup')
    const expanded = attributeOf(current, 'aria-expanded')
    if (hasPopup !== null && expanded !== null && expanded.trim().toLowerCase() === 'true') {
      return true
    }
    current = current.parentElement ?? null
  }
  return false
}

export const remarkFocusIsFree = (activeDocument: FocusDocument | undefined = typeof document === 'undefined' ? undefined : document): boolean =>
  activeDocument === undefined || focusIsFree(activeDocument, node => !blocksRemarkFocus(node))

export const prefersReducedMotion = (): boolean =>
  typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches

export const RemarkMarkTimer = Mount.makeStream('RemarkMarkTimer', { args: { markSeq: Schema.Int } }, (_node: HTMLElement, _args, changes) =>
  changes.pipe(
    Stream.debounce('2000 millis'),
    Stream.map(({ markSeq }) => markSeq),
  ),
)
