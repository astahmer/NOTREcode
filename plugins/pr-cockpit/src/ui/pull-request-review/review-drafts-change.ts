import { Schema } from 'effect'
import { PullRequestReviewWrite, reviewAnchorKey } from '../../domain/pull-request-review.ts'
import type { ReviewAnchor } from '../../domain/pull-request-review.ts'
import { ClosedText, FieldText, KeptComment, reviewFieldKey } from './pull-request-review-message.ts'
import type { ReviewDrafts, ReviewDraftsChange } from './pull-request-review-message.ts'
import { writeTaskKey } from './review-task-keys.ts'

export const noReviewDrafts: ReviewDrafts = { comments: [], texts: [], closedTexts: [], unanswered: [] }

const sameKeptComment = Schema.toEquivalence(KeptComment)

// oxlint-disable-next-line antislop/no-export-bag -- the review drafts comparison seam: the detail panel, review state and storage and the review tests share draft change detection, keeping and removal helpers
export const askedCommentsStillUnchanged = (asked: ReadonlyArray<KeptComment>, current: ReadonlyArray<KeptComment>): ReadonlyArray<KeptComment> =>
  current.filter(comment => asked.some(kept => sameKeptComment(kept, comment)))

export const isUnfinishedEditOf = (comment: KeptComment, text: string): boolean => text.trim() !== '' && text !== comment.body

export const draftsAfterDiscardingComments = (drafts: ReviewDrafts, discarded: ReadonlyArray<KeptComment>): ReviewDrafts => {
  if (discarded.length === 0) {
    return drafts
  }
  const comments = drafts.comments.filter(comment => !discarded.some(kept => sameKeptComment(kept, comment)))
  const remainingAnchors = new Set(comments.map(comment => reviewAnchorKey(comment.anchor)))
  const removed = new Map(discarded.map(comment => [reviewAnchorKey(comment.anchor), comment]))
  const texts = drafts.texts.filter(({ field, text }) => {
    if (field._tag !== 'Line') {
      return true
    }
    const anchor = reviewAnchorKey(field.anchor)
    const comment = removed.get(anchor)
    if (comment === undefined || remainingAnchors.has(anchor)) {
      return true
    }
    return isUnfinishedEditOf(comment, text)
  })
  return { ...drafts, comments, texts }
}

const DraftEntry = Schema.TaggedUnion({
  Comment: { comment: KeptComment },
  Text: { text: FieldText },
  Closed: { closed: ClosedText },
  Unanswered: { write: PullRequestReviewWrite },
})
type DraftEntry = typeof DraftEntry.Type

const sameEntry = Schema.toEquivalence(DraftEntry)

const isSame = (left: DraftEntry | undefined, right: DraftEntry | undefined): boolean =>
  left === undefined || right === undefined ? left === right : sameEntry(left, right)

type DraftEntries = ReadonlyMap<string, DraftEntry>

const entriesOf = (drafts: ReviewDrafts): DraftEntries =>
  new Map<string, DraftEntry>([
    ...drafts.comments.map((comment): [string, DraftEntry] => [`comment:${reviewAnchorKey(comment.anchor)}`, { _tag: 'Comment', comment }]),
    ...drafts.texts.map((text): [string, DraftEntry] => [`text:${reviewFieldKey(text.field)}`, { _tag: 'Text', text }]),
    ...drafts.closedTexts.map((closed): [string, DraftEntry] => [`text:${reviewFieldKey(closed.field)}`, { _tag: 'Closed', closed }]),
    ...drafts.unanswered.map((write): [string, DraftEntry] => [`unanswered:${writeTaskKey(write)}`, { _tag: 'Unanswered', write }]),
  ])

const draftsOf = (entries: DraftEntries): ReviewDrafts => {
  const all = [...entries.values()]
  return {
    comments: all.flatMap(entry => (entry._tag === 'Comment' ? [entry.comment] : [])),
    texts: all.flatMap(entry => (entry._tag === 'Text' ? [entry.text] : [])),
    closedTexts: all.flatMap(entry => (entry._tag === 'Closed' ? [entry.closed] : [])),
    unanswered: all.flatMap(entry => (entry._tag === 'Unanswered' ? [entry.write] : [])),
  }
}

const isTextWorthKeeping = ({ field, text, started }: ReviewDrafts['texts'][number]): boolean =>
  text.trim() !== '' && (field._tag !== 'Edit' || started === undefined || text !== started)
const isClosedTextWorthKeeping = ({ text }: ClosedText): boolean => text.trim() !== ''

export const draftsWorthKeeping = (drafts: ReviewDrafts): ReviewDrafts => ({
  ...drafts,
  texts: drafts.texts.filter(isTextWorthKeeping),
  closedTexts: drafts.closedTexts.filter(isClosedTextWorthKeeping),
})

const changedKeys = (change: ReviewDraftsChange) => {
  const before = entriesOf(change.before)
  const after = entriesOf(change.after)
  const keys = [...new Set([...before.keys(), ...after.keys()])].filter(key => !isSame(before.get(key), after.get(key)))
  return { before, after, keys }
}

export const changesNothing = (change: ReviewDraftsChange): boolean => changedKeys(change).keys.length === 0

export const storedDraftsAfter = (stored: ReviewDrafts, change: ReviewDraftsChange): ReviewDrafts => {
  const { before, after, keys } = changedKeys(change)
  const entries = new Map(entriesOf(stored))
  for (const key of keys) {
    const now = after.get(key)
    if (now !== undefined) {
      entries.set(key, now)
    } else if (isSame(entries.get(key), before.get(key))) {
      entries.delete(key)
    }
  }
  return draftsOf(entries)
}

export const matchesWrite = (write: PullRequestReviewWrite) => {
  if (!('body' in write)) {
    return { text: (_entry: FieldText) => false, comment: (_entry: KeptComment) => false }
  }
  const key = writeTaskKey(write)
  const { body } = write
  const gone = write._tag === 'SubmitReview' ? write.comments : []
  const wasSent = (anchor: ReviewAnchor, text: string) =>
    gone.some(comment => reviewAnchorKey(comment.anchor) === reviewAnchorKey(anchor) && comment.body === text)
  return {
    text: ({ field, text }: FieldText) => (field._tag === 'Line' ? wasSent(field.anchor, text) : reviewFieldKey(field) === key && text === body),
    comment: ({ anchor, body: said }: KeptComment) => wasSent(anchor, said),
  }
}

export const unansweredMissingFromKept = (drafts: ReviewDrafts, kept: ReviewDrafts): ReadonlyArray<string> => {
  const keptKeys = new Set(kept.unanswered.map(writeTaskKey))
  return [...new Set(drafts.unanswered.map(writeTaskKey).filter(key => !keptKeys.has(key)))].sort()
}

export const missingDraftsFromKept = (drafts: ReviewDrafts, kept: ReviewDrafts): ReadonlyArray<string> => {
  const held = entriesOf(kept)
  return [...entriesOf(draftsWorthKeeping(drafts)).entries()].flatMap(([key, entry]) => (entry._tag !== 'Unanswered' && !held.has(key) ? [key] : [])).sort()
}

export const addedUnansweredKeys = (change: ReviewDraftsChange): ReadonlyArray<string> => {
  const { before, after, keys } = changedKeys(change)
  return keys.flatMap(key => {
    const now = after.get(key)
    return now?._tag === 'Unanswered' && !isSame(before.get(key), now) ? [writeTaskKey(now.write)] : []
  })
}

const fieldTextOfEntry = (entry: DraftEntry | undefined): FieldText | null => {
  if (entry === undefined) {
    return null
  }
  if (entry._tag === 'Text') {
    return entry.text
  }
  return entry._tag === 'Closed' ? { field: entry.closed.field, text: entry.closed.text } : null
}

const sameFieldTextOrEntry = (left: DraftEntry | undefined, right: DraftEntry | undefined): boolean => {
  if (left === undefined || right === undefined) {
    return left === right
  }
  const leftText = fieldTextOfEntry(left)
  const rightText = fieldTextOfEntry(right)
  if (leftText === null || rightText === null) {
    return isSame(left, right)
  }
  return reviewFieldKey(leftText.field) === reviewFieldKey(rightText.field) && leftText.text === rightText.text
}

export const shownDraftsAfterKeeping = (
  shown: ReviewDrafts,
  change: ReviewDraftsChange,
  running: ReadonlyArray<PullRequestReviewWrite>,
  refused: ReadonlyArray<PullRequestReviewWrite>,
): ReviewDrafts => {
  const { before, after, keys } = changedKeys(change)
  const entries = new Map(entriesOf(shown))
  const comparable = entriesOf(draftsWorthKeeping(shown))
  const keptMatchers = [
    ...running.flatMap(write => {
      const key = `unanswered:${writeTaskKey(write)}`
      return isSame(entries.get(key), { _tag: 'Unanswered', write }) && isSame(entries.get(key), before.get(key)) && after.get(key) === undefined
        ? [matchesWrite(write)]
        : []
    }),
    ...refused.flatMap(write => {
      const key = `unanswered:${writeTaskKey(write)}`
      return isSame(before.get(key), { _tag: 'Unanswered', write }) && after.get(key) === undefined ? [matchesWrite(write)] : []
    }),
  ]
  const heldByKeptWrite = (entry: DraftEntry): boolean =>
    entry._tag === 'Text'
      ? keptMatchers.some(matcher => matcher.text(entry.text))
      : entry._tag === 'Closed'
        ? keptMatchers.some(matcher => matcher.text({ field: entry.closed.field, text: entry.closed.text }))
        : entry._tag === 'Comment' && keptMatchers.some(matcher => matcher.comment(entry.comment))
  for (const key of keys) {
    const now = after.get(key)
    if (sameFieldTextOrEntry(comparable.get(key), before.get(key))) {
      if (now === undefined) {
        const held = entries.get(key)
        if (held === undefined || !heldByKeptWrite(held)) {
          entries.delete(key)
        }
      } else {
        entries.set(key, now)
      }
    }
  }
  return draftsOf(entries)
}

export const shownDraftsAfter = (shown: ReviewDrafts, change: ReviewDraftsChange): ReviewDrafts => shownDraftsAfterKeeping(shown, change, [], [])
