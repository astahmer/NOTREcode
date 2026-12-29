import { Match, Schema } from 'effect'
import type { PullRequestListParams } from './pull-request-list-params.ts'
import { SavedView, suggestedViewName } from './saved-views.ts'
import type { SavedViewsChange, SavedViewsOutcome } from './saved-views.ts'
import type { StoredSavedViews } from './saved-views-storage.ts'

export const ViewNameDialogState = Schema.Struct({
  renamedId: Schema.NullOr(Schema.String),
  name: Schema.String,
  touched: Schema.Boolean,
  notice: Schema.NullOr(Schema.String),
})
export type ViewNameDialogState = typeof ViewNameDialogState.Type

export const SavedViewsState = Schema.Struct({
  views: Schema.Array(SavedView),
  setAsideAs: Schema.NullOr(Schema.String),
  pickedId: Schema.NullOr(Schema.String),
  menuOpen: Schema.Boolean,
  menuProblem: Schema.NullOr(Schema.String),
  nameDialog: Schema.NullOr(ViewNameDialogState),
})
export type SavedViewsState = typeof SavedViewsState.Type

export const noSavedViews: SavedViewsState = { views: [], setAsideAs: null, pickedId: null, menuOpen: false, menuProblem: null, nameDialog: null }

const REFUSED = 'This browser refused to keep the change: its storage is full or blocked.'
const REMOVED = 'This view was removed in another window. Save it as a new view with the current settings.'

// oxlint-disable-next-line antislop/no-export-bag -- the saved views state seam: the list panel, list view, saved views menu and name dialog share its state schemas, initial value and opened, read, changed and refused helpers
export const openedNameDialogToSave = (state: SavedViewsState, params: PullRequestListParams): SavedViewsState => ({
  ...state,
  menuOpen: false,
  nameDialog: { renamedId: null, name: suggestedViewName(params), touched: false, notice: null },
})

export const openedNameDialogToRename = (state: SavedViewsState, view: SavedView): SavedViewsState => ({
  ...state,
  menuOpen: false,
  nameDialog: { renamedId: view.id, name: view.name, touched: false, notice: null },
})

const savingAsNewWhenRenamedViewIsGone = (state: SavedViewsState): SavedViewsState => {
  const { nameDialog, views } = state
  return nameDialog === null || nameDialog.renamedId === null || views.some(view => view.id === nameDialog.renamedId)
    ? state
    : { ...state, nameDialog: { ...nameDialog, renamedId: null, notice: REMOVED } }
}

export const savedViewsRead = (state: SavedViewsState, stored: StoredSavedViews): SavedViewsState =>
  savingAsNewWhenRenamedViewIsGone({ ...state, views: stored.views, setAsideAs: stored.setAsideAs ?? state.setAsideAs })

export const savedViewsChanged = (state: SavedViewsState, change: SavedViewsChange, outcome: SavedViewsOutcome): SavedViewsState => {
  const read = { ...state, views: outcome.views }
  return Match.valueTags(outcome, {
    Changed: () => ({
      ...read,
      pickedId: change._tag === 'Delete' ? null : change.id,
      menuOpen: false,
      menuProblem: null,
      nameDialog: null,
    }),
    NameRefused: () => savingAsNewWhenRenamedViewIsGone(read),
    ViewMissing: () => {
      const missing = state.views.find(view => view.id === change.id)
      return {
        ...read,
        menuOpen: false,
        nameDialog: { renamedId: null, name: state.nameDialog?.name ?? missing?.name ?? '', touched: true, notice: REMOVED },
      }
    },
  })
}

export const savedViewsRefused = (state: SavedViewsState): SavedViewsState =>
  state.nameDialog === null ? { ...state, menuProblem: REFUSED } : { ...state, nameDialog: { ...state.nameDialog, notice: REFUSED } }
