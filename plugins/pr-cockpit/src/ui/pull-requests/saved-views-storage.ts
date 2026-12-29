import { Effect, Option, Record, Result, Schema, Stream } from 'effect'
import { readOrSetAside, storageChanges, withBrowserStorage } from '../browser-storage/browser-storage.ts'
import type { BrowserStorageRefused } from '../browser-storage/browser-storage.ts'
import { readPullRequestListParams, writePullRequestListParams } from './pull-request-list-params.ts'
import { changeViews, SavedView } from './saved-views.ts'
import type { SavedViewsChange, SavedViewsOutcome } from './saved-views.ts'

export const SAVED_VIEWS_STORAGE_KEY = 'pr-cockpit:pull-request-views:v1'

const SAVED_VIEWS_CHANGED_EVENT = 'pr-cockpit:pull-request-views-changed'

const decodeStoredViews = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ views: Schema.Array(Schema.Unknown) })))
const StoredParams = Schema.Record(Schema.String, Schema.Unknown)
const decodeStoredView = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String, name: Schema.String, params: StoredParams }))

interface KeptViews {
  readonly views: ReadonlyArray<SavedView>
  readonly preservedUnreadable: ReadonlyArray<unknown>
}

const readTextValuesOf = (values: typeof StoredParams.Type): Record.ReadonlyRecord<string, string> =>
  Record.filterMap(values, value => (typeof value === 'string' ? Result.succeed(value) : Result.failVoid))

const readStoredView = (entry: unknown): Option.Option<SavedView> =>
  Option.map(decodeStoredView(entry), view => ({ ...view, params: readPullRequestListParams(readTextValuesOf(view.params)) }))

const readKeptViews = (stored: string): Option.Option<KeptViews> =>
  Option.map(decodeStoredViews(stored), ({ views }) => ({
    views: views.flatMap(entry => Option.toArray(readStoredView(entry))),
    preservedUnreadable: views.filter(entry => Option.isNone(readStoredView(entry))),
  }))

const writeKeptViews = ({ views, preservedUnreadable }: KeptViews): string =>
  JSON.stringify({ views: [...views.map(({ id, name, params }) => ({ id, name, params: writePullRequestListParams(params) })), ...preservedUnreadable] })

const keptViews = (storage: Storage) => readOrSetAside<KeptViews>(storage, SAVED_VIEWS_STORAGE_KEY, readKeptViews, { views: [], preservedUnreadable: [] })

export const StoredSavedViews = Schema.Struct({
  views: Schema.Array(SavedView),
  setAsideAs: Schema.NullOr(Schema.String),
})
export type StoredSavedViews = typeof StoredSavedViews.Type

export const readSavedViews: Effect.Effect<StoredSavedViews, BrowserStorageRefused> = withBrowserStorage(storage => {
  const { value, setAsideAs } = keptViews(storage)
  return { views: value.views, setAsideAs }
})

export const changeSavedViews = (change: SavedViewsChange): Effect.Effect<SavedViewsOutcome, BrowserStorageRefused> =>
  withBrowserStorage(storage => {
    const kept = keptViews(storage).value
    const outcome = changeViews(kept.views, change)
    if (outcome._tag === 'Changed') {
      storage.setItem(SAVED_VIEWS_STORAGE_KEY, writeKeptViews({ views: outcome.views, preservedUnreadable: kept.preservedUnreadable }))
    }
    return outcome
  }).pipe(Effect.tap(() => Effect.sync(() => globalThis.window.dispatchEvent(new Event(SAVED_VIEWS_CHANGED_EVENT)))))

export const savedViewsChanges = storageChanges<true>({
  pageEvent: SAVED_VIEWS_CHANGED_EVENT,
  inThisPage: () => true,
  // No key: the whole storage was cleared.
  inAnotherWindow: event => (event.key === SAVED_VIEWS_STORAGE_KEY || event.key === null ? true : null),
}).pipe(
  Stream.mapEffect(() => Effect.option(readSavedViews)),
  Stream.map(Option.getOrNull),
  Stream.filter(stored => stored !== null),
)

/** `crypto.randomUUID` is missing from a page served over plain HTTP. */
export const newSavedViewId = (): string => [...globalThis.crypto.getRandomValues(new Uint32Array(3))].map(part => part.toString(36)).join('-')
