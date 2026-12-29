import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { DescriptionMessage } from '../../../src/ui/pull-request-detail/description-edit-message.ts'
import {
  cancelDescriptionEdit,
  clickedDescriptionTask,
  descriptionAfterDetailRead,
  descriptionBodyOf,
  descriptionDraftOf,
  descriptionEditorOf,
  descriptionEntryOf,
  descriptionFieldKey,
  descriptionHostBodyOf,
  descriptionNoticeOf,
  descriptionWritingMessage,
  descriptionWritingModeOf,
  descriptionWritingOf,
  initialDescriptionEditState,
  openDescriptionEditor,
  settleDescriptionEdit,
  submitDescriptionEdit,
  textareaTextOf,
} from '../../../src/ui/pull-request-detail/description-edit-state.ts'
import type { DescriptionEditState } from '../../../src/ui/pull-request-detail/description-edit-state.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const key = pullRequestTargetKey(target)
const otherKey = pullRequestTargetKey(otherTarget)

const succeeded = (
  pullRequest: typeof target,
  write: { readonly id: number; readonly body: string; readonly expectedBody: string },
  output: Parameters<typeof DescriptionMessage.SucceededEdit>[0]['output'],
) =>
  DescriptionMessage.SucceededEdit({
    pullRequest,
    writeId: write.id,
    body: write.body,
    expectedBody: write.expectedBody,
    output,
  })

const failedAnswer = (pullRequest: typeof target, write: { readonly id: number; readonly body: string; readonly expectedBody: string }, message: string) =>
  DescriptionMessage.FailedEdit({
    pullRequest,
    writeId: write.id,
    body: write.body,
    expectedBody: write.expectedBody,
    message,
  })

const fieldOf = (pullRequestKey: string) => ({ _tag: 'Description' as const, key: pullRequestKey })

const typed = (state: DescriptionEditState, pullRequestKey: string, text: string): DescriptionEditState =>
  descriptionWritingMessage(state, pullRequestKey, ReviewMessage.TypedText({ field: fieldOf(pullRequestKey), text, localPeople: [], composing: false })).state

const edited = (state: DescriptionEditState, text: string): DescriptionEditState => {
  const next = typed(state, key, text)
  expect(descriptionEditorOf(next, key)?.body).toBe(text)
  return next
}

describe('description edit state', () => {
  it('keeps the exact original expected body across CRLF and does not count an untouched textarea as changed', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Line one\r\nLine two')
    const untouched = submitDescriptionEdit(opened, key)
    expect(untouched.start).toBeNull()
    expect(descriptionEditorOf(untouched.state, key)).toBeNull()

    const typedText = edited(opened, 'Line one\nLine two changed')
    const submitted = submitDescriptionEdit(typedText, key)
    expect(submitted.start).toEqual({
      id: 1,
      kind: 'Save',
      body: 'Line one\nLine two changed',
      expectedBody: 'Line one\r\nLine two',
    })
    expect(textareaTextOf('Line one\r\nLine two')).toBe('Line one\nLine two')
  })

  it('closes on success and shows the saved body until the first host read after the save', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Old')
    const typedText = edited(opened, 'New')
    const submitted = submitDescriptionEdit(typedText, key)
    const done = settleDescriptionEdit(submitted.state, succeeded(target, submitted.start!, { _tag: 'Done' }), 0)
    expect(descriptionEditorOf(done.state, key)).toBeNull()
    expect(descriptionBodyOf('Old', done.state, key)).toBe('New')

    const readDuringNothing = descriptionAfterDetailRead(done.state, key, 1, 'Host body')
    expect(descriptionBodyOf('Host body', readDuringNothing, key)).toBe('Host body')
  })

  it('keeps a saved or ticked body past a detail read started before acceptance, and lets a later read win', () => {
    const ticked = clickedDescriptionTask(initialDescriptionEditState, key, '- [ ] One\n', true, 2, true)
    const tickedDone = settleDescriptionEdit(ticked.state, succeeded(target, ticked.start!, { _tag: 'Done' }), 1)
    const staleTickRead = descriptionAfterDetailRead(tickedDone.state, key, 1, '- [ ] Old read\n')
    expect(descriptionBodyOf('- [ ] One\n', staleTickRead, key)).toBe('- [x] One\n')
    const freshTickRead = descriptionAfterDetailRead(staleTickRead, key, 2, '- [ ] One from host\n')
    expect(descriptionBodyOf('- [ ] One\n', freshTickRead, key)).toBe('- [ ] One\n')

    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Old')
    const submitted = submitDescriptionEdit(edited(opened, 'New'), key)
    const savedDone = settleDescriptionEdit(submitted.state, succeeded(target, submitted.start!, { _tag: 'Done' }), 3)
    const staleSaveRead = descriptionAfterDetailRead(savedDone.state, key, 3, 'Old')
    expect(descriptionBodyOf('Old', staleSaveRead, key)).toBe('New')
    const freshSaveRead = descriptionAfterDetailRead(staleSaveRead, key, 4, 'Old from host')
    expect(descriptionBodyOf('Old', freshSaveRead, key)).toBe('Old')
  })

  it('keeps the optimistic body across a host read during a save and clears it on the next read', () => {
    const ticked = clickedDescriptionTask(initialDescriptionEditState, key, '- [ ] One\n', true, 2, true)
    const readDuringSave = descriptionAfterDetailRead(ticked.state, key, 0, '- [ ] One\n')
    expect(descriptionBodyOf('- [ ] One\n', readDuringSave, key)).toBe('- [x] One\n')
    const done = settleDescriptionEdit(readDuringSave, succeeded(target, ticked.start!, { _tag: 'Done' }), 0)
    expect(descriptionBodyOf('- [ ] One\n', done.state, key)).toBe('- [x] One\n')
    const afterSaveRead = descriptionAfterDetailRead(done.state, key, 1, 'Host body')
    expect(descriptionBodyOf('- [x] One from host\n', afterSaveRead, key)).toBe('- [x] One from host\n')
  })

  it('keeps typed text and the expected original across a refresh while the editor is open', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Started\r\nText')
    const typedText = edited(opened, 'Typed by hand')
    const refreshed = descriptionAfterDetailRead(typedText, key, 0, 'Changed on GitHub')
    expect(descriptionEditorOf(refreshed, key)).toEqual({
      body: 'Typed by hand',
      expectedBody: 'Started\r\nText',
      failure: null,
      changedCurrent: null,
    })
    const submitted = submitDescriptionEdit(refreshed, key)
    expect(submitted.start?.expectedBody).toBe('Started\r\nText')
  })

  it('switches Write and Preview through the writing state, cancelling only when not saving and returning focus to the field', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Body')
    const preview = descriptionWritingMessage(opened, key, ReviewMessage.SelectedWritingMode({ field: fieldOf(key), mode: 'preview', focusTextarea: true }))
    expect(descriptionWritingModeOf(preview.state, key)).toBe('preview')
    expect(descriptionWritingOf(preview.state, key).mode).toBe('preview')
    expect(preview.focus).toBeNull()
    const write = descriptionWritingMessage(preview.state, key, ReviewMessage.SelectedWritingMode({ field: fieldOf(key), mode: 'write', focusTextarea: true }))
    expect(descriptionWritingModeOf(write.state, key)).toBe('write')
    expect(write.focus).toBe('field')
    expect(descriptionEditorOf(cancelDescriptionEdit(write.state, key), key)).toBeNull()

    const submitted = submitDescriptionEdit(edited(opened, 'Changed'), key)
    expect(cancelDescriptionEdit(submitted.state, key)).toBe(submitted.state)
    const whileSaving = descriptionWritingMessage(
      submitted.state,
      key,
      ReviewMessage.SelectedWritingMode({ field: fieldOf(key), mode: 'preview', focusTextarea: false }),
    )
    expect(descriptionWritingModeOf(whileSaving.state, key)).toBe('write')
  })

  it('starts completion on typing and answers it through the same writing state', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, '')
    const result = descriptionWritingMessage(opened, key, ReviewMessage.TypedText({ field: fieldOf(key), text: '@gr', localPeople: [], composing: false }))
    const wait = result.asks.find(ask => ask._tag === 'WaitWritingCompletion')
    expect(wait).toBeDefined()
    expect(wait?._tag === 'WaitWritingCompletion' ? wait.fieldKey : '').toBe(descriptionFieldKey(key))
    if (wait?._tag !== 'WaitWritingCompletion') {
      throw new Error('missing wait ask')
    }
    const ready = descriptionWritingMessage(
      result.state,
      key,
      ReviewMessage.WritingCompletionReady({ fieldKey: descriptionFieldKey(key), request: wait.request }),
    )
    expect(ready.asks[0]).toMatchObject({ _tag: 'FindWritingCompletion', request: wait.request })
    const found = descriptionWritingMessage(
      ready.state,
      key,
      ReviewMessage.WritingCompletionFound({
        fieldKey: descriptionFieldKey(key),
        request: wait.request,
        completion: { _tag: 'Mention', candidates: [{ login: 'grace', name: null }], truncated: false },
      }),
    )
    expect(descriptionWritingOf(found.state, key).completion?.status).toBe('idle')
    const chosen = descriptionWritingMessage(found.state, key, ReviewMessage.WritingCompletionChosen({ fieldKey: descriptionFieldKey(key), index: 0 }))
    expect(chosen.asks[0]).toMatchObject({ _tag: 'InsertWritingCompletion', replacement: '@grace ' })
  })

  it('keeps the typed text on ChangedOnForge, compares the second save with the present text, and shows it beside the editor', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Old')
    const typedText = edited(opened, 'Mine')
    const submitted = submitDescriptionEdit(typedText, key)
    const changed = settleDescriptionEdit(submitted.state, succeeded(target, submitted.start!, { _tag: 'ChangedOnForge', current: 'GitHub\r\nNow' }), 0)
    expect(descriptionEditorOf(changed.state, key)).toMatchObject({
      body: 'Mine',
      expectedBody: 'GitHub\r\nNow',
      changedCurrent: 'GitHub\r\nNow',
      failure: null,
    })
    expect(descriptionBodyOf('Old', changed.state, key)).toBe('GitHub\r\nNow')
    const second = submitDescriptionEdit(changed.state, key)
    expect(second.start).toEqual({ id: 2, kind: 'Save', body: 'Mine', expectedBody: 'GitHub\r\nNow' })
    const done = settleDescriptionEdit(second.state, succeeded(target, second.start!, { _tag: 'Done' }), 0)
    expect(descriptionEditorOf(done.state, key)).toBeNull()
    expect(descriptionBodyOf('Old', done.state, key)).toBe('Mine')
  })

  it('keeps the editor and text on failure with the reason', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Old')
    const typedText = edited(opened, 'Mine')
    const submitted = submitDescriptionEdit(typedText, key)
    const failed = settleDescriptionEdit(
      submitted.state,
      succeeded(target, submitted.start!, { _tag: 'NotPermitted', message: 'Your GitHub permissions do not let you edit #7.' }),
      0,
    )
    expect(descriptionEditorOf(failed.state, key)).toMatchObject({
      body: 'Mine',
      expectedBody: 'Old',
      failure: 'Your GitHub permissions do not let you edit #7.',
    })
    expect(descriptionDraftOf(failed.state, key)?.body).toBe('Old')
    expect(descriptionBodyOf('Old', failed.state, key)).toBe('Old')
  })

  it('sends every quick tick at once, each compared with the body the previous one left', () => {
    const base = '- [ ] One\n- [ ] Two\n'
    const first = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    expect(first.start).toEqual({ id: 1, kind: 'Tick', body: '- [x] One\n- [ ] Two\n', expectedBody: base })
    const afterFirst = first.state
    const secondOffset = descriptionDraftOf(afterFirst, key)!.body.indexOf('- [ ] Two') + 2
    const second = clickedDescriptionTask(afterFirst, key, base, true, secondOffset, true)
    expect(second.start).toEqual({
      id: 2,
      kind: 'Tick',
      body: '- [x] One\n- [x] Two\n',
      expectedBody: '- [x] One\n- [ ] Two\n',
    })
    expect(descriptionEntryOf(second.state, key).writes).toHaveLength(2)
    expect(descriptionBodyOf(base, second.state, key)).toBe('- [x] One\n- [x] Two\n')

    const firstDone = settleDescriptionEdit(second.state, succeeded(target, first.start!, { _tag: 'Done' }), 0)
    expect(firstDone.start).toBeNull()
    expect(descriptionBodyOf(base, firstDone.state, key)).toBe('- [x] One\n- [x] Two\n')
    const secondDone = settleDescriptionEdit(firstDone.state, succeeded(target, second.start!, { _tag: 'Done' }), 0)
    expect(secondDone.start).toBeNull()
    expect(descriptionEntryOf(secondDone.state, key).writes).toEqual([])
    expect(descriptionBodyOf(base, secondDone.state, key)).toBe('- [x] One\n- [x] Two\n')
  })

  it('shows the first failed tick once and ignores a later tick refused by the same check', () => {
    const base = '- [ ] One\n- [ ] Two\n'
    const first = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const secondOffset = descriptionDraftOf(first.state, key)!.body.indexOf('- [ ] Two') + 2
    const second = clickedDescriptionTask(first.state, key, base, true, secondOffset, true)
    const failed = settleDescriptionEdit(second.state, succeeded(target, first.start!, { _tag: 'Blocked', message: 'The branch is protected.' }), 0)
    expect(descriptionNoticeOf(failed.state, key)).toEqual({ _tag: 'Failed', message: 'The branch is protected.' })
    expect(descriptionBodyOf(base, failed.state, key)).toBe(base)
    expect(descriptionEntryOf(failed.state, key).writes).toHaveLength(1)

    const refused = settleDescriptionEdit(failed.state, succeeded(target, second.start!, { _tag: 'ChangedOnForge', current: base }), 0)
    expect(descriptionNoticeOf(refused.state, key)).toEqual({ _tag: 'Failed', message: 'The branch is protected.' })
    expect(descriptionBodyOf(base, refused.state, key)).toBe(base)
    expect(descriptionEntryOf(refused.state, key).writes).toEqual([])

    const changedState = settleDescriptionEdit(failed.state, succeeded(target, second.start!, { _tag: 'ChangedOnForge', current: '- [ ] Someone else\n' }), 0)
    expect(descriptionNoticeOf(changedState.state, key)).toEqual({ _tag: 'ChangedOnForge' })
    expect(descriptionBodyOf(base, changedState.state, key)).toBe('- [ ] Someone else\n')
  })

  it('keeps the last accepted text when a later Save fails and the editor is cancelled', () => {
    const openedA = openDescriptionEditor(initialDescriptionEditState, key, 'Old')
    const submittedA = submitDescriptionEdit(edited(openedA, 'A'), key)
    const savedA = settleDescriptionEdit(submittedA.state, succeeded(target, submittedA.start!, { _tag: 'Done' }), 0)
    expect(descriptionHostBodyOf('Old', savedA.state, key)).toBe('A')

    const openedB = openDescriptionEditor(savedA.state, key, descriptionBodyOf('Old', savedA.state, key), descriptionHostBodyOf('Old', savedA.state, key))
    const submittedB = submitDescriptionEdit(edited(openedB, 'B'), key)
    const failedB = settleDescriptionEdit(submittedB.state, succeeded(target, submittedB.start!, { _tag: 'Blocked', message: 'Refused.' }), 1)
    expect(descriptionEditorOf(failedB.state, key)).toMatchObject({ body: 'B', expectedBody: 'A', failure: 'Refused.' })
    const cancelled = cancelDescriptionEdit(failedB.state, key)
    expect(descriptionBodyOf('Old', cancelled, key)).toBe('A')
  })

  it('keeps what the editor shows and sets its expected body to the host text after a failed tick', () => {
    const base = '- [ ] One\n'
    const ticked = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const optimistic = descriptionBodyOf(base, ticked.state, key)
    const opened = openDescriptionEditor(ticked.state, key, optimistic, descriptionHostBodyOf(base, ticked.state, key))
    const typed = descriptionWritingMessage(
      opened,
      key,
      ReviewMessage.TypedText({ field: fieldOf(key), text: `${optimistic}Typed`, localPeople: [], composing: false }),
    ).state
    const failed = settleDescriptionEdit(typed, succeeded(target, ticked.start!, { _tag: 'Blocked', message: 'The branch is protected.' }), 0)
    expect(descriptionEditorOf(failed.state, key)).toMatchObject({
      body: `${optimistic}Typed`,
      expectedBody: base,
      failure: 'The branch is protected.',
    })
    const save = submitDescriptionEdit(failed.state, key)
    expect(save.start).toEqual({
      id: 2,
      kind: 'Save',
      body: `${optimistic}Typed`,
      expectedBody: base,
    })
  })

  it('never lets a failure hide a newer body already read during the write', () => {
    const base = '- [ ] One\n'
    const ticked = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const readDuringWrite = descriptionAfterDetailRead(ticked.state, key, 1, '- [ ] Changed on GitHub\n')
    expect(descriptionBodyOf(base, readDuringWrite, key)).toBe('- [x] One\n')
    const failed = settleDescriptionEdit(readDuringWrite, succeeded(target, ticked.start!, { _tag: 'Blocked', message: 'The branch is protected.' }), 1)
    expect(descriptionBodyOf('- [ ] Changed on GitHub\n', failed.state, key)).toBe('- [ ] Changed on GitHub\n')
    expect(descriptionNoticeOf(failed.state, key)).toEqual({ _tag: 'Failed', message: 'The branch is protected.' })
  })

  it('puts the box back and says why when a tick fails, keeping earlier successful ticks', () => {
    const base = '- [ ] One\n- [ ] Two\n'
    const first = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const firstDone = settleDescriptionEdit(first.state, succeeded(target, first.start!, { _tag: 'Done' }), 0)
    const secondOffset = descriptionDraftOf(firstDone.state, key)!.body.indexOf('- [ ] Two') + 2
    const second = clickedDescriptionTask(firstDone.state, key, base, true, secondOffset, true)
    const refused = settleDescriptionEdit(second.state, succeeded(target, second.start!, { _tag: 'Blocked', message: 'The branch is protected.' }), 0)
    expect(descriptionBodyOf(base, refused.state, key)).toBe('- [x] One\n- [ ] Two\n')
    expect(descriptionEntryOf(refused.state, key).writes).toEqual([])
    expect(descriptionNoticeOf(refused.state, key)).toEqual({ _tag: 'Failed', message: 'The branch is protected.' })
  })

  it('shows the forge text and warns on a tick ChangedOnForge without overwriting, ignoring the later refused tick', () => {
    const base = '- [ ] One\n- [ ] Two\n'
    const first = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const secondOffset = descriptionDraftOf(first.state, key)!.body.indexOf('- [ ] Two') + 2
    const second = clickedDescriptionTask(first.state, key, base, true, secondOffset, true)
    const changed = settleDescriptionEdit(second.state, succeeded(target, first.start!, { _tag: 'ChangedOnForge', current: '- [ ] One\n- [x] Two\n' }), 0)
    expect(changed.start).toBeNull()
    expect(descriptionEntryOf(changed.state, key).writes).toHaveLength(1)
    expect(descriptionBodyOf(base, changed.state, key)).toBe('- [ ] One\n- [x] Two\n')
    expect(descriptionNoticeOf(changed.state, key)).toEqual({ _tag: 'ChangedOnForge' })
    const later = settleDescriptionEdit(changed.state, succeeded(target, second.start!, { _tag: 'ChangedOnForge', current: '- [ ] One\n- [x] Two\n' }), 0)
    expect(descriptionNoticeOf(later.state, key)).toEqual({ _tag: 'ChangedOnForge' })
    expect(descriptionEntryOf(later.state, key).writes).toEqual([])
  })

  it('keeps a failed Save expectedBody as the editor saw it, never a newer background read', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Old')
    const typedText = edited(opened, 'Mine')
    const readDuringEdit = descriptionAfterDetailRead(typedText, key, 1, 'H')
    const submitted = submitDescriptionEdit(readDuringEdit, key)
    const failed = settleDescriptionEdit(submitted.state, succeeded(target, submitted.start!, { _tag: 'Blocked', message: 'Refused.' }), 1)
    expect(descriptionEditorOf(failed.state, key)).toMatchObject({ body: 'Mine', expectedBody: 'Old', failure: 'Refused.' })
    expect(descriptionBodyOf('Old', failed.state, key)).toBe('H')
    const retry = submitDescriptionEdit(failed.state, key)
    expect(retry.start).toEqual({ id: 2, kind: 'Save', body: 'Mine', expectedBody: 'Old' })
    const changed = settleDescriptionEdit(retry.state, succeeded(target, retry.start!, { _tag: 'ChangedOnForge', current: 'H' }), 1)
    expect(descriptionEditorOf(changed.state, key)).toMatchObject({ expectedBody: 'H', changedCurrent: 'H', failure: null })
  })

  it('keeps the first failed tick expectedBody for the open editor, never a newer background read', () => {
    const base = '- [ ] One\n'
    const ticked = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const opened = openDescriptionEditor(ticked.state, key, descriptionBodyOf(base, ticked.state, key), descriptionHostBodyOf(base, ticked.state, key))
    const typedText = descriptionWritingMessage(
      opened,
      key,
      ReviewMessage.TypedText({ field: fieldOf(key), text: '- [x] One\nTyped', localPeople: [], composing: false }),
    ).state
    const readDuringTick = descriptionAfterDetailRead(typedText, key, 1, '- [ ] H\n')
    const failed = settleDescriptionEdit(readDuringTick, succeeded(target, ticked.start!, { _tag: 'Blocked', message: 'Refused.' }), 1)
    expect(descriptionEditorOf(failed.state, key)).toMatchObject({
      body: '- [x] One\nTyped',
      expectedBody: base,
      failure: 'Refused.',
    })
    const save = submitDescriptionEdit(failed.state, key)
    expect(save.start).toEqual({ id: 2, kind: 'Save', body: '- [x] One\nTyped', expectedBody: base })
  })

  it('drops a later marked refusal after opening the editor cleared the failure message, without touching the editor', () => {
    const base = '- [ ] One\n- [ ] Two\n'
    const first = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const secondOffset = descriptionDraftOf(first.state, key)!.body.indexOf('- [ ] Two') + 2
    const second = clickedDescriptionTask(first.state, key, base, true, secondOffset, true)
    const failedFirst = settleDescriptionEdit(second.state, succeeded(target, first.start!, { _tag: 'Blocked', message: 'The branch is protected.' }), 0)
    expect(descriptionNoticeOf(failedFirst.state, key)).toEqual({ _tag: 'Failed', message: 'The branch is protected.' })
    const opened = openDescriptionEditor(
      failedFirst.state,
      key,
      descriptionBodyOf(base, failedFirst.state, key),
      descriptionHostBodyOf(base, failedFirst.state, key),
    )
    const edited = descriptionWritingMessage(
      opened,
      key,
      ReviewMessage.TypedText({ field: fieldOf(key), text: 'Newer text', localPeople: [], composing: false }),
    ).state
    const draftBefore = descriptionDraftOf(edited, key)
    const refused = settleDescriptionEdit(edited, succeeded(target, second.start!, { _tag: 'ChangedOnForge', current: base }), 0)
    expect(descriptionNoticeOf(refused.state, key)).toBeNull()
    expect(descriptionEditorOf(refused.state, key)).toMatchObject({
      body: 'Newer text',
      expectedBody: base,
      failure: null,
      changedCurrent: null,
    })
    expect(descriptionDraftOf(refused.state, key)).toEqual(draftBefore)
    expect(descriptionEntryOf(refused.state, key).writes).toEqual([])
  })

  it('clears the failure message when a marked tick answers Done, including box on, off, on', () => {
    const base = '- [ ] One\n- [ ] Two\n'
    const first = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const secondOffset = descriptionDraftOf(first.state, key)!.body.indexOf('- [ ] Two') + 2
    const second = clickedDescriptionTask(first.state, key, base, true, secondOffset, true)
    const lostFirst = settleDescriptionEdit(second.state, failedAnswer(target, first.start!, 'the connection dropped'), 0)
    expect(descriptionNoticeOf(lostFirst.state, key)).toEqual({ _tag: 'Failed', message: 'the connection dropped' })
    const recovered = settleDescriptionEdit(lostFirst.state, succeeded(target, second.start!, { _tag: 'Done' }), 0)
    expect(descriptionNoticeOf(recovered.state, key)).toBeNull()
    expect(descriptionBodyOf(base, recovered.state, key)).toBe('- [x] One\n- [x] Two\n')
    expect(descriptionEntryOf(recovered.state, key).writes).toEqual([])

    const boxBase = '- [ ] One\n'
    const on = clickedDescriptionTask(initialDescriptionEditState, key, boxBase, true, 2, true)
    const offOffset = descriptionDraftOf(on.state, key)!.body.indexOf('- [x] One') + 2
    const off = clickedDescriptionTask(on.state, key, boxBase, true, offOffset, false)
    const onAgainOffset = descriptionDraftOf(off.state, key)!.body.indexOf('- [ ] One') + 2
    const onAgain = clickedDescriptionTask(off.state, key, boxBase, true, onAgainOffset, true)
    const lostOn = settleDescriptionEdit(onAgain.state, failedAnswer(target, on.start!, 'the connection dropped'), 0)
    expect(descriptionNoticeOf(lostOn.state, key)).toEqual({ _tag: 'Failed', message: 'the connection dropped' })
    const offDone = settleDescriptionEdit(lostOn.state, succeeded(target, off.start!, { _tag: 'Done' }), 0)
    expect(descriptionNoticeOf(offDone.state, key)).toBeNull()
    const onDone = settleDescriptionEdit(offDone.state, succeeded(target, onAgain.start!, { _tag: 'Done' }), 0)
    expect(descriptionNoticeOf(onDone.state, key)).toBeNull()
    expect(descriptionBodyOf(boxBase, onDone.state, key)).toBe('- [x] One\n')
    expect(descriptionEntryOf(onDone.state, key).writes).toEqual([])
  })

  it('keeps a second tick waiting on the body the first tick started from, and sends it once after the first is Done', () => {
    const base = '- [ ] One\n- [ ] Two\n'
    const first = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const secondOffset = descriptionDraftOf(first.state, key)!.body.indexOf('- [ ] Two') + 2
    const second = clickedDescriptionTask(first.state, key, base, true, secondOffset, true)

    const waited = settleDescriptionEdit(second.state, succeeded(target, second.start!, { _tag: 'ChangedOnForge', current: base }), 0)
    expect(waited.start).toBeNull()
    expect(descriptionNoticeOf(waited.state, key)).toBeNull()
    expect(descriptionEntryOf(waited.state, key).writes).toHaveLength(2)
    expect(descriptionBodyOf(base, waited.state, key)).toBe('- [x] One\n- [x] Two\n')
    const firstDone = settleDescriptionEdit(waited.state, succeeded(target, first.start!, { _tag: 'Done' }), 0)
    expect(firstDone.start).toEqual(second.start)
    expect(descriptionNoticeOf(firstDone.state, key)).toBeNull()
    expect(descriptionBodyOf(base, firstDone.state, key)).toBe('- [x] One\n- [x] Two\n')
    const secondDone = settleDescriptionEdit(firstDone.state, succeeded(target, firstDone.start!, { _tag: 'Done' }), 0)
    expect(secondDone.start).toBeNull()
    expect(descriptionNoticeOf(secondDone.state, key)).toBeNull()
    expect(descriptionEntryOf(secondDone.state, key).writes).toEqual([])
    expect(descriptionBodyOf(base, secondDone.state, key)).toBe('- [x] One\n- [x] Two\n')

    const otherChanged = settleDescriptionEdit(second.state, succeeded(target, second.start!, { _tag: 'ChangedOnForge', current: '- [ ] Someone else\n' }), 0)
    expect(descriptionNoticeOf(otherChanged.state, key)).toEqual({ _tag: 'ChangedOnForge' })
    expect(descriptionBodyOf(base, otherChanged.state, key)).toBe('- [ ] Someone else\n')

    const failedFirst = settleDescriptionEdit(waited.state, succeeded(target, first.start!, { _tag: 'Blocked', message: 'The branch is protected.' }), 0)
    expect(failedFirst.start).toBeNull()
    expect(descriptionNoticeOf(failedFirst.state, key)).toEqual({ _tag: 'Failed', message: 'The branch is protected.' })
    expect(descriptionBodyOf(base, failedFirst.state, key)).toBe(base)
    expect(descriptionEntryOf(failedFirst.state, key).writes).toEqual([])
  })

  it('sends ticks and failures for one pull request while another is edited or ticked', () => {
    const base = '- [ ] One\n- [ ] Two\n'
    const otherBase = '- [ ] Other\n'
    const first = clickedDescriptionTask(initialDescriptionEditState, key, base, true, 2, true)
    const secondOffset = descriptionDraftOf(first.state, key)!.body.indexOf('- [ ] Two') + 2
    const second = clickedDescriptionTask(first.state, key, base, true, secondOffset, true)
    const otherTick = clickedDescriptionTask(second.state, otherKey, otherBase, true, 2, true)
    expect(otherTick.start).toEqual({ id: 1, kind: 'Tick', body: '- [x] Other\n', expectedBody: otherBase })
    expect(descriptionEntryOf(otherTick.state, key).writes).toHaveLength(2)
    expect(descriptionEntryOf(otherTick.state, otherKey).writes).toHaveLength(1)

    const firstDone = settleDescriptionEdit(otherTick.state, succeeded(target, first.start!, { _tag: 'Done' }), 0)
    expect(firstDone.start).toBeNull()
    expect(descriptionEntryOf(firstDone.state, key).writes).toHaveLength(1)

    const otherFailed = settleDescriptionEdit(firstDone.state, succeeded(otherTarget, otherTick.start!, { _tag: 'Blocked', message: 'Other refused.' }), 0)
    expect(descriptionNoticeOf(otherFailed.state, otherKey)).toEqual({ _tag: 'Failed', message: 'Other refused.' })
    expect(descriptionBodyOf(otherBase, otherFailed.state, otherKey)).toBe(otherBase)
    expect(descriptionEntryOf(otherFailed.state, key).writes).toHaveLength(1)

    const secondFailed = settleDescriptionEdit(otherFailed.state, succeeded(target, second.start!, { _tag: 'Blocked', message: 'Seven refused.' }), 0)
    expect(descriptionNoticeOf(secondFailed.state, key)).toEqual({ _tag: 'Failed', message: 'Seven refused.' })
    expect(descriptionBodyOf(base, secondFailed.state, key)).toBe('- [x] One\n- [ ] Two\n')
    expect(descriptionNoticeOf(secondFailed.state, otherKey)).toEqual({ _tag: 'Failed', message: 'Other refused.' })
  })

  it('keeps one pull request’s editor text and failure while another is edited or ticked', () => {
    const openedSeven = openDescriptionEditor(initialDescriptionEditState, key, 'Body seven')
    const typedSeven = edited(openedSeven, 'Mine seven')
    const submitted = submitDescriptionEdit(typedSeven, key)
    const openedEight = openDescriptionEditor(submitted.state, otherKey, 'Body eight')
    const typedEight = typed(openedEight, otherKey, 'Mine eight')
    expect(descriptionEditorOf(typedEight, key)?.body).toBe('Mine seven')
    expect(descriptionEditorOf(typedEight, otherKey)?.body).toBe('Mine eight')

    const failedSeven = settleDescriptionEdit(typedEight, succeeded(target, submitted.start!, { _tag: 'Blocked', message: 'Seven refused.' }), 0)
    expect(descriptionEditorOf(failedSeven.state, key)).toMatchObject({ body: 'Mine seven', failure: 'Seven refused.' })
    expect(descriptionEditorOf(failedSeven.state, otherKey)).toMatchObject({ body: 'Mine eight', failure: null })

    const readEight = descriptionAfterDetailRead(failedSeven.state, otherKey, 0, 'Host eight')
    expect(descriptionEditorOf(readEight, key)?.body).toBe('Mine seven')
    expect(descriptionBodyOf('Host eight', readEight, otherKey)).toBe('Host eight')
  })

  it('never lends one pull request’s text or notice to another and ignores answers without a matching write', () => {
    const opened = openDescriptionEditor(initialDescriptionEditState, key, 'Body seven')
    const ticked = clickedDescriptionTask(opened, key, '- [ ] One\n', true, 2, true)
    expect(ticked.start).toBeNull()
    expect(descriptionEditorOf(ticked.state, otherKey)).toBeNull()
    expect(descriptionBodyOf('Body eight', ticked.state, otherKey)).toBe('Body eight')
    expect(descriptionNoticeOf(ticked.state, otherKey)).toBeNull()

    const stale = settleDescriptionEdit(opened, succeeded(target, { id: 99, body: 'Mine', expectedBody: 'Old' }, { _tag: 'Done' }), 0)
    expect(stale.state).toBe(opened)
  })
})
