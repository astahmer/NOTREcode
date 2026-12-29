import { Match, Schema } from 'effect'
import { setMarkdownTaskChecked } from '../../domain/markdown-task-edits.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { ReviewField, ReviewMessage } from '../pull-request-review/pull-request-review-message.ts'
import {
  caretAfterTextEdit,
  noWritingState,
  resetWritingField,
  withWritingMode,
  withoutWritingField,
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
  writingModeOf,
  WritingState,
} from '../pull-request-review/writing-state.ts'
import type { WritingAsk, WritingFieldState, WritingMode } from '../pull-request-review/writing-state.ts'
import { descriptionWriteAnswerOf } from './description-edit-message.ts'
import type { DescriptionMessage } from './description-edit-message.ts'

const DESCRIPTION_FIELD_PREFIX = 'description:'

// oxlint-disable-next-line antislop/no-export-bag -- the description edit state seam: its view, detail panel and the description edit tests share the state schemas, writing hooks, transitions and review message routing
export const descriptionFieldKey = (key: string): string => `${DESCRIPTION_FIELD_PREFIX}${key}`

export const descriptionFieldOf = (key: string): ReviewField => ({ _tag: 'Description', key })

const descriptionKeyOfFieldKey = (fieldKey: string): string | null =>
  fieldKey.startsWith(DESCRIPTION_FIELD_PREFIX) ? fieldKey.slice(DESCRIPTION_FIELD_PREFIX.length) : null

const noDescriptionKey = (): null => null

export const descriptionKeyOfReviewMessage = (message: ReviewMessage): string | null =>
  Match.value(message).pipe(
    Match.tag(
      'TypedText',
      'SelectedWritingMode',
      'MovedWritingTab',
      'WritingFocused',
      'WritingComposed',
      'OpenedField',
      'ClosedField',
      'DiscardedFieldText',
      'SubmittedField',
      message => (message.field._tag === 'Description' ? message.field.key : null),
    ),
    Match.tag(
      'WritingBlurred',
      'WritingCaretMoved',
      'WritingCaretProbed',
      'WritingCompletionReady',
      'WritingCompletionFound',
      'WritingCompletionMoved',
      'WritingCompletionDismissed',
      'WritingCompletionActivated',
      'WritingCompletionPointer',
      'WritingCompletionHovered',
      'WritingCompletionChosen',
      'CompletedWritingInsertion',
      message => descriptionKeyOfFieldKey(message.fieldKey),
    ),
    Match.tag(
      'WritingCompletionKeptFocus',
      'StretchedLines',
      'StartedLineDrag',
      'MovedLineDrag',
      'ReleasedLineDrag',
      'CancelledLineDrag',
      'ToggledChooseLines',
      'CancelledChooseLines',
      'RemovedKeptComment',
      'ClickedDiscardKeptComments',
      'ConfirmedDiscardKeptComments',
      'CancelledDiscardKeptComments',
      'DiscardQuestionSettled',
      'ToggledThread',
      'ToggledReactionPicker',
      'PickedReaction',
      'ClickedSetThreadResolved',
      'ClickedMoreThreadComments',
      'OpenedDialog',
      'ClosedDialog',
      'ToggledAllReviewersShown',
      'ClickedSeeChanges',
      'ClickedReviewOtherCommit',
      'PickedVerdict',
      'TypedReviewerSearch',
      'ClickedSetReviewerRequested',
      'ClickedLoadNewCommits',
      'ClickedQuickApproval',
      'CancelledQuickApproval',
      'QuickApprovalCanConfirm',
      'QuickApprovalExpired',
      'ClickedGoToComment',
      'ClickedCloseReopen',
      'SettledCloseReopen',
      'AbandonedCloseReopen',
      'ToldWhetherSent',
      'RestoredDrafts',
      'SucceededKeepDrafts',
      'FailedKeepDrafts',
      'ChangedKeptDrafts',
      'SucceededWriteReview',
      'FailedWriteReview',
      'SucceededReadThreadComments',
      'FailedReadThreadComments',
      'SucceededFindReviewers',
      'FailedFindReviewers',
      'CompletedFocusField',
      'CompletedFocusAfterDiscard',
      noDescriptionKey,
    ),
    Match.exhaustive,
  )

export const DescriptionEditor = Schema.Struct({
  body: Schema.String,
  expectedBody: Schema.String,
  failure: Schema.NullOr(Schema.String),
  changedCurrent: Schema.NullOr(Schema.String),
})
export type DescriptionEditor = typeof DescriptionEditor.Type

export const DescriptionDraft = Schema.Struct({
  acceptedAtReadSeq: Schema.NullOr(Schema.Int),
  body: Schema.String,
})
export type DescriptionDraft = typeof DescriptionDraft.Type

const DescriptionAccepted = Schema.Struct({
  body: Schema.String,
  atReadSeq: Schema.Int,
})
type DescriptionAccepted = typeof DescriptionAccepted.Type

const DescriptionHost = Schema.Struct({
  body: Schema.String,
  readSeq: Schema.Int,
})
type DescriptionHost = typeof DescriptionHost.Type

const DescriptionWrite = Schema.Struct({
  id: Schema.Int,
  kind: Schema.Literals(['Tick', 'Save']),
  body: Schema.String,
  expectedBody: Schema.String,
  followsFailure: Schema.optionalKey(Schema.String),
  waitingOn: Schema.optionalKey(Schema.Int),
})
type DescriptionWrite = typeof DescriptionWrite.Type

export const DescriptionNotice = Schema.TaggedUnion({
  ChangedOnForge: {},
  Failed: { message: Schema.String },
})
export type DescriptionNotice = typeof DescriptionNotice.Type

export const DescriptionEditEntry = Schema.Struct({
  nextWriteId: Schema.Int,
  editor: Schema.NullOr(DescriptionEditor),
  draft: Schema.NullOr(DescriptionDraft),
  accepted: Schema.NullOr(DescriptionAccepted),
  host: Schema.NullOr(DescriptionHost),
  writes: Schema.Array(DescriptionWrite),
  notice: Schema.NullOr(DescriptionNotice),
  writing: WritingState,
  writingRequestId: Schema.Int,
})
export type DescriptionEditEntry = typeof DescriptionEditEntry.Type

export const DescriptionEditState = Schema.Struct({
  entries: Schema.Record(Schema.String, DescriptionEditEntry),
})
export type DescriptionEditState = typeof DescriptionEditState.Type

const initialDescriptionEntry: DescriptionEditEntry = {
  nextWriteId: 1,
  editor: null,
  draft: null,
  accepted: null,
  host: null,
  writes: [],
  notice: null,
  writing: noWritingState,
  writingRequestId: 1,
}

export const initialDescriptionEditState: DescriptionEditState = { entries: {} }

export interface DescriptionStep {
  readonly state: DescriptionEditState
  readonly start: DescriptionWrite | null
}

export interface DescriptionWritingStep {
  readonly state: DescriptionEditState
  readonly start: DescriptionWrite | null
  readonly asks: ReadonlyArray<WritingAsk>
  readonly focus: 'field' | { readonly tab: WritingMode } | null
}

const step = (state: DescriptionEditState, start: DescriptionWrite | null = null): DescriptionStep => ({ state, start })

const writingStep = (
  state: DescriptionEditState,
  options: {
    readonly start?: DescriptionWrite | null
    readonly asks?: ReadonlyArray<WritingAsk>
    readonly focus?: 'field' | { readonly tab: WritingMode } | null
  } = {},
): DescriptionWritingStep => ({
  state,
  start: options.start ?? null,
  asks: options.asks ?? [],
  focus: options.focus ?? null,
})

export const textareaTextOf = (text: string): string => text.replaceAll(/\r\n?/gu, '\n')

export const descriptionEntryOf = (state: DescriptionEditState, key: string): DescriptionEditEntry => state.entries[key] ?? initialDescriptionEntry

const changeEntry = (state: DescriptionEditState, key: string, next: DescriptionEditEntry): DescriptionEditState => {
  if (state.entries[key] === undefined && next === initialDescriptionEntry) {
    return state
  }
  const current = state.entries[key]
  if (current !== undefined && current === next) {
    return state
  }
  return { ...state, entries: { ...state.entries, [key]: next } }
}

export const descriptionEditorOf = (state: DescriptionEditState, key: string): DescriptionEditor | null => state.entries[key]?.editor ?? null

export const descriptionDraftOf = (state: DescriptionEditState, key: string): DescriptionDraft | null => state.entries[key]?.draft ?? null

export const descriptionBodyOf = (detailBody: string, state: DescriptionEditState, key: string): string => descriptionDraftOf(state, key)?.body ?? detailBody

const hasPendingSave = (entry: DescriptionEditEntry): boolean => entry.writes.some(write => write.kind === 'Save')

const hostBaseOf = (entry: DescriptionEditEntry, fallback: string): string => {
  if (entry.host !== null && (entry.accepted === null || entry.host.readSeq > entry.accepted.atReadSeq)) {
    return entry.host.body
  }
  if (entry.accepted !== null) {
    return entry.accepted.body
  }
  return fallback
}

/** The text known to be on the forge for this pull request, ignoring an unsent draft or pending write. */
export const descriptionHostBodyOf = (detailBody: string, state: DescriptionEditState, key: string): string => {
  const entry = state.entries[key]
  return entry === undefined ? detailBody : hostBaseOf(entry, detailBody)
}

/** Whether a Save is in flight for this pull request; a tick in flight does not make the editor read-only. */
export const descriptionSavingOf = (state: DescriptionEditState, key: string): boolean => {
  const entry = state.entries[key]
  return entry !== undefined && hasPendingSave(entry)
}

export const descriptionWaitingOf = (state: DescriptionEditState, key: string): boolean => (state.entries[key]?.writes.length ?? 0) > 0

export const descriptionNoticeOf = (state: DescriptionEditState, key: string): DescriptionNotice | null => state.entries[key]?.notice ?? null

export const descriptionWritingOf = (state: DescriptionEditState, key: string): WritingFieldState =>
  writingFieldOf(descriptionEntryOf(state, key).writing, descriptionFieldKey(key))

export const descriptionWritingModeOf = (state: DescriptionEditState, key: string): WritingMode =>
  writingModeOf(descriptionEntryOf(state, key).writing, descriptionFieldKey(key))

export const openDescriptionEditor = (state: DescriptionEditState, key: string, body: string, expectedBody: string = body): DescriptionEditState => {
  const entry = descriptionEntryOf(state, key)
  if (entry.editor !== null) {
    return state
  }
  return changeEntry(state, key, {
    ...entry,
    editor: { body, expectedBody, failure: null, changedCurrent: null },
    notice: null,
    writing: withoutWritingField(entry.writing, descriptionFieldKey(key)),
  })
}

export const cancelDescriptionEdit = (state: DescriptionEditState, key: string): DescriptionEditState => {
  const entry = state.entries[key]
  if (entry === undefined || entry.editor === null || hasPendingSave(entry)) {
    return state
  }
  const fieldKey = descriptionFieldKey(key)
  return changeEntry(state, key, {
    ...entry,
    editor: null,
    writing: withoutWritingField(entry.writing, fieldKey),
  })
}

export const submitDescriptionEdit = (state: DescriptionEditState, key: string): DescriptionStep => {
  const entry = descriptionEntryOf(state, key)
  const editor = entry.editor
  if (editor === null || entry.writes.length > 0) {
    return step(state)
  }
  const fieldKey = descriptionFieldKey(key)
  if (textareaTextOf(editor.body) === textareaTextOf(editor.expectedBody)) {
    return step(
      changeEntry(state, key, {
        ...entry,
        editor: null,
        writing: withoutWritingField(entry.writing, fieldKey),
      }),
    )
  }
  const id = entry.nextWriteId
  const write: DescriptionWrite = { id, kind: 'Save', body: editor.body, expectedBody: editor.expectedBody }
  return step(
    changeEntry(state, key, {
      ...entry,
      nextWriteId: id + 1,
      editor: { ...editor, failure: null },
      draft: { acceptedAtReadSeq: null, body: editor.body },
      writes: [write],
      notice: null,
      writing: resetWritingField(entry.writing, fieldKey),
    }),
    write,
  )
}

export const clickedDescriptionTask = (
  state: DescriptionEditState,
  key: string,
  detailBody: string,
  mayEdit: boolean,
  markerOffset: number,
  checked: boolean,
): DescriptionStep => {
  if (!mayEdit) {
    return step(state)
  }
  const entry = descriptionEntryOf(state, key)
  if (entry.editor !== null) {
    return step(state)
  }
  const before = descriptionBodyOf(detailBody, state, key)
  const body = setMarkdownTaskChecked(before, markerOffset, checked)
  if (body === before) {
    return step(state)
  }
  const id = entry.nextWriteId
  const write: DescriptionWrite = { id, kind: 'Tick', body, expectedBody: before }
  return step(
    changeEntry(state, key, {
      ...entry,
      nextWriteId: id + 1,
      draft: { acceptedAtReadSeq: null, body },
      writes: [...entry.writes, write],
      notice: null,
    }),
    write,
  )
}

export const descriptionAfterDetailRead = (state: DescriptionEditState, key: string, detailReadSeq: number, body: string): DescriptionEditState => {
  const entry = state.entries[key]
  if (entry === undefined) {
    return state
  }
  const freshRead = entry.accepted === null || detailReadSeq > entry.accepted.atReadSeq
  const withHost = freshRead ? { ...entry, host: { body, readSeq: detailReadSeq } } : entry
  if (withHost.writes.length > 0) {
    return withHost === entry ? state : changeEntry(state, key, withHost)
  }
  if (withHost.draft === null) {
    return withHost === entry ? state : changeEntry(state, key, withHost)
  }
  const acceptedAt = withHost.draft.acceptedAtReadSeq
  if (acceptedAt !== null && detailReadSeq <= acceptedAt) {
    return withHost === entry ? state : changeEntry(state, key, withHost)
  }
  return changeEntry(state, key, { ...withHost, draft: null, accepted: null })
}

const clearFollowsFailure = (write: DescriptionWrite): DescriptionWrite => {
  if (write.followsFailure === undefined) {
    return write
  }
  const { followsFailure: _followsFailure, ...rest } = write
  return rest
}

const clearWaitingOn = (write: DescriptionWrite): DescriptionWrite => {
  if (write.waitingOn === undefined) {
    return write
  }
  const { waitingOn: _waitingOn, ...rest } = write
  return rest
}

export const settleDescriptionEdit = (
  state: DescriptionEditState,
  message: Extract<DescriptionMessage, { readonly _tag: 'SucceededEdit' | 'FailedEdit' }>,
  detailReadSeq: number,
): DescriptionStep => {
  const key = pullRequestTargetKey(message.pullRequest)
  const entry = state.entries[key]
  if (entry === undefined) {
    return step(state)
  }
  const writeIndex = entry.writes.findIndex(each => each.id === message.writeId)
  const write = writeIndex < 0 ? undefined : entry.writes[writeIndex]
  if (write === undefined) {
    return step(state)
  }
  const answer = descriptionWriteAnswerOf(message)
  const remaining = entry.writes.filter(each => each.id !== message.writeId)
  const fieldKey = descriptionFieldKey(key)
  const failureShown = entry.notice?._tag === 'Failed' || (entry.editor !== null && entry.editor.failure !== null)

  if (answer._tag === 'Done') {
    const recovered = write.followsFailure !== undefined
    let writesOut = recovered ? remaining.map(clearFollowsFailure) : remaining
    let retryWrite: DescriptionWrite | null = null
    const waitingIndex = writesOut.findIndex(each => each.waitingOn === write.id)
    if (waitingIndex >= 0) {
      const waiting = writesOut[waitingIndex]
      if (waiting !== undefined) {
        const retried = clearWaitingOn(waiting)
        retryWrite = retried
        writesOut = writesOut.map((each, index) => (index === waitingIndex ? retried : each))
      }
    }
    const acceptedAt = writesOut.length > 0 ? null : detailReadSeq
    const accepted = { body: write.body, atReadSeq: detailReadSeq }
    const notice = recovered ? (entry.notice?._tag === 'ChangedOnForge' ? entry.notice : null) : failureShown ? entry.notice : null
    if (write.kind === 'Save') {
      return step(
        changeEntry(state, key, {
          ...entry,
          editor: null,
          draft: { acceptedAtReadSeq: acceptedAt, body: write.body },
          accepted,
          writes: writesOut,
          notice,
          writing: withoutWritingField(entry.writing, fieldKey),
        }),
        retryWrite,
      )
    }
    const editor =
      entry.editor === null
        ? null
        : {
            ...entry.editor,
            expectedBody: write.body,
            ...(recovered ? { failure: null } : null),
          }
    const draftBody = writesOut.length > 0 ? (writesOut.at(-1)?.body ?? write.body) : write.body
    return step(
      changeEntry(state, key, {
        ...entry,
        editor,
        draft: { acceptedAtReadSeq: acceptedAt, body: draftBody },
        accepted,
        writes: writesOut,
        notice,
      }),
      retryWrite,
    )
  }

  if (answer._tag === 'ChangedOnForge') {
    const current = answer.current
    if (write.followsFailure !== undefined && current === write.followsFailure) {
      return step(changeEntry(state, key, { ...entry, writes: remaining }))
    }
    const earlier = writeIndex > 0 ? entry.writes[writeIndex - 1] : undefined
    if (earlier !== undefined && write.kind === 'Tick' && earlier.kind === 'Tick' && current === earlier.expectedBody && write.expectedBody === earlier.body) {
      const waiting: DescriptionWrite = { ...write, waitingOn: earlier.id }
      const writes = entry.writes.map(each => (each.id === write.id ? waiting : each))
      return step(changeEntry(state, key, { ...entry, writes }))
    }
    const shownCurrent = entry.notice?._tag === 'ChangedOnForge' || entry.editor?.changedCurrent === current
    if (shownCurrent && entry.draft?.body === current) {
      return step(changeEntry(state, key, { ...entry, writes: remaining }))
    }
    const acceptedAt = remaining.length > 0 ? null : detailReadSeq
    const editor = entry.editor === null ? null : { ...entry.editor, expectedBody: current, changedCurrent: current, failure: null }
    return step(
      changeEntry(state, key, {
        ...entry,
        editor,
        draft: { acceptedAtReadSeq: acceptedAt, body: current },
        accepted: { body: current, atReadSeq: detailReadSeq },
        writes: remaining,
        notice: editor === null ? { _tag: 'ChangedOnForge' } : null,
        writing: resetWritingField(entry.writing, fieldKey),
      }),
    )
  }

  const reason = answer.reason
  if (write.followsFailure !== undefined) {
    return step(changeEntry(state, key, { ...entry, writes: remaining }))
  }
  const afterFailure = new Set(entry.writes.slice(writeIndex + 1).map(each => each.id))
  const writesOut: Array<DescriptionWrite> = []
  for (const each of remaining) {
    if (!afterFailure.has(each.id)) {
      writesOut.push(each)
      continue
    }
    if (each.waitingOn === write.id) {
      continue
    }
    writesOut.push(each.followsFailure === undefined ? { ...each, followsFailure: write.expectedBody } : each)
  }
  const rollbackBody = hostBaseOf(entry, write.expectedBody)
  const editor =
    entry.editor === null
      ? null
      : write.kind === 'Save'
        ? { ...entry.editor, failure: reason }
        : { ...entry.editor, expectedBody: write.expectedBody, failure: reason }
  return step(
    changeEntry(state, key, {
      ...entry,
      editor,
      draft: { acceptedAtReadSeq: writesOut.length > 0 ? null : detailReadSeq, body: rollbackBody },
      accepted: { body: rollbackBody, atReadSeq: detailReadSeq },
      writes: writesOut,
      notice: editor === null ? { _tag: 'Failed', message: reason } : null,
      ...(write.kind === 'Save' ? { writing: resetWritingField(entry.writing, fieldKey) } : null),
    }),
  )
}

const writingWithAsks = (
  state: DescriptionEditState,
  key: string,
  entry: DescriptionEditEntry,
  writing: WritingState,
  asks: ReadonlyArray<WritingAsk>,
  start: DescriptionWrite | null = null,
): DescriptionWritingStep => {
  const wait = asks.find(ask => ask._tag === 'WaitWritingCompletion')
  const writingRequestId = wait === undefined ? entry.writingRequestId : Math.max(entry.writingRequestId, wait.request.id + 1)
  const next = { ...entry, writing, writingRequestId }
  return writingStep(changeEntry(state, key, next), { start, asks })
}

export const descriptionWritingMessage = (state: DescriptionEditState, key: string, message: ReviewMessage): DescriptionWritingStep => {
  const fieldKey = descriptionFieldKey(key)
  const entry = descriptionEntryOf(state, key)
  const editor = entry.editor
  const unchanged = writingStep(state)

  return Match.value(message).pipe(
    Match.tag('TypedText', message => {
      if (editor === null || hasPendingSave(entry)) {
        return unchanged
      }
      const previous = textareaTextOf(editor.body)
      const text = textareaTextOf(message.text)
      const caret = message.selectionStart ?? message.selectionEnd ?? caretAfterTextEdit(previous, text)
      const people = message.localPeople ?? writingFieldOf(entry.writing, fieldKey).localPeople
      const written = writingCaretMoved(entry.writing, fieldKey, {
        text,
        caret,
        people,
        requestId: entry.writingRequestId,
        ...(message.composing === undefined ? null : { composing: message.composing }),
        ...(message.selectionEnd === undefined || message.selectionEnd === null ? null : { selectionEnd: message.selectionEnd }),
      })
      return writingWithAsks(state, key, { ...entry, editor: { ...editor, body: text } }, written.writing, written.asks)
    }),
    Match.tag('SelectedWritingMode', message => {
      if (editor === null || hasPendingSave(entry)) {
        return unchanged
      }
      const writing = withWritingMode(entry.writing, fieldKey, message.mode)
      const next = writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing })
      return writingStep(next, { focus: message.mode === 'write' ? 'field' : null })
    }),
    Match.tag('MovedWritingTab', message => {
      if (editor === null || hasPendingSave(entry)) {
        return unchanged
      }
      const writing = withWritingMode(entry.writing, fieldKey, message.mode)
      const next = writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing })
      return writingStep(next, { focus: message.mode === 'write' ? 'field' : { tab: message.mode } })
    }),
    Match.tag('WritingFocused', () => {
      if (editor === null) {
        return unchanged
      }
      const writing = withWritingMode(entry.writing, fieldKey, 'write')
      return writingStep(writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing }))
    }),
    Match.tag('WritingBlurred', () => {
      const writing = writingCompletionBlurred(entry.writing, fieldKey)
      return writingStep(writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing }))
    }),
    Match.tag('WritingComposed', message => {
      if (editor === null || hasPendingSave(entry)) {
        return unchanged
      }
      const writing = resetWritingField(entry.writing, fieldKey)
      const next = changeEntry(state, key, { ...entry, editor: { ...editor, body: textareaTextOf(message.text) }, writing })
      return writingStep(next, { asks: [{ _tag: 'ReadWritingCaret', fieldKey, localPeople: [...message.localPeople] }] })
    }),
    Match.tag('WritingCaretMoved', message => {
      if (editor === null) {
        return unchanged
      }
      const written = writingCaretMoved(entry.writing, fieldKey, {
        text: textareaTextOf(editor.body),
        caret: message.caret,
        people: message.localPeople,
        requestId: entry.writingRequestId,
        ...(message.composing === undefined ? null : { composing: message.composing }),
        ...(message.selectionEnd === undefined ? null : { selectionEnd: message.selectionEnd }),
      })
      return writingWithAsks(state, key, entry, written.writing, written.asks)
    }),
    Match.tag('WritingCaretProbed', message => {
      const probed = writingCompletionProbed(entry.writing, fieldKey, message.localPeople)
      return writingStep(state, { asks: probed.asks })
    }),
    Match.tag('WritingCompletionReady', message => {
      const written = writingCompletionReady(entry.writing, fieldKey, message.request)
      return writingWithAsks(state, key, entry, written.writing, written.asks)
    }),
    Match.tag('WritingCompletionFound', message => {
      const written = writingCompletionAnswered(entry.writing, fieldKey, message.request, message.completion)
      return writingWithAsks(state, key, entry, written.writing, written.asks)
    }),
    Match.tag('WritingCompletionMoved', message => {
      const writing = writingCompletionMoved(entry.writing, fieldKey, message.delta)
      return writingStep(writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing }))
    }),
    Match.tag('WritingCompletionDismissed', () => {
      const writing = writingCompletionDismissed(entry.writing, fieldKey)
      return writingStep(writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing }))
    }),
    Match.tag('WritingCompletionActivated', message => {
      const writing = writingCompletionActivated(entry.writing, fieldKey, message.index)
      return writingStep(writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing }))
    }),
    Match.tag('WritingCompletionPointer', message => {
      const writing = writingCompletionPointerSeen(entry.writing, fieldKey, message.x, message.y)
      return writingStep(writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing }))
    }),
    Match.tag('WritingCompletionHovered', message => {
      const writing = writingCompletionHovered(entry.writing, fieldKey, message.index, message.x, message.y)
      return writingStep(writing === entry.writing ? state : changeEntry(state, key, { ...entry, writing }))
    }),
    Match.tag('WritingCompletionChosen', message => {
      if (editor === null || hasPendingSave(entry)) {
        return unchanged
      }
      const written = writingCompletionChosen(entry.writing, fieldKey, message.index, textareaTextOf(editor.body))
      return writingWithAsks(state, key, entry, written.writing, written.asks)
    }),
    Match.tag('SubmittedField', () => {
      const submitted = submitDescriptionEdit(state, key)
      return writingStep(submitted.state, { start: submitted.start })
    }),
    Match.tag('ClosedField', () => {
      if (editor === null || hasPendingSave(entry)) {
        return unchanged
      }
      const next = changeEntry(state, key, {
        ...entry,
        editor: null,
        writing: withoutWritingField(entry.writing, fieldKey),
      })
      return writingStep(next)
    }),
    Match.tag(
      'WritingCompletionKeptFocus',
      'CompletedWritingInsertion',
      'OpenedField',
      'DiscardedFieldText',
      'StretchedLines',
      'StartedLineDrag',
      'MovedLineDrag',
      'ReleasedLineDrag',
      'CancelledLineDrag',
      'ToggledChooseLines',
      'CancelledChooseLines',
      'RemovedKeptComment',
      'ClickedDiscardKeptComments',
      'ConfirmedDiscardKeptComments',
      'CancelledDiscardKeptComments',
      'DiscardQuestionSettled',
      'ToggledThread',
      'ToggledReactionPicker',
      'PickedReaction',
      'ClickedSetThreadResolved',
      'ClickedMoreThreadComments',
      'OpenedDialog',
      'ClosedDialog',
      'ToggledAllReviewersShown',
      'ClickedSeeChanges',
      'ClickedReviewOtherCommit',
      'PickedVerdict',
      'TypedReviewerSearch',
      'ClickedSetReviewerRequested',
      'ClickedLoadNewCommits',
      'ClickedQuickApproval',
      'CancelledQuickApproval',
      'QuickApprovalCanConfirm',
      'QuickApprovalExpired',
      'ClickedGoToComment',
      'ClickedCloseReopen',
      'SettledCloseReopen',
      'AbandonedCloseReopen',
      'ToldWhetherSent',
      'RestoredDrafts',
      'SucceededKeepDrafts',
      'FailedKeepDrafts',
      'ChangedKeptDrafts',
      'SucceededWriteReview',
      'FailedWriteReview',
      'SucceededReadThreadComments',
      'FailedReadThreadComments',
      'SucceededFindReviewers',
      'FailedFindReviewers',
      'CompletedFocusField',
      'CompletedFocusAfterDiscard',
      () => unchanged,
    ),
    Match.exhaustive,
  )
}
