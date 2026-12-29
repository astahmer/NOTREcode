import { Match } from 'effect'
import { reviewAnchorKey } from '../../domain/pull-request-review.ts'
import type { ReviewAnchor } from '../../domain/pull-request-review.ts'
import type { ClosedText, FieldText, KeptComment, LineField, ReviewDrafts, ReviewField } from './pull-request-review-message.ts'
import { reviewFieldKey } from './pull-request-review-message.ts'
import { isUnfinishedEditOf } from './review-drafts-change.ts'

export const EDIT_CHANGED_WARNING = 'The comment changed on GitHub since this edit began.'

// oxlint-disable-next-line antislop/no-export-bag -- the closed text seam: the review views and state plus the closed text tests share closed text, kept comment, field text and submit count helpers
export const closedTextOf = (drafts: Pick<ReviewDrafts, 'closedTexts'>, field: ReviewField): ClosedText | null =>
  drafts.closedTexts.find(entry => reviewFieldKey(entry.field) === reviewFieldKey(field)) ?? null

export const keptCommentAt = (drafts: Pick<ReviewDrafts, 'comments'>, anchor: ReviewAnchor): KeptComment | null =>
  drafts.comments.find(comment => reviewAnchorKey(comment.anchor) === reviewAnchorKey(anchor)) ?? null

export const withoutClosedText = (drafts: ReviewDrafts, field: ReviewField): ReviewDrafts => {
  const key = reviewFieldKey(field)
  return { ...drafts, closedTexts: drafts.closedTexts.filter(entry => reviewFieldKey(entry.field) !== key) }
}

export const withClosedText = (drafts: ReviewDrafts, closed: ClosedText): ReviewDrafts => {
  const key = reviewFieldKey(closed.field)
  return {
    ...drafts,
    texts: drafts.texts.filter(entry => reviewFieldKey(entry.field) !== key),
    closedTexts: [...drafts.closedTexts.filter(entry => reviewFieldKey(entry.field) !== key), closed],
  }
}

export const withOpenFieldText = (drafts: ReviewDrafts, field: ReviewField, text: string, started?: string): ReviewDrafts => {
  const key = reviewFieldKey(field)
  const held = drafts.texts.find(entry => reviewFieldKey(entry.field) === key)
  const baseline = field._tag === 'Edit' ? (held?.started ?? started) : undefined
  const entry: FieldText = baseline === undefined ? { field, text } : { field, text, started: baseline }
  return {
    ...drafts,
    closedTexts: drafts.closedTexts.filter(entry => reviewFieldKey(entry.field) !== key),
    texts: held ? drafts.texts.map(own => (reviewFieldKey(own.field) === key ? entry : own)) : [...drafts.texts, entry],
  }
}

export const withoutFieldText = (drafts: ReviewDrafts, key: string): ReviewDrafts => ({
  ...drafts,
  texts: drafts.texts.filter(entry => reviewFieldKey(entry.field) !== key),
})

export type ClosedKind = 'comment' | 'reply' | 'edit'

export const closedKindOf = (closed: ClosedText, keptOnAnchor: boolean): ClosedKind =>
  Match.valueTags(closed.field, {
    Line: (): ClosedKind => (keptOnAnchor ? 'edit' : 'comment'),
    Reply: (): ClosedKind => 'reply',
    Edit: (): ClosedKind => 'edit',
    Comment: (): ClosedKind => 'comment',
    Summary: (): ClosedKind => 'comment',
    Description: (): ClosedKind => 'comment',
  })

export const closedLabelOf = (closed: ClosedText, keptOnAnchor: boolean): string => {
  switch (closedKindOf(closed, keptOnAnchor)) {
    case 'comment':
      return 'Unfinished comment'
    case 'reply':
      return 'Unfinished reply'
    case 'edit':
      return 'Unfinished edit'
  }
}

export const closedPreviewOf = (text: string): string => text.replaceAll(/\s+/gu, ' ').trim()

export const editChangedSinceStarted = (closed: ClosedText, currentBody: string): boolean =>
  closed.field._tag === 'Edit' && closed.started !== '' && closed.started !== currentBody

const closedLineTexts = (drafts: Pick<ReviewDrafts, 'closedTexts'>): ReadonlyArray<ClosedText> =>
  drafts.closedTexts.filter(entry => entry.field._tag === 'Line')

const openLineFields = (drafts: Pick<ReviewDrafts, 'texts'>): ReadonlyArray<FieldText> => drafts.texts.filter(entry => entry.field._tag === 'Line')

export interface ClosedLineEntry {
  readonly closed: ClosedText
  readonly field: LineField
}

export const closedLineFieldsOf = (drafts: Pick<ReviewDrafts, 'closedTexts'>): ReadonlyArray<ClosedLineEntry> =>
  drafts.closedTexts.flatMap(closed => (closed.field._tag === 'Line' ? [{ closed, field: closed.field }] : []))

export const unfinishedCommentCountForSubmit = (review: { readonly drafts: ReviewDrafts }): number => {
  const keptKeys = new Set(review.drafts.comments.map(comment => reviewAnchorKey(comment.anchor)))
  const open = openLineFields(review.drafts).filter(
    ({ field, text }) => field._tag === 'Line' && text.trim() !== '' && !keptKeys.has(reviewAnchorKey(field.anchor)),
  ).length
  const closed = closedLineTexts(review.drafts).filter(({ text }) => text.trim() !== '').length
  return open + closed
}

export const unfinishedCommentCountForDiscardQuestion = (review: { readonly drafts: ReviewDrafts }): number => {
  const open = openLineFields(review.drafts).filter(({ field, text }) => {
    if (field._tag !== 'Line' || text.trim() === '') {
      return false
    }
    const kept = keptCommentAt(review.drafts, field.anchor)
    return kept === null || isUnfinishedEditOf(kept, text)
  }).length
  const closed = closedLineTexts(review.drafts).filter(({ text }) => text.trim() !== '').length
  return open + closed
}
