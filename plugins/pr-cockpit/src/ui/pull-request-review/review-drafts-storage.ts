import { Effect, Option, Schema } from 'effect'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { readOrSetAside, storageChanges, withBrowserStorage } from '../browser-storage/browser-storage.ts'
import type { StoredValue } from '../browser-storage/browser-storage.ts'
import { ReviewDrafts, ReviewDraftsChange } from './pull-request-review-message.ts'
import { changesNothing, draftsWorthKeeping, noReviewDrafts, storedDraftsAfter } from './review-drafts-change.ts'

const StoredDrafts = Schema.fromJsonString(ReviewDrafts)
const decodeStoredDrafts = Schema.decodeUnknownOption(StoredDrafts)
const encodeStoredDrafts = Schema.encodeSync(StoredDrafts)

// oxlint-disable-next-line antislop/no-export-bag -- the review drafts storage seam: the detail panel persists and keeps drafts from browser storage, and the review tests read and write the same key and change helpers
export const reviewDraftsStorageKey = (target: PullRequestTarget): string => `pr-cockpit:review-drafts:v1:${pullRequestTargetKey(target)}`

export class ReviewDraftsStorageRefused extends Schema.TaggedError<ReviewDraftsStorageRefused, { readonly brand: unique symbol }>()(
  'ReviewDraftsStorageRefused',
  {
    hint: Schema.String.pipe(
      Schema.withConstructorDefault(
        Effect.succeed('Allow this page to store data in the browser, or open it in a normal window rather than private mode, then retry.'),
      ),
    ),
  },
) {}

const withStorage = <A>(access: (storage: Storage) => A): Effect.Effect<A, ReviewDraftsStorageRefused> =>
  withBrowserStorage(access).pipe(Effect.mapError(() => new ReviewDraftsStorageRefused()))

const storedDrafts = (storage: Storage, key: string): StoredValue<ReviewDrafts> => readOrSetAside(storage, key, decodeStoredDrafts, noReviewDrafts)

export const readReviewDrafts = (
  target: PullRequestTarget,
): Effect.Effect<{ readonly drafts: ReviewDrafts; readonly setAsideAs: string | null }, ReviewDraftsStorageRefused> =>
  withStorage(storage => {
    const { value: drafts, setAsideAs } = storedDrafts(storage, reviewDraftsStorageKey(target))
    return { drafts, setAsideAs }
  })

const DRAFTS_CHANGED_EVENT = 'pr-cockpit:review-drafts-changed'

export interface KeptReviewDrafts {
  readonly change: ReviewDraftsChange
  readonly setAsideAs: string | null
}

export const keepReviewDrafts = (target: PullRequestTarget, change: ReviewDraftsChange): Effect.Effect<KeptReviewDrafts, ReviewDraftsStorageRefused> => {
  const kept: ReviewDraftsChange = { before: draftsWorthKeeping(change.before), after: draftsWorthKeeping(change.after) }
  if (changesNothing(kept)) {
    return Effect.succeed({ change: kept, setAsideAs: null })
  }
  const key = reviewDraftsStorageKey(target)
  return withStorage(storage => {
    const stored = storedDrafts(storage, key)
    const drafts = storedDraftsAfter(stored.value, kept)
    if (drafts.comments.length === 0 && drafts.texts.length === 0 && drafts.closedTexts.length === 0 && drafts.unanswered.length === 0) {
      storage.removeItem(key)
    } else {
      storage.setItem(key, encodeStoredDrafts(drafts))
    }
    return { change: kept, setAsideAs: stored.setAsideAs }
  }).pipe(Effect.tap(() => Effect.sync(() => globalThis.window.dispatchEvent(new CustomEvent(DRAFTS_CHANGED_EVENT, { detail: { key, change: kept } })))))
}

const isDraftsChanged = Schema.is(Schema.Struct({ key: Schema.String, change: ReviewDraftsChange }))

const changeInThisPage = (event: Event, key: string): ReviewDraftsChange | null => {
  const detail: unknown = 'detail' in event ? event.detail : null
  return isDraftsChanged(detail) && detail.key === key ? detail.change : null
}

const draftsInEvent = (stored: string | null): ReviewDrafts | null => (stored === null ? noReviewDrafts : Option.getOrNull(decodeStoredDrafts(stored)))

const changeInAnotherWindow = (event: StorageEvent, key: string): ReviewDraftsChange | null => {
  if (event.key !== key) {
    return null
  }
  const before = draftsInEvent(event.oldValue)
  const after = draftsInEvent(event.newValue)
  return before === null || after === null ? null : { before, after }
}

export const reviewDraftsChanges = (target: PullRequestTarget) => {
  const key = reviewDraftsStorageKey(target)
  return storageChanges<ReviewDraftsChange>({
    pageEvent: DRAFTS_CHANGED_EVENT,
    inThisPage: event => changeInThisPage(event, key),
    inAnotherWindow: event => changeInAnotherWindow(event, key),
  })
}
