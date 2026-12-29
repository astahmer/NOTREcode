import { UiSchema } from '@effect/ui'
import { Match, Schema } from 'effect'
import { PullRequestTextEditOutput } from '../../contracts/pull-request-text-edit-contract.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'

export const TITLE_SAVE_FAILED = 'The title could not be saved'
export const TITLE_SAVE_REFUSED = 'The host refused the new title.'
export const TITLE_CHANGED_WARNING = 'The title changed on GitHub since this edit began.'

const TitleEditProblem = Schema.TaggedUnion({
  Failed: { message: Schema.String, attempted: Schema.String },
  ChangedOnForge: { current: Schema.String, attempted: Schema.String },
})
type TitleEditProblem = typeof TitleEditProblem.Type

const TitleEditorState = Schema.Struct({
  draft: Schema.String,
  expectedTitle: Schema.String,
  problem: Schema.NullOr(TitleEditProblem),
})
type TitleEditorState = typeof TitleEditorState.Type

export const TitleSaveRequest = Schema.Struct({
  pullRequest: PullRequestTarget,
  saveId: Schema.Int,
  title: Schema.String,
  draft: Schema.String,
  expectedTitle: Schema.String,
})
export type TitleSaveRequest = typeof TitleSaveRequest.Type

const TitleSaving = Schema.Struct({
  saveId: Schema.Int,
  title: Schema.String,
  draft: Schema.String,
  expectedTitle: Schema.String,
})
type TitleSaving = typeof TitleSaving.Type

export const TitleEditState = Schema.Struct({
  editor: Schema.NullOr(TitleEditorState),
  saving: Schema.NullOr(TitleSaving),
  optimisticTitle: Schema.NullOr(Schema.String),
  acceptedAtReadSeq: Schema.NullOr(Schema.Int),
  nextSaveId: Schema.Int,
})
export type TitleEditState = typeof TitleEditState.Type

export const initialTitleEditState: TitleEditState = {
  editor: null,
  saving: null,
  optimisticTitle: null,
  acceptedAtReadSeq: null,
  nextSaveId: 0,
}

// oxlint-disable-next-line antislop/no-export-bag -- the title edit state seam: the detail panel, title editor and commands and the title edit tests share its state, messages, save evaluation and settlement helpers
export const resetTitleEditState = (state: TitleEditState): TitleEditState => ({
  ...initialTitleEditState,
  nextSaveId: state.nextSaveId,
})

export const TitleEditMessage = UiSchema.TaggedEnum({
  ClickedEdit: { title: Schema.String },
  TypedTitle: { text: Schema.String },
  ClickedCancel: {},
  ClickedSave: {},
  SucceededSave: { request: TitleSaveRequest, output: PullRequestTextEditOutput },
  FailedSave: { request: TitleSaveRequest, message: Schema.String },
  FocusSettled: {},
})
export type TitleEditMessage = typeof TitleEditMessage.Type

export const shownTitleOf = (state: TitleEditState, detailTitle: string): string => state.optimisticTitle ?? detailTitle

export const beginTitleEdit = (state: TitleEditState, title: string): TitleEditState => ({
  ...state,
  editor: { draft: title, expectedTitle: title, problem: null },
})

export const typeTitle = (state: TitleEditState, text: string): TitleEditState =>
  state.editor === null ? state : { ...state, editor: { ...state.editor, draft: text } }

export const cancelTitleEdit = (state: TitleEditState): TitleEditState => (state.editor === null ? state : { ...state, editor: null })

interface TitleSaveEvaluation {
  readonly state: TitleEditState
  readonly request: TitleSaveRequest | null
}

export const titleSaveOf = (state: TitleEditState, pullRequest: PullRequestTarget): TitleSaveEvaluation => {
  const editor = state.editor
  if (editor === null || state.saving !== null) {
    return { state, request: null }
  }
  const title = editor.draft.trim()
  if (title === '' || title === editor.expectedTitle) {
    return { state: { ...state, editor: null }, request: null }
  }
  const saveId = state.nextSaveId + 1
  return {
    state: {
      ...state,
      editor: null,
      saving: { saveId, title, draft: editor.draft, expectedTitle: editor.expectedTitle },
      optimisticTitle: title,
      acceptedAtReadSeq: null,
      nextSaveId: saveId,
    },
    request: { pullRequest, saveId, title, draft: editor.draft, expectedTitle: editor.expectedTitle },
  }
}

export const titleSaveFailureReasonOf = (output: Exclude<PullRequestTextEditOutput, { readonly _tag: 'Done' | 'ChangedOnForge' }>): string => {
  return Match.valueTags(output, {
    NotPermitted: output => {
      return output.message
    },
    Blocked: output => {
      return output.message
    },
    NotFound: output => {
      return output.message
    },
    UnsupportedHost: output => {
      return output.message
    },
    SignInRequired: output => {
      return `${output.message} ${output.hint}`
    },
    ForgeRequestFailed: output => {
      return `${output.forgeName} could not do it: ${output.message}`
    },
  })
}

export const titleSaveReasonTextOf = (message: string): string => (message.trim() === '' ? TITLE_SAVE_REFUSED : message)

type TitleSaveOutcome = 'saved' | 'changed' | 'failed' | 'stale'

export interface TitleSaveSettlement {
  readonly state: TitleEditState
  readonly outcome: TitleSaveOutcome
}

const staleSettlement = (state: TitleEditState): TitleSaveSettlement => ({ state, outcome: 'stale' })

const settledSaveState = (
  state: TitleEditState,
  saving: TitleSaving,
  editor: TitleEditorState | null,
  optimisticTitle: string | null,
  acceptedAtReadSeq: number | null,
): TitleEditState => ({
  ...state,
  editor,
  saving: null,
  optimisticTitle,
  acceptedAtReadSeq,
})

const reopenedEditor = (state: TitleEditState, request: TitleSaveRequest, expectedTitle: string, problem: TitleEditProblem): TitleEditorState =>
  state.editor === null ? { draft: request.draft, expectedTitle, problem } : { ...state.editor, expectedTitle, problem }

const failedSettlement = (
  state: TitleEditState,
  saving: TitleSaving,
  request: TitleSaveRequest,
  output: Exclude<PullRequestTextEditOutput, { readonly _tag: 'Done' | 'ChangedOnForge' }>,
): TitleSaveSettlement => ({
  state: settledSaveState(
    state,
    saving,
    reopenedEditor(state, request, request.expectedTitle, { _tag: 'Failed', message: titleSaveFailureReasonOf(output), attempted: request.draft }),
    null,
    null,
  ),
  outcome: 'failed',
})

export const settleTitleSaveOutput = (
  state: TitleEditState,
  request: TitleSaveRequest,
  output: PullRequestTextEditOutput,
  detailReadSeq: number,
): TitleSaveSettlement => {
  const saving = state.saving
  if (saving === null || saving.saveId !== request.saveId) {
    return staleSettlement(state)
  }
  return Match.value(output).pipe(
    Match.tag('Done', () => ({ state: settledSaveState(state, saving, state.editor, request.title, detailReadSeq), outcome: 'saved' }) as const),
    Match.tag(
      'ChangedOnForge',
      output =>
        ({
          state: settledSaveState(
            state,
            saving,
            reopenedEditor(state, request, output.current, { _tag: 'ChangedOnForge', current: output.current, attempted: request.draft }),
            null,
            null,
          ),
          outcome: 'changed',
        }) as const,
    ),
    Match.tag('NotPermitted', 'Blocked', 'SignInRequired', 'NotFound', 'UnsupportedHost', 'ForgeRequestFailed', output =>
      failedSettlement(state, saving, request, output),
    ),
    Match.exhaustive,
  )
}

export const settleTitleSaveFailure = (state: TitleEditState, request: TitleSaveRequest, message: string): TitleSaveSettlement => {
  const saving = state.saving
  if (saving === null || saving.saveId !== request.saveId) {
    return staleSettlement(state)
  }
  return {
    state: settledSaveState(
      state,
      saving,
      reopenedEditor(state, request, request.expectedTitle, { _tag: 'Failed', message, attempted: request.draft }),
      null,
      null,
    ),
    outcome: 'failed',
  }
}

export const titleEditAfterDetailRead = (state: TitleEditState, detailReadSeq: number): TitleEditState =>
  state.optimisticTitle !== null && state.acceptedAtReadSeq !== null && detailReadSeq > state.acceptedAtReadSeq
    ? { ...state, optimisticTitle: null, acceptedAtReadSeq: null }
    : state

export const titleTabOf = (number: number, title: string): string => `#${number} ${title}`
