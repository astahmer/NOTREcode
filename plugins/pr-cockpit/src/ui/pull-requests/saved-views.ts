import { Match, Schema } from 'effect'
import { PullRequestListParams, pullRequestListArgsKey, pullRequestListArgsOf } from './pull-request-list-params.ts'

export const SavedView = Schema.Struct({ id: Schema.String, name: Schema.String, params: PullRequestListParams })
export type SavedView = typeof SavedView.Type

export const SAVED_VIEW_NAME_MAX_LENGTH = 80

const sameViewSettings = (left: PullRequestListParams, right: PullRequestListParams): boolean =>
  left.sort === right.sort && pullRequestListArgsKey(pullRequestListArgsOf(left)) === pullRequestListArgsKey(pullRequestListArgsOf(right))

export interface SelectedView {
  readonly view: SavedView
  readonly modified: boolean
}

// oxlint-disable-next-line antislop/no-export-bag -- the saved views model: the list panel, its message schema, view and menu and the saved views tests share names, selection, validation and change helpers
export const selectedViewOf = (views: ReadonlyArray<SavedView>, pickedId: string | null, params: PullRequestListParams): SelectedView | null => {
  const view = views.find(each => each.id === pickedId) ?? views.find(each => sameViewSettings(each.params, params))
  return view === undefined ? null : { view, modified: !sameViewSettings(view.params, params) }
}

export const viewNameProblem = (views: ReadonlyArray<SavedView>, name: string, renamedId: string | null): string | null => {
  const wanted = name.trim()
  if (wanted === '') {
    return 'Enter a name for this view.'
  }
  if (wanted.length > SAVED_VIEW_NAME_MAX_LENGTH) {
    return `A view name has at most ${SAVED_VIEW_NAME_MAX_LENGTH} characters.`
  }
  return views.some(view => view.id !== renamedId && view.name.trim().toLowerCase() === wanted.toLowerCase()) ? 'A view with this name already exists.' : null
}

export const suggestedViewName = (params: PullRequestListParams): string => (params.involvement === 'reviewing' ? 'PRs Requesting My Review' : '')

export const SavedViewsChange = Schema.Union([
  Schema.TaggedStruct('Add', SavedView.fields),
  Schema.TaggedStruct('Update', { id: Schema.String, params: PullRequestListParams }),
  Schema.TaggedStruct('Rename', { id: Schema.String, name: Schema.String }),
  Schema.TaggedStruct('Delete', { id: Schema.String }),
])
export type SavedViewsChange = typeof SavedViewsChange.Type

export const SavedViewsOutcome = Schema.Union([
  Schema.TaggedStruct('Changed', { views: Schema.Array(SavedView) }),
  Schema.TaggedStruct('NameRefused', { views: Schema.Array(SavedView) }),
  Schema.TaggedStruct('ViewMissing', { views: Schema.Array(SavedView) }),
])
export type SavedViewsOutcome = typeof SavedViewsOutcome.Type

export const changeViews = (storedViews: ReadonlyArray<SavedView>, change: SavedViewsChange): SavedViewsOutcome =>
  Match.valueTags(change, {
    Add: (added): SavedViewsOutcome =>
      viewNameProblem(storedViews, added.name, null) === null
        ? { _tag: 'Changed', views: [...storedViews, { id: added.id, name: added.name.trim(), params: added.params }] }
        : { _tag: 'NameRefused', views: storedViews },
    Update: (updated): SavedViewsOutcome =>
      storedViews.some(view => view.id === updated.id)
        ? { _tag: 'Changed', views: storedViews.map(view => (view.id === updated.id ? { ...view, params: updated.params } : view)) }
        : { _tag: 'ViewMissing', views: storedViews },
    Rename: (renamed): SavedViewsOutcome => {
      if (!storedViews.some(view => view.id === renamed.id)) {
        return { _tag: 'ViewMissing', views: storedViews }
      }
      return viewNameProblem(storedViews, renamed.name, renamed.id) === null
        ? { _tag: 'Changed', views: storedViews.map(view => (view.id === renamed.id ? { ...view, name: renamed.name.trim() } : view)) }
        : { _tag: 'NameRefused', views: storedViews }
    },
    Delete: (deleted): SavedViewsOutcome => ({ _tag: 'Changed', views: storedViews.filter(view => view.id !== deleted.id) }),
  })
