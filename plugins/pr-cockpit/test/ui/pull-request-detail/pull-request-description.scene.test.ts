import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import type { PullRequestTextEditOutput } from '../../../src/contracts/pull-request-text-edit-contract.ts'
import { pullRequestTargetKey, PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTarget,
  makeRepositoryRef,
} from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { FindWritingCompletion, InsertWritingCompletion, WaitWritingCompletion } from '../../../src/ui/pull-request-review/writing-completion-commands.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { EditPullRequestDescription } from '../../../src/ui/pull-request-detail/description-edit-commands.ts'
import { FocusDescriptionEditIfFree } from '../../../src/ui/pull-request-detail/description-edit-focus.ts'
import { DescriptionMessage } from '../../../src/ui/pull-request-detail/description-edit-message.ts'
import { descriptionFieldKey } from '../../../src/ui/pull-request-detail/description-edit-state.ts'
import { PullRequestDetailPanel, ReadPullRequestDetail, ReadPullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotDescriptionMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const targetKey = pullRequestTargetKey(target)
const descriptionKey = descriptionFieldKey(targetKey)
const detailTimer = `pull-request-detail-timer:${JSON.stringify(targetKey)}`

const detailOf = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({ number: 7, title: 'Add the merge queue', body: 'Original description', ...overrides })

const sceneWith = (detail = detailOf(), activity = makePullRequestActivity({ headSha: detail.headSha })) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: [], activity })
  })

type Scene = Effect.Success<ReturnType<typeof sceneWith>>

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const tab = (name: string | RegExp) => HtmlLocator.role('tab', { name })
const textbox = () => HtmlLocator.role('textbox', { name: 'Pull request description' })
const section = (name = 'Description') => HtmlLocator.role('region', { name })
const description = Locator.attr('data-pr-description')
const editor = Locator.attr('data-pr-description-editor')
const taskCheckbox = HtmlLocator.role('checkbox', { name: 'Toggle task' })
const nthCheckbox = (index: number): Locator.Locator => ({
  description: `Toggle task checkbox ${index + 1}`,
  all: root => Locator.all(root, taskCheckbox).slice(index, index + 1),
})
const descriptionTextOf = (s: Scene) =>
  s
    .all(description)
    .map(node => Locator.textOf(node))
    .join('')

const WriteArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  writeId: Schema.Int,
  body: Schema.String,
  expectedBody: Schema.String,
})
const decodeWriteArgs = Schema.decodeUnknownSync(WriteArgs)

const openEditor = (s: Scene): Scene => s.click(button('Edit description')).resolve(HtmlCommand.Focus, { found: true })

const clickWrite = (s: Scene): Scene => s.click(tab('Write')).resolve(HtmlCommand.Focus, { found: true })

const resolveFocusPencil = (s: Scene): Scene =>
  s.pending.some(entry => entry.command.name === 'pr-cockpit/FocusDescriptionEditIfFree')
    ? s.resolve(FocusDescriptionEditIfFree, { found: true, focused: true })
    : s

const pendingWrite = (s: Scene) => {
  const entries = s.pending.filter(entry => entry.command.name === 'pr-cockpit/EditPullRequestDescription')
  expect(entries).toHaveLength(1)
  const entry = entries[0]
  if (entry === undefined) {
    throw new Error('no pending description write')
  }
  return decodeWriteArgs(entry.command.args)
}

const pendingWriteArgs = (s: Scene) =>
  s.pending.filter(entry => entry.command.name === 'pr-cockpit/EditPullRequestDescription').map(entry => decodeWriteArgs(entry.command.args))

const resolveWriteFor = (s: Scene, args: ReturnType<typeof decodeWriteArgs>, output: PullRequestTextEditOutput) =>
  s.resolve(
    EditPullRequestDescription,
    gotDescriptionMessage(
      DescriptionMessage.SucceededEdit({
        pullRequest: args.pullRequest,
        writeId: args.writeId,
        body: args.body,
        expectedBody: args.expectedBody,
        output,
      }),
    ),
  )

const resolveWrite = (s: Scene, output: PullRequestTextEditOutput) => resolveWriteFor(s, pendingWrite(s), output)

const settleFreshRead = (s: Scene, body: string): Scene => {
  const pending = s.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestDetail')
  if (pending.length === 0) {
    return s
  }
  return s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detailOf({ body })) }))
}

const answerWrite = (s: Scene, output: PullRequestTextEditOutput) => {
  const args = pendingWrite(s)
  const answered = resolveFocusPencil(resolveWriteFor(s, args, output))
  return settleFreshRead(answered, output._tag === 'Done' ? args.body : output._tag === 'ChangedOnForge' ? output.current : args.expectedBody)
}

const failWrite = (s: Scene, message: string) => {
  const args = pendingWrite(s)
  const failed = s.resolve(
    EditPullRequestDescription,
    gotDescriptionMessage(
      DescriptionMessage.FailedEdit({
        pullRequest: args.pullRequest,
        writeId: args.writeId,
        body: args.body,
        expectedBody: args.expectedBody,
        message,
      }),
    ),
  )
  return settleFreshRead(failed, args.expectedBody)
}

const answerDone = (s: Scene) => answerWrite(s, { _tag: 'Done' })

describe('Pull request description', () => {
  it.effect('shows the pencil and tickable boxes only with the right to edit', () =>
    Effect.gen(function* () {
      const editable = yield* sceneWith(detailOf({ body: '- [ ] One\n' }))
      editable.expect(button('Edit description')).toExist()
      editable.expect(button('Edit description')).toHaveAttribute('data-pr-description-edit-button', targetKey)
      editable.expect(taskCheckbox).toBeDisabled(false)

      const readOnly = yield* sceneWith(detailOf({ body: '- [ ] One\n', viewerMayEdit: false }))
      readOnly.expect(button('Edit description')).toBeAbsent()
      readOnly.expect(taskCheckbox).toBeAbsent()
      readOnly.expect(HtmlLocator.role('checkbox', { name: 'Not done' })).toBeDisabled()
    }),
  )

  it.effect('shows the pencil and edits the description when the detail comes back from a renamed repository', () =>
    Effect.gen(function* () {
      const openedTarget = PullRequestTarget.make({ ...target, repository: 'old-org/repo' })
      const renamed = detailOf({ repository: makeRepositoryRef({ owner: 'new-org', name: 'repo' }) })
      const s = yield* HtmlScene.make(PullRequestDetailPanel, {})
      s.resolve(
        ReadPullRequestPanelParams,
        PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(openedTarget) }),
      )
      const loaded = settleDetailReads(s, {
        detail: makeFoundDetailPage(renamed),
        linkedThreads: [],
        activity: makePullRequestActivity({ headSha: renamed.headSha }),
      })
      loaded.expect(button('Edit description')).toExist()
      const opened = loaded.click(button('Edit description')).resolve(HtmlCommand.Focus, { found: true })
      const saving = opened.type(textbox(), 'Description for the moved repository').click(button('Save'))
      expect(pendingWrite(saving)).toEqual({
        pullRequest: openedTarget,
        writeId: 1,
        body: 'Description for the moved repository',
        expectedBody: 'Original description',
      })
      answerDone(saving).expect(editor).toBeAbsent()
    }),
  )

  it.effect('opens the editor with Write and Preview, six rows, its label and placeholder, and previews Markdown or Nothing to preview.', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(detailOf({ body: 'Original description' }))
      const opened = openEditor(s)
        .expect(editor)
        .toExist()
        .expect(editor)
        .toHaveAttribute('data-pr-description-editor', targetKey)
        .expect(textbox())
        .toHaveValue('Original description')
        .expect(textbox())
        .toHaveAttribute('rows', '6')
        .expect(textbox())
        .toHaveAttribute('placeholder', 'Describe this pull request')
        .expect(textbox())
        .toHaveAttribute('aria-label', 'Pull request description')
        .expect(tab('Write'))
        .toHaveAttribute('aria-selected', 'true')
        .expect(tab('Preview'))
        .toHaveAttribute('aria-selected', 'false')
        .expect(button('Cancel'))
        .toExist()
        .expect(button('Save'))
        .toExist()
        .expect(button('Edit description'))
        .toBeAbsent()

      const previewed = opened
        .type(textbox(), '**Bold** text')
        .click(tab('Preview'))
        .expect(tab('Preview'))
        .toHaveAttribute('aria-selected', 'true')
        .expect(Locator.inside(description, Locator.tag('strong')))
        .toHaveText('Bold')
      const written = clickWrite(previewed)
      written
        .expect(textbox())
        .toHaveValue('**Bold** text')
        .type(textbox(), '')
        .click(tab('Preview'))
        .expect(Locator.text('Nothing to preview.', { exact: true }))
        .toExist()
    }),
  )

  it.effect('saves an empty description with the button, closes, and says No description provided.', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(detailOf({ body: 'Original description' }))
      const started = openEditor(s)
        .type(textbox(), '')
        .click(button('Save'))
        .expectExact(
          EditPullRequestDescription.make({
            pullRequest: target,
            writeId: 1,
            body: '',
            expectedBody: 'Original description',
          }),
        )
      const after = answerDone(started)
      after
        .expect(editor)
        .toBeAbsent()
        .expect(button('Edit description'))
        .toExist()
        .expect(Locator.inside(section(), Locator.tag('p')))
        .toHaveText('No description provided.')
    }),
  )

  it.effect('saves with the button and with Cmd/Ctrl+Enter, closing on success and showing the new text at once', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(detailOf({ body: 'Old' }))
      const first = openEditor(s)
        .type(textbox(), 'First')
        .click(button('Save'))
        .expectExact(EditPullRequestDescription.make({ pullRequest: target, writeId: 1, body: 'First', expectedBody: 'Old' }))
      const afterFirst = answerDone(first)
      afterFirst
        .expect(editor)
        .toBeAbsent()
        .expect(Locator.inside(description, Locator.tag('p')))
        .toHaveText('First')

      const meta = openEditor(afterFirst)
        .type(textbox(), 'Second')
        .keydown(textbox(), 'Enter', { meta: true })
        .expectDefaultPrevented(true)
        .expectExact(EditPullRequestDescription.make({ pullRequest: target, writeId: 2, body: 'Second', expectedBody: 'First' }))
      const afterMeta = answerDone(meta)
      const ctrl = openEditor(afterMeta)
        .type(textbox(), 'Third')
        .keydown(textbox(), 'Enter', { ctrl: true })
        .expectDefaultPrevented(true)
        .expectExact(EditPullRequestDescription.make({ pullRequest: target, writeId: 3, body: 'Third', expectedBody: 'Second' }))
      answerDone(ctrl)
        .expect(editor)
        .toBeAbsent()
        .expect(Locator.inside(description, Locator.tag('p')))
        .toHaveText('Third')
    }),
  )

  it.effect('cancels with Cancel and Escape, and ignores Escape while saving', () =>
    Effect.gen(function* () {
      const first = yield* sceneWith()
      const cancelled = resolveFocusPencil(openEditor(first).type(textbox(), 'Draft').click(button('Cancel')))
      cancelled
        .expect(editor)
        .toBeAbsent()
        .expect(Locator.inside(description, Locator.tag('p')))
        .toHaveText('Original description')

      const second = yield* sceneWith()
      const escaped = resolveFocusPencil(openEditor(second).type(textbox(), 'Draft').keydown(textbox(), 'Escape').expectDefaultPrevented(true))
      escaped.expect(editor).toBeAbsent()

      const third = yield* sceneWith()
      const saving = openEditor(third)
        .type(textbox(), 'Saving text')
        .click(button('Save'))
        .expect(button('Saving...'))
        .toBeDisabled()
        .expect(button('Cancel'))
        .toBeDisabled()
        .expect(button('Save'))
        .toBeAbsent()
      saving.expect(textbox()).toBeDisabled()
      const stillSaving = saving
        .keydown(editor, 'Escape')
        .expectIgnored()
        .expectDefaultPrevented(false)
        .expect(editor)
        .toExist()
        .expect(textbox())
        .toHaveValue('Saving text')
        .expect(button('Saving...'))
        .toExist()
      answerDone(stillSaving).expect(editor).toBeAbsent()
    }),
  )

  it.effect('keeps Escape inside the editor: it closes only the editor, and does nothing while saving', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const armed = s.click(button('Approve')).expect(button('Confirm approve?')).toExist()
      const opened = openEditor(armed).type(textbox(), 'Keep the approval armed')
      const closed = resolveFocusPencil(opened.keydown(textbox(), 'Escape').expectDefaultPrevented(true))
      closed.expect(editor).toBeAbsent().expect(button('Confirm approve?')).toExist()

      const savingScene = yield* sceneWith()
      const saving = openEditor(savingScene).type(textbox(), 'Still here').click(button('Save'))
      const afterEscape = saving
        .keydown(editor, 'Escape')
        .expectIgnored()
        .expectDefaultPrevented(false)
        .expect(editor)
        .toExist()
        .expect(textbox())
        .toHaveValue('Still here')
      expect(afterEscape.pending.some(entry => entry.command.name === 'pr-cockpit/FocusDescriptionEditIfFree')).toBe(false)
      answerDone(afterEscape).expect(editor).toBeAbsent()
    }),
  )

  it.effect('closes without a write for an untouched CRLF text, and keeps the exact original expectedBody when edited', () =>
    Effect.gen(function* () {
      const crlf = 'Line one\r\nLine two\r\n'
      const untouched = yield* sceneWith(detailOf({ body: crlf }))
      const opened = openEditor(untouched).expect(textbox()).toHaveValue('Line one\nLine two\n')
      const closed = resolveFocusPencil(opened.click(button('Save')))
      closed.expect(editor).toBeAbsent()
      expect(opened.pending.some(entry => entry.command.name === 'pr-cockpit/EditPullRequestDescription')).toBe(false)

      const edited = yield* sceneWith(detailOf({ body: crlf }))
      const started = openEditor(edited)
        .type(textbox(), 'Line one\nLine two changed\n')
        .click(button('Save'))
        .expectExact(
          EditPullRequestDescription.make({
            pullRequest: target,
            writeId: 1,
            body: 'Line one\nLine two changed\n',
            expectedBody: crlf,
          }),
        )
      answerDone(started).expect(editor).toBeAbsent()
    }),
  )

  it.effect('keeps the editor and typed text on failure, saying Could not save the description and why', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const started = openEditor(s).type(textbox(), 'Mine').click(button('Save'))
      const refused = answerWrite(started, { _tag: 'NotPermitted', message: 'Your GitHub permissions do not let you edit #7.' })
      refused
        .expect(editor)
        .toExist()
        .expect(textbox())
        .toHaveValue('Mine')
        .expect(Locator.attr('data-pr-description-failure'))
        .toHaveText('Could not save the description: Your GitHub permissions do not let you edit #7.')
        .expect(button('Save'))
        .toBeDisabled(false)

      const lost = yield* sceneWith()
      const lostStarted = openEditor(lost).type(textbox(), 'Mine').click(button('Save'))
      failWrite(lostStarted, 'the connection dropped')
        .expect(editor)
        .toExist()
        .expect(textbox())
        .toHaveValue('Mine')
        .expect(Locator.attr('data-pr-description-failure'))
        .toHaveText('Could not save the description: the connection dropped')
    }),
  )

  it.effect('on ChangedOnForge keeps the typed text, shows the warning and present text, then saves again compared with it', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(detailOf({ body: 'Old' }))
      const started = openEditor(s).type(textbox(), 'Mine').click(button('Save'))
      const changed = answerWrite(started, { _tag: 'ChangedOnForge', current: 'GitHub **changed** text' })
      changed
        .expect(editor)
        .toExist()
        .expect(Locator.attr('data-pr-description-changed'))
        .toExist()
        .expect(Locator.attr('data-pr-description-changed'))
        .toHaveText(/This description changed on GitHub\./u)
        .expect(Locator.attr('data-pr-description-current'))
        .toHaveText(/GitHub changed text/u)
        .expect(textbox())
        .toHaveValue('Mine')
        .expect(button('Save'))
        .toBeDisabled(false)

      const second = changed.click(button('Save')).expectExact(
        EditPullRequestDescription.make({
          pullRequest: target,
          writeId: 2,
          body: 'Mine',
          expectedBody: 'GitHub **changed** text',
        }),
      )
      answerDone(second)
        .expect(editor)
        .toBeAbsent()
        .expect(Locator.inside(description, Locator.tag('p')))
        .toHaveText('Mine')
    }),
  )

  it.effect('keeps the typed text and the expected original across a refresh while the editor is open', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(detailOf({ body: 'Original' }))
      const typed = openEditor(s).type(textbox(), 'Typed by hand')
      const refreshed = typed
        .subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
            page: makeFoundDetailPage(detailOf({ body: 'Changed on GitHub' })),
          }),
        )
      refreshed.expect(editor).toExist().expect(textbox()).toHaveValue('Typed by hand')
      const started = refreshed
        .click(button('Save'))
        .expectExact(EditPullRequestDescription.make({ pullRequest: target, writeId: 1, body: 'Typed by hand', expectedBody: 'Original' }))
      answerDone(started).expect(editor).toBeAbsent()
    }),
  )

  it.effect('focuses the description field when the editor opens and when returning from Preview, and the pencil after Save', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opening = s.click(button('Edit description'))
      expect(opening.pending.filter(entry => entry.command.name === 'HtmlCommand.focus')).toHaveLength(1)
      const opened = opening.resolve(HtmlCommand.Focus, { found: true })
      opened.expect(editor).toExist()

      const preview = opened.click(tab('Preview'))
      expect(preview.pending.some(entry => entry.command.name === 'HtmlCommand.focus')).toBe(false)
      const written = preview.click(tab('Write'))
      expect(written.pending.filter(entry => entry.command.name === 'HtmlCommand.focus')).toHaveLength(1)
      const back = written.resolve(HtmlCommand.Focus, { found: true })
      back.expect(textbox()).toHaveValue('Original description')

      const saving = back.type(textbox(), 'Mine').click(button('Save'))
      const done = resolveWrite(saving, { _tag: 'Done' })
      const pencilFocus = done.pending.filter(entry => entry.command.name === 'pr-cockpit/FocusDescriptionEditIfFree')
      expect(pencilFocus).toHaveLength(1)
      expect(pencilFocus[0]?.command.args).toEqual({ panelKey: targetKey })
      settleFreshRead(resolveFocusPencil(done), 'Mine').expect(editor).toBeAbsent()

      const second = yield* sceneWith()
      const cancelling = openEditor(second).type(textbox(), 'Draft').click(button('Cancel'))
      expect(cancelling.pending.filter(entry => entry.command.name === 'pr-cockpit/FocusDescriptionEditIfFree')).toHaveLength(1)
      cancelling.resolve(FocusDescriptionEditIfFree, { found: true, focused: true }).expect(editor).toBeAbsent()

      const arrowScene = yield* sceneWith()
      const arrowOpened = openEditor(arrowScene)
      const arrowPreview = arrowOpened.click(tab('Preview'))
      const arrowBack = arrowPreview.keydown(tab('Preview'), 'ArrowLeft').expectDefaultPrevented(true)
      expect(arrowBack.pending.filter(entry => entry.command.name === 'HtmlCommand.focus')).toHaveLength(1)
      arrowBack.resolve(HtmlCommand.Focus, { found: true }).expect(textbox()).toHaveValue('Original description')
    }),
  )

  it.effect('completes people and references in the description with the comment completion keys', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openEditor(s)
      const request = { id: 1, kind: 'reference' as const, query: 're' }
      const asked = opened
        .type(textbox(), '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: descriptionKey, request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: descriptionKey, request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: descriptionKey, request }))
      const listed = asked.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: descriptionKey,
            request,
            completion: { _tag: 'Reference', candidates: [{ number: 21, title: 'Retry storm', state: 'open' }], truncated: false },
          }),
        ),
      )
      listed.expect(Locator.attr('data-pr-writing-option', '21')).toExist()
      const inserting = listed
        .keydown(textbox(), 'Enter')
        .expectDefaultPrevented(true)
        .expectExact(InsertWritingCompletion.make({ fieldKey: descriptionKey, start: 0, end: 3, replacement: '#21 ', expected: '#re' }))
      inserting
        .resolve(InsertWritingCompletion, reviewing(ReviewMessage.CompletedWritingInsertion({ fieldKey: descriptionKey })))
        .expect(HtmlLocator.role('listbox'))
        .toBeAbsent()
    }),
  )

  it.effect('completes local people in the description too', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(detailOf({ body: '' }))
      const request = { id: 1, kind: 'mention' as const, query: 's' }
      const asked = openEditor(s)
        .type(textbox(), '@s')
        .expectExact(WaitWritingCompletion.make({ fieldKey: descriptionKey, request }))
        .expect(Locator.attr('data-pr-writing-option', 'someone-else'))
        .toExist()
      asked
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: descriptionKey, request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: descriptionKey, request }))
        .resolve(FindWritingCompletion, reviewing(ReviewMessage.WritingCompletionFound({ fieldKey: descriptionKey, request, completion: null })))
        .expect(Locator.attr('data-pr-writing-option', 'someone-else'))
        .toExist()
    }),
  )

  it.effect('sends every quick tick at once with the body it started from, and resolves both writes', () =>
    Effect.gen(function* () {
      const base = '- [ ] One\n- [ ] Two\n'
      const s = yield* sceneWith(detailOf({ body: base }))
      const first = s
        .click(nthCheckbox(0))
        .expectExact(
          EditPullRequestDescription.make({
            pullRequest: target,
            writeId: 1,
            body: '- [x] One\n- [ ] Two\n',
            expectedBody: base,
          }),
        )
        .expect(nthCheckbox(0))
        .toBeChecked(true)
      const second = first.click(nthCheckbox(1)).expect(nthCheckbox(0)).toBeChecked(true).expect(nthCheckbox(1)).toBeChecked(true)
      const writes = pendingWriteArgs(second)
      expect(writes).toEqual([
        { pullRequest: target, writeId: 1, body: '- [x] One\n- [ ] Two\n', expectedBody: base },
        { pullRequest: target, writeId: 2, body: '- [x] One\n- [x] Two\n', expectedBody: '- [x] One\n- [ ] Two\n' },
      ])
      expect(second.pending.filter(entry => entry.command.name === 'pr-cockpit/EditPullRequestDescription')).toHaveLength(2)

      const firstDone = resolveWriteFor(second, writes[0]!, { _tag: 'Done' })
      expect(pendingWriteArgs(firstDone)).toEqual([writes[1]])
      const secondDone = resolveWriteFor(firstDone, writes[1]!, { _tag: 'Done' })
      secondDone.expect(nthCheckbox(0)).toBeChecked(true).expect(nthCheckbox(1)).toBeChecked(true)

      const refreshed = secondDone.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(detailOf({ body: '- [x] One\n- [x] Two\n' })),
        }),
      )
      refreshed.expect(nthCheckbox(0)).toBeChecked(true).expect(nthCheckbox(1)).toBeChecked(true)
    }),
  )

  it.effect('keeps a second tick waiting when it is refused before the first answers, then sends it once', () =>
    Effect.gen(function* () {
      const base = '- [ ] One\n- [ ] Two\n'
      const s = yield* sceneWith(detailOf({ body: base }))
      const ticked = s.click(nthCheckbox(0)).click(nthCheckbox(1)).expect(nthCheckbox(0)).toBeChecked(true).expect(nthCheckbox(1)).toBeChecked(true)
      const writes = pendingWriteArgs(ticked)
      expect(writes).toHaveLength(2)
      const second = writes[1]!
      const first = writes[0]!
      const refusedSecond = ticked.resolve(
        EditPullRequestDescription.make(second),
        gotDescriptionMessage(DescriptionMessage.SucceededEdit({ ...second, output: { _tag: 'ChangedOnForge', current: base } })),
      )
      refusedSecond
        .expect(Locator.attr('data-pr-description-notice'))
        .toBeAbsent()
        .expect(nthCheckbox(0))
        .toBeChecked(true)
        .expect(nthCheckbox(1))
        .toBeChecked(true)
      expect(pendingWriteArgs(refusedSecond)).toEqual([first])
      const firstDone = refusedSecond.resolve(
        EditPullRequestDescription.make(first),
        gotDescriptionMessage(DescriptionMessage.SucceededEdit({ ...first, output: { _tag: 'Done' } })),
      )
      expect(pendingWriteArgs(firstDone)).toEqual([second])
      const secondDone = settleFreshRead(resolveWriteFor(firstDone, second, { _tag: 'Done' }), '- [x] One\n- [x] Two\n')
      secondDone.expect(nthCheckbox(0)).toBeChecked(true).expect(nthCheckbox(1)).toBeChecked(true)
    }),
  )

  it.effect('shows the first failed tick once, not changed on GitHub, when a later tick is refused by the same check', () =>
    Effect.gen(function* () {
      const base = '- [ ] One\n- [ ] Two\n'
      const s = yield* sceneWith(detailOf({ body: base }))
      const ticked = s.click(nthCheckbox(0)).click(nthCheckbox(1)).expect(nthCheckbox(0)).toBeChecked(true).expect(nthCheckbox(1)).toBeChecked(true)
      const writes = pendingWriteArgs(ticked)
      expect(writes).toHaveLength(2)
      const failed = resolveWriteFor(ticked, writes[0]!, { _tag: 'Blocked', message: 'The branch is protected.' })
      failed
        .expect(Locator.attr('data-pr-description-notice'))
        .toHaveAttribute('data-pr-description-notice', 'failed')
        .expect(Locator.attr('data-pr-description-notice'))
        .toHaveText('Could not save the description: The branch is protected.')
        .expect(nthCheckbox(0))
        .toBeChecked(false)
        .expect(nthCheckbox(1))
        .toBeChecked(false)
      const refused = settleFreshRead(resolveWriteFor(failed, writes[1]!, { _tag: 'ChangedOnForge', current: base }), base)
      expect(refused.all(Locator.attr('data-pr-description-notice'))).toHaveLength(1)
      refused
        .expect(Locator.attr('data-pr-description-notice'))
        .toHaveAttribute('data-pr-description-notice', 'failed')
        .expect(Locator.attr('data-pr-description-notice'))
        .toHaveText('Could not save the description: The branch is protected.')
        .expect(description)
        .toHaveText('One Two')
    }),
  )

  it.effect('after a tick fails with the editor open, Save writes what the editor shows compared with the text GitHub has', () =>
    Effect.gen(function* () {
      const base = '- [ ] One\n'
      const s = yield* sceneWith(detailOf({ body: base }))
      const ticked = s.click(nthCheckbox(0)).expect(nthCheckbox(0)).toBeChecked(true)
      const opened = ticked.click(button('Edit description')).resolve(HtmlCommand.Focus, { found: true })
      opened.expect(textbox()).toHaveValue('- [x] One\n')
      const writes = pendingWriteArgs(opened)
      expect(writes).toHaveLength(1)
      const failed = settleFreshRead(resolveWriteFor(opened, writes[0]!, { _tag: 'Blocked', message: 'The branch is protected.' }), base)
      failed
        .expect(textbox())
        .toHaveValue('- [x] One\n')
        .expect(Locator.attr('data-pr-description-failure'))
        .toHaveText('Could not save the description: The branch is protected.')
      const save = failed.click(button('Save')).expectExact(
        EditPullRequestDescription.make({
          pullRequest: target,
          writeId: 2,
          body: '- [x] One\n',
          expectedBody: base,
        }),
      )
      answerDone(save).expect(editor).toBeAbsent()
    }),
  )

  it.effect('opens the editor focused and writable while a tick waits, with Save disabled until it answers', () =>
    Effect.gen(function* () {
      const base = '- [ ] One\n'
      const s = yield* sceneWith(detailOf({ body: base }))
      const ticked = s.click(nthCheckbox(0)).expect(nthCheckbox(0)).toBeChecked(true)
      const opening = ticked.click(button('Edit description'))
      expect(opening.pending.filter(entry => entry.command.name === 'HtmlCommand.focus')).toHaveLength(1)
      const opened = opening.resolve(HtmlCommand.Focus, { found: true })
      opened.expect(textbox()).toBeDisabled(false).expect(button('Save')).toBeDisabled().expect(button('Cancel')).toBeDisabled(false)
      const typed = opened.type(textbox(), '- [x] One\nTyped')
      typed.expect(button('Save')).toBeDisabled()
      const writes = pendingWriteArgs(typed)
      expect(writes).toHaveLength(1)
      const answered = settleFreshRead(resolveWriteFor(typed, writes[0]!, { _tag: 'Done' }), '- [x] One\n')
      answered.expect(editor).toExist().expect(textbox()).toHaveValue('- [x] One\nTyped').expect(button('Save')).toBeDisabled(false)
    }),
  )

  it.effect('puts the box back and says so when a tick is refused', () =>
    Effect.gen(function* () {
      const base = '- [ ] One\n'
      const s = yield* sceneWith(detailOf({ body: base }))
      const ticked = s
        .click(nthCheckbox(0))
        .expect(nthCheckbox(0))
        .toBeChecked(true)
        .expectExact(
          EditPullRequestDescription.make({
            pullRequest: target,
            writeId: 1,
            body: '- [x] One\n',
            expectedBody: base,
          }),
        )
      const refused = answerWrite(ticked, { _tag: 'Blocked', message: 'The branch is protected.' })
      refused
        .expect(nthCheckbox(0))
        .toBeChecked(false)
        .expect(Locator.attr('data-pr-description-notice'))
        .toHaveText('Could not save the description: The branch is protected.')
    }),
  )

  it.effect('on a tick ChangedOnForge puts the box back, warns, shows the new text and writes nothing more', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(detailOf({ body: '- [ ] One\n' }))
      const ticked = s.click(nthCheckbox(0)).expect(nthCheckbox(0)).toBeChecked(true)
      const changed = answerWrite(ticked, { _tag: 'ChangedOnForge', current: '- [ ] One\n- [ ] Added on GitHub\n' })
      changed
        .expect(Locator.attr('data-pr-description-notice'))
        .toHaveAttribute('data-pr-description-notice', 'changed')
        .expect(Locator.attr('data-pr-description-notice'))
        .toHaveText(/The description changed on GitHub\./u)
        .expect(nthCheckbox(0))
        .toBeChecked(false)
      expect(descriptionTextOf(changed)).toContain('One')
      expect(descriptionTextOf(changed)).toContain('Added on GitHub')
      expect(changed.pending.some(entry => entry.command.name === 'pr-cockpit/EditPullRequestDescription')).toBe(false)
    }),
  )

  it.effect('keeps boxes disabled in the editor preview, re-enables them after Cancel, and leaves comment boxes disabled', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith(detailOf({ body: '- [ ] One\n' }))
      const opened = openEditor(s)
        .click(tab('Preview'))
        .expect(HtmlLocator.role('checkbox', { name: 'Not done' }))
        .toBeDisabled()
        .expect(taskCheckbox)
        .toBeAbsent()
      resolveFocusPencil(opened.click(button('Cancel')))
        .expect(taskCheckbox)
        .toBeDisabled(false)

      const detail = detailOf({ body: 'Description' })
      const activity = makePullRequestActivity({
        headSha: detail.headSha,
        comments: [makePullRequestComment({ id: 'comment-1', body: '- [ ] Comment task' })],
      })
      const withComment = yield* sceneWith(detail, activity)
      const conversation = settleActivityRead(withComment.click(button('Discussion')), activity)
      expect(conversation.all(Locator.attr('data-pr-remark')).length).toBeGreaterThan(0)
      conversation
        .expect(Locator.inside(Locator.attr('data-pr-remark', 'comment-1'), HtmlLocator.role('checkbox', { name: 'Not done' })))
        .toBeDisabled()
        .expect(taskCheckbox)
        .toBeAbsent()
    }),
  )
})
