import '../../support/no-network.ts'
import { Component } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { describe, expect, it } from '@effect/vitest'
import { toneClasses } from '@notrecode/web-plugin/highlight-tones'
import { DateTime, Effect, Schema } from 'effect'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import { diffLineKey, quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import { PullRequestFilesUnreadable } from '../../../src/ui/queries/get-pull-request-files.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { DIFF_OPTIONS_MENU_ID } from '../../../src/ui/pull-request-detail/diff-options-menu.ts'
import { KeepDiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-commands.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { LineCommentButtonRef } from '../../../src/ui/pull-request-review/line-comment-button.ts'
import { ViewButtonRef } from '../../../src/ui/pull-request-review/closed-text-view.ts'
import { FileHeadRef } from '../../../src/ui/pull-request-detail/diff-focus-refs.ts'
import { ChosenLineButtonRef } from '../../../src/ui/pull-request-handoff/chosen-lines-view.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  ReadReviewThreadComments,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, changeSize: { additions: 120, deletions: 8, changedFiles: 5 } })

const foundFiles = (files: ReadonlyArray<PullRequestFile>, truncated = false): PullRequestFilesOutput => ({
  _tag: 'Found',
  files: { headSha: detail.headSha, files, truncated },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

interface SceneReads {
  readonly detail?: PullRequestDetail | undefined
  readonly activity?: ReturnType<typeof makePullRequestActivity> | undefined
  readonly drafts?: ReviewDrafts | undefined
}

const summarySceneWith = (diffSettings?: DiffSettings, reads: SceneReads = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
        params: writePullRequestPanelParams(target),
        ...(diffSettings === undefined ? null : { diffSettings }),
      }),
    )
    return settleDetailReads(s, { ...reads, detail: makeFoundDetailPage(reads.detail ?? detail) })
  })

const summaryScene = summarySceneWith()

const filesButton = HtmlLocator.role('button', { name: 'Files changed (5)' })

type Scene = Effect.Success<typeof summaryScene>

const ReadArgs = Schema.Struct({ pullRequest: PullRequestTarget, readSeq: Schema.Int, afterWrite: Schema.Int })

const settleViewedRead = (s: Scene) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    throw new Error('expected a pending viewed-files read')
  }
  const args = Schema.decodeUnknownSync(ReadArgs)(entry.command.args)
  return s.resolve(
    ReadPullRequestViewedFiles.make(args),
    PullRequestDetailPanelMessage.GotViewedFilesMessage({
      message: ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        output: {
          _tag: 'Found',
          viewedFiles: { headSha: detail.headSha, states: {}, truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    }),
  )
}

const tonedFiles = (files: ReadonlyArray<PullRequestFile>) =>
  Effect.map(highlightToneSources(toneSourcesOf(files)), tones => PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones }))

const openedFilesSceneWith = (diffSettings?: DiffSettings, reads: SceneReads = {}) =>
  Effect.map(summarySceneWith(diffSettings, reads), s => settleViewedRead(settleActivityRead(s.click(filesButton), reads.activity)))

const filesSceneWith = (diffSettings: DiffSettings | undefined, files: ReadonlyArray<PullRequestFile>, truncated = false, reads: SceneReads = {}) =>
  Effect.gen(function* () {
    const s = yield* openedFilesSceneWith(diffSettings, reads)

    const read = s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles(files, truncated) }))
    return toneSourcesOf(files).length === 0 ? read : read.resolve(HighlightPullRequestFiles, yield* tonedFiles(files))
  })

const filesScene = (files: ReadonlyArray<PullRequestFile>, truncated = false) => filesSceneWith(undefined, files, truncated)

const openedFilesScene = openedFilesSceneWith()

const inFile = (path: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-diff-file', path), locator)
const openDiffOptionsMenu = (s: Scene) =>
  s.childEmit(Dialog, DIFF_OPTIONS_MENU_ID, DialogEvents.RequestedOpen({ triggerId: null })).expectMount(MoveFocusWithArrows({}))
const closeDiffOptionsMenu = (s: Scene) => s.childEmit(Dialog, DIFF_OPTIONS_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
const hideTestFilesBox = () =>
  Locator.inside(Locator.attr('data-pr-diff-options-menu'), HtmlLocator.role('checkbox', { name: 'Hide test files', hidden: true }))
const expandedOf = (path: string) => inFile(path, Locator.attr('aria-expanded'))
const focused = [HtmlCommand.Focus, { found: true }] as const
const pairOnlyPatch = '@@ -1 +1 @@\n-  const open = false\n+const open = false'
const twoPairsPatch =
  '@@ -1,5 +1,5 @@\n const above = 1\n-  const one = 1\n+const one = 1\n-  const two = 2\n+const two = 2\n const keep = 1\n-const flag = true\n+const flag = false'
const reorderedPatch = '@@ -1,3 +1,3 @@\n const above = 1\n-  alpha\n-beta\n+gamma\n+alpha'
const oldPairPatch = '@@ -1,5 +1,5 @@\n const top = 1\n-  r1\n-  r2\n+ r1\n+ r2\n const keep = 1\n-const flag = true\n+const flag = false'
const stepPatch = '@@ -1,4 +1,4 @@\n const above = 1\n-  const pair = false\n+const pair = false\n const keep = 1\n-const old = 1\n+const next = 2'
const noReviewRights = makePullRequestActivity({ permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false } })
const isBetaRow = (node: Parameters<typeof Locator.textOf>[0]) => node.attrs?.['data-diff-line'] === 'removed' && Locator.textOf(node).includes('beta')
const mixedPairPatch = '@@ -1,3 +1,3 @@\n-  const open = false\n+const open = false\n const keep = 1\n-const flag = true\n+const flag = false'
const quietBox = (kind: 'file' | 'hunk') => Locator.attr('data-diff-whitespace-only', kind)
const hideWhitespaceBox = () =>
  Locator.inside(Locator.attr('data-pr-diff-options-menu'), HtmlLocator.role('checkbox', { name: 'Hide whitespace changes', hidden: true }))
const shiftClick = { button: 0, x: 0, y: 0, shift: true, ctrl: false, alt: false, meta: false, pointerType: 'mouse' } as const
const textbox = (name: string | RegExp) => HtmlLocator.role('textbox', { name })
const focusKeyOf = (s: Scene): string | undefined => {
  const entry = s.current.pending.find(each => each.command.name === 'HtmlCommand.focus')
  const args = entry?.command.args
  if (typeof args !== 'object' || args === null || !('ref' in args)) {
    return undefined
  }
  const ref = args.ref
  if (typeof ref !== 'object' || ref === null || !('key' in ref)) {
    return undefined
  }
  return typeof ref.key === 'string' ? ref.key : undefined
}
const elementOrder = (s: Scene, matches: (node: Parameters<typeof Locator.textOf>[0]) => boolean): number =>
  Locator.elements(s.root).findIndex(node => matches(node))
const receivedDiffSettings = (s: Scene) => (hideWhitespaceChanges: boolean) =>
  s.subscription(
    'diff-settings-changes',
    PullRequestDetailPanelMessage.ReceivedDiffSettings({
      settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges, showFileTree: false, sideBySide: false },
    }),
  )

describe('Pull request panel: files changed', () => {
  it.effect('reads the diffs only once Files changed is pressed, and shows them in place of the summary', () =>
    Effect.gen(function* () {
      const s = yield* summaryScene
      s.expect(HtmlLocator.role('heading', { name: 'Description' })).toExist()

      s.click(filesButton).expectExact(
        ReadPullRequestActivity.make({ pullRequest: target }),
        ReadPullRequestFiles.make({ pullRequest: target }),
        ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 1, afterWrite: 0 }),
      )
      settleActivityRead(s)
        .expect(HtmlLocator.role('status', { name: 'Loading the changed files' }))
        .toExist()
        .expect(HtmlLocator.role('heading', { name: 'Description' }))
        .toBeAbsent()
        .resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([makePullRequestFile()]) }))
        .resolve(HighlightPullRequestFiles, yield* tonedFiles([makePullRequestFile()]))
      settleViewedRead(s)

      expect(s.all(inFile('src/queue.ts', Locator.attr('data-diff-line'))).map(node => [node.attrs?.['data-diff-line'], Locator.textOf(node)])).toEqual([
        ['context', '11const size = 1'],
        ['removed', '2−const open = false'],
        ['added', '2+const open = true'],
      ])
      s.expect(inFile('src/queue.ts', Locator.attr('data-diff-hunk'))).toHaveText('@@ -1,2 +1,2 @@ export const queue')

      s.click(HtmlLocator.role('button', { name: 'Summary' }))
        .expect(HtmlLocator.role('heading', { name: 'Description' }))
        .toExist()
    }),
  )

  it.effect('folds and opens one file or all of them, a large one folded at first', () =>
    Effect.gen(function* () {
      const s = yield* filesScene([makePullRequestFile(), makePullRequestFile({ path: 'pnpm-lock.yaml', additions: 5000 })])
      const patches = () => s.all(Locator.attr('data-diff-patch')).length
      const lockfile = inFile('pnpm-lock.yaml', Locator.attr('aria-expanded'))

      s.expect(lockfile).toHaveAttribute('aria-expanded', 'false')
      expect(patches()).toBe(1)
      s.click(lockfile).expect(lockfile).toHaveAttribute('aria-expanded', 'true')
      expect(patches()).toBe(2)
      s.click(HtmlLocator.role('button', { name: 'Collapse all' }))
      expect(patches()).toBe(0)
      s.click(HtmlLocator.role('button', { name: 'Expand all' }))
      expect(patches()).toBe(2)
    }),
  )

  it.effect('colours each diff line with the page’s highlighter, a removed line in its old side’s grammar', () =>
    Effect.gen(function* () {
      const notes = makePullRequestFile({ path: 'NOTES', patch: '@@ -1 +1 @@\n-const a = 1\n+const a = 2' })
      const s = yield* filesScene([makePullRequestFile(), notes])
      const tones = (path: string) => s.all(inFile(path, Locator.attr('data-tone'))).map(node => [node.attrs?.['data-tone'], Locator.textOf(node)])

      expect(tones('src/queue.ts')).toEqual([
        ['keyword', 'const'],
        ['constant', 'size'],
        ['keyword', '='],
        ['constant', '1'],
        ['keyword', 'const'],
        ['constant', 'open'],
        ['keyword', '='],
        ['constant', 'false'],
        ['keyword', 'const'],
        ['constant', 'open'],
        ['keyword', '='],
        ['constant', 'true'],
      ])
      expect(s.all(inFile('src/queue.ts', Locator.attr('data-tone', 'keyword'))).map(node => node.attrs?.['class'])).toEqual(
        Array.from({ length: 6 }, () => toneClasses.keyword),
      )
      expect(s.all(inFile('src/queue.ts', Locator.attr('data-diff-line'))).map(Locator.textOf)).toEqual([
        '11const size = 1',
        '2−const open = false',
        '2+const open = true',
      ])
      expect(tones('NOTES')).toEqual([])
    }),
  )

  it.effect('draws a line plain once its colours no longer spell it, until the new diff is coloured', () =>
    Effect.gen(function* () {
      const s = yield* filesScene([makePullRequestFile()])
      const pushed = makePullRequestFile({ patch: '@@ -1,2 +1,2 @@ export const queue\n const size = 1\n-const open = false\n+let open = null' })
      const added = inFile('src/queue.ts', Locator.attr('data-diff-line', 'added'))

      settleActivityRead(s.click(HtmlLocator.role('button', { name: 'Summary' })).click(filesButton)).resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([pushed]) }),
      )
      settleViewedRead(s)
      expect(s.all(Locator.inside(added, Locator.attr('data-tone')))).toEqual([])
      s.expect(added).toHaveText('2+let open = null')

      s.resolve(HighlightPullRequestFiles, yield* tonedFiles([pushed]))
      expect(s.all(Locator.inside(added, Locator.attr('data-tone'))).map(Locator.textOf)).toEqual(['let', '=', 'null'])
    }),
  )

  it.effect('names a moved file’s old path and says why a file shows no lines, and when files are left out', () =>
    Effect.gen(function* () {
      const none = { patch: null, additions: 0, deletions: 0 }
      const s = yield* filesScene(
        [
          makePullRequestFile({ ...none, path: 'new.ts', previousPath: 'old.ts', status: 'renamed' }),
          makePullRequestFile({ ...none, path: 'archive.zip', status: 'added' }),
          makePullRequestFile({ ...none, path: 'schema.json', additions: 300 }),
        ],
        true,
      )

      s.expect(inFile('new.ts', Locator.attr('aria-expanded')))
        .toHaveText('old.ts → new.tsrenamed+0−0')
        .expect(inFile('new.ts', Locator.attr('data-diff-status')))
        .toHaveText('renamed')
        .expect(inFile('new.ts', Locator.attr('data-diff-missing')))
        .toHaveText('Moved without changes.')
        .expect(inFile('archive.zip', Locator.attr('data-diff-missing')))
        .toHaveAttribute('data-diff-missing', 'no-text')
        .expect(inFile('schema.json', Locator.attr('data-diff-missing')))
        .toHaveAttribute('data-diff-missing', 'too-large')
        .expect(Locator.attr('data-pr-files-listed'))
        .toHaveText('3 of 5 files')
    }),
  )

  it.effect('reads the diffs again each time it is opened, keeping the last ones when that fails', () =>
    Effect.gen(function* () {
      const s = yield* filesScene([makePullRequestFile()])

      settleActivityRead(s.click(HtmlLocator.role('button', { name: 'Summary' })).click(filesButton))
        .expect(inFile('src/queue.ts', Locator.attr('data-diff-patch')))
        .toExist()
        .resolve(
          ReadPullRequestFiles,
          PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'NOTREcode is not reachable' }) }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The changed files could not be read again: NOTREcode is not reachable')
        .expect(inFile('src/queue.ts', Locator.attr('data-diff-patch')))
        .toExist()
      settleViewedRead(s)
    }),
  )

  it.effect('says when the diffs could not be read at all', () =>
    Effect.gen(function* () {
      const s = yield* openedFilesScene
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: { _tag: 'ForgeRequestFailed', host: ForgeHost.make('github.com'), forgeName: 'GitHub', message: 'answered 502' },
        }),
      )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The changed files could not be read: GitHub could not be read: answered 502')
    }),
  )

  it.effect('offers Diff options before Collapse all, opens its menu and toggles Wrap long lines', () =>
    Effect.gen(function* () {
      const s = yield* filesScene([makePullRequestFile()])
      const diffButton = HtmlLocator.role('button', { name: 'Diff options' })
      const collapseButton = HtmlLocator.role('button', { name: 'Collapse all' })
      const diffNode = diffButton.all(s.root)[0]
      const collapseNode = collapseButton.all(s.root)[0]
      if (diffNode === undefined || collapseNode === undefined) {
        throw new Error('expected both toolbar buttons')
      }
      expect(Locator.elements(s.root).indexOf(diffNode)).toBeLessThan(Locator.elements(s.root).indexOf(collapseNode))

      const patch = inFile('src/queue.ts', Locator.attr('data-diff-patch'))
      const menu = Locator.attr('data-pr-diff-options-menu')
      const wrapBox = Locator.inside(menu, HtmlLocator.role('checkbox', { name: 'Wrap long lines', hidden: true }))
      s.expect(patch).toHaveAttribute('data-diff-wrap', 'on')
      s.childEmit(Dialog, DIFF_OPTIONS_MENU_ID, DialogEvents.RequestedOpen({ triggerId: null })).expectMount(MoveFocusWithArrows({}))
      s.expect(menu)
        .toExist()
        .expect(wrapBox)
        .toBeChecked()
        .expect(HtmlLocator.role('checkbox', { name: 'Hide test files', hidden: true }))
        .toBeAbsent()

      s.click(wrapBox).expect(patch).toHaveAttribute('data-diff-wrap', 'off')
      expect(s.pending.map(entry => [entry.command.name, entry.command.args])).toContainEqual([
        'pr-cockpit/KeepDiffSettings',
        { settings: { wrapLines: false, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false } },
      ])
      s.resolve(KeepDiffSettings, Component.noop).expect(wrapBox).toBeChecked(false)
      s.click(wrapBox).expect(patch).toHaveAttribute('data-diff-wrap', 'on')
      s.resolve(KeepDiffSettings, Component.noop)

      s.childEmit(Dialog, DIFF_OPTIONS_MENU_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
        .expect(menu)
        .toBeAbsent()
    }),
  )

  it.effect('starts with the wrap choice it was opened with', () =>
    Effect.gen(function* () {
      const s = yield* filesSceneWith({ wrapLines: false, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false }, [
        makePullRequestFile(),
      ])
      s.expect(inFile('src/queue.ts', Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-wrap', 'off')
    }),
  )
  it.effect('follows every wrap and hiding change from another panel without writing it back', () =>
    Effect.gen(function* () {
      const s = yield* filesScene([makePullRequestFile(), makePullRequestFile({ path: 'src/queue.test.ts' })])
      const received = (settings: DiffSettings) => s.subscription('diff-settings-changes', PullRequestDetailPanelMessage.ReceivedDiffSettings({ settings }))
      received({ wrapLines: false, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false })
        .expect(inFile('src/queue.ts', Locator.attr('data-diff-patch')))
        .toHaveAttribute('data-diff-wrap', 'off')
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toBe(false)
      received({ wrapLines: false, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false })
        .expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toBeAbsent()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toBe(false)
      received({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false })
        .expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toExist()
        .expect(inFile('src/queue.ts', Locator.attr('data-diff-patch')))
        .toHaveAttribute('data-diff-wrap', 'on')
    }),
  )

  it.effect('follows a whitespace hiding change from another panel, clears Show and never writes back', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch: pairOnlyPatch })
      const s = yield* filesSceneWith({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false }, [file])
      const received = (hideWhitespaceChanges: boolean) =>
        s.subscription(
          'diff-settings-changes',
          PullRequestDetailPanelMessage.ReceivedDiffSettings({
            settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges, showFileTree: false, sideBySide: false },
          }),
        )
      received(true).expect(quietBox('file')).toExist()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toBe(false)
      s.click(Locator.inside(quietBox('file'), HtmlLocator.role('button', { name: 'Show' }))).resolve(...focused)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveText(/const open = false/)
      received(true)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toExist()
      received(false)
        .expect(quietBox('file'))
        .toBeAbsent()
        .expect(inFile(file.path, Locator.attr('data-diff-line', 'removed')))
        .toExist()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toBe(false)
      received(true)
        .expect(quietBox('file'))
        .toExist()
        .expect(inFile(file.path, Locator.attr('data-diff-line', 'removed')))
        .toBeAbsent()
    }),
  )

  it.effect('hides test files, counts the hidden ones with discussions, keeps counts full and Show turns the setting off', () =>
    Effect.gen(function* () {
      const files = [makePullRequestFile(), makePullRequestFile({ path: 'src/queue.test.ts' }), makePullRequestFile({ path: 'src/__mocks__/queue.ts' })]
      const thread = makeReviewThread({ id: 'thread-test', path: 'src/queue.test.ts' })
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        files,
        false,
        {
          activity: makePullRequestActivity({ threads: [thread] }),
        },
      )
      const hidden = Locator.attr('data-pr-test-files-hidden')
      const show = Locator.attr('data-pr-test-files-show')
      s.expect(inFile('src/queue.ts', Locator.attr('data-diff-patch')))
        .toExist()
        .expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-diff-file', 'src/__mocks__/queue.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-files-listed'))
        .toHaveText('3 files')
        .expect(hidden)
        .toHaveText(', 2 test files hidden, 1 with discussions or comments not sent')
        .expect(Locator.attr('data-pr-files-viewed-total'))
        .toHaveAttribute('data-pr-files-viewed-total', '3')
      s.expect(show).toExist()
      s.click(show)
        .expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toExist()
        .expect(Locator.attr('data-diff-file', 'src/__mocks__/queue.ts'))
        .toExist()
        .expect(hidden)
        .toBeAbsent()
      expect(s.pending.map(entry => [entry.command.name, entry.command.args])).toContainEqual([
        'pr-cockpit/KeepDiffSettings',
        { settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false } },
      ])
      s.resolve(KeepDiffSettings, Component.noop)
    }),
  )

  it.effect('offers Hide test files only when the diff has a test file or the setting is on', () =>
    Effect.gen(function* () {
      const plain = yield* filesScene([makePullRequestFile()])
      openDiffOptionsMenu(plain)
      expect(hideTestFilesBox().all(plain.root)).toHaveLength(0)

      const plainKept = yield* filesSceneWith({ wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false }, [
        makePullRequestFile(),
      ])
      openDiffOptionsMenu(plainKept)
      plainKept.expect(hideTestFilesBox()).toBeChecked()

      const withTest = yield* filesScene([makePullRequestFile(), makePullRequestFile({ path: 'src/queue.test.ts' })])
      openDiffOptionsMenu(withTest)
      withTest.expect(hideTestFilesBox()).toBeChecked(false)
      withTest
        .click(hideTestFilesBox())
        .expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toHaveText(', 1 test file hidden')
      withTest.resolve(KeepDiffSettings, Component.noop)
    }),
  )

  it.effect('keeps a hidden test file out of the off-diff notice and sends its draft as usual', () =>
    Effect.gen(function* () {
      const testFile = makePullRequestFile({ path: 'src/queue.test.ts' })
      const anchor = { path: testFile.path, start: null, end: { side: 'new' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(testFile.patch ?? ''), anchor) ?? ''
      const drafts: ReviewDrafts = { comments: [{ anchor, quote, body: 'Why open?' }], texts: [], closedTexts: [], unanswered: [] }
      const files = [makePullRequestFile(), testFile]
      const expectedWrite = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: '',
        comments: [{ anchor, body: 'Why open?' }],
        expectedHeadSha: detail.headSha,
      } as const
      const submittedWith = (hideTestFiles: boolean) =>
        Effect.gen(function* () {
          const s = yield* filesSceneWith(
            { wrapLines: true, hideTestFiles, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
            files,
            false,
            { drafts },
          )

          if (hideTestFiles) {
            s.expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
              .toBeAbsent()
              .expect(Locator.attr('aria-label', 'Your comments on files no longer in this diff'))
              .toBeAbsent()
              .expect(Locator.attr('data-pr-test-files-hidden'))
              .toHaveText(', 1 test file hidden, 1 with discussions or comments not sent')
            s.expect(Locator.attr('data-pr-review-bar')).toHaveText('1 comment in your review, not sent yet.')
          }
          s.click(HtmlLocator.role('button', { name: 'Submit review (1)' }))
          s.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
          const args = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')?.command.args
          expect(args).toEqual({ pullRequest: target, write: expectedWrite })
          s.resolve(
            WritePullRequestReview,
            PullRequestDetailPanelMessage.GotReviewMessage({
              message: ReviewMessage.SucceededWriteReview({
                pullRequest: target,
                write: expectedWrite,
                output: { _tag: 'Unconfirmed', message: 'Not confirmed' },
              }),
            }),
          )
          return args
        })
      expect(yield* submittedWith(true)).toEqual(yield* submittedWith(false))
    }),
  )

  it.effect('keeps a test file whose comment box is open shown while hiding is on', () =>
    Effect.gen(function* () {
      const testFile = makePullRequestFile({ path: 'src/queue.test.ts' })
      const anchor = { path: testFile.path, start: null, end: { side: 'new' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(testFile.patch ?? ''), anchor) ?? ''
      const field = { _tag: 'Line' as const, anchor, quote }
      const drafts: ReviewDrafts = { comments: [], texts: [{ field, text: 'A comment being typed.' }], closedTexts: [], unanswered: [] }
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [makePullRequestFile(), testFile],
        false,
        {
          drafts,
        },
      )
      s.expect(Locator.attr('data-diff-file', 'src/queue.test.ts')).toExist().expect(Locator.attr('data-pr-test-files-hidden')).toBeAbsent()
      s.click(
        Locator.inside(
          Locator.inside(Locator.attr('data-diff-file', 'src/queue.test.ts'), Locator.attr('data-pr-review-form', 'Line')),
          HtmlLocator.role('button', { name: 'Cancel' }),
        ),
      )
        .expect(Locator.attr('data-pr-review-form', 'Line'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-diff-file', 'src/queue.test.ts'), Locator.attr('data-pr-closed-text', 'comment')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-diff-file', 'src/queue.test.ts'), Locator.attr('data-pr-closed-text', 'comment')))
        .toHaveText(/A comment being typed\./u)
      s.click(Locator.attr('data-pr-discard-closed'))
        .resolve(...focused)
        .expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toHaveText(', 1 test file hidden')
    }),
  )

  it.effect('keeps a test file shown while a later comment in its thread is being edited with hiding on', () =>
    Effect.gen(function* () {
      const testFile = makePullRequestFile({ path: 'src/queue.test.ts' })
      const thread = makeReviewThread({
        id: 'thread-test',
        path: testFile.path,
        comments: [makePullRequestComment({ id: 'first' })],
        nextCommentsCursor: 'c1',
      })
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [makePullRequestFile(), testFile],
        false,
        {
          activity: makePullRequestActivity({ threads: [thread] }),
        },
      )
      const later = makePullRequestComment({ id: 'later', body: 'It drains hourly.', viewerCanEdit: true })
      s.click(Locator.inside(Locator.attr('data-pr-thread', 'thread-test'), HtmlLocator.role('button', { name: 'Load more comments' })))
        .expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-test', cursor: 'c1' }))
        .resolve(
          ReadReviewThreadComments,
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.SucceededReadThreadComments({
              threadId: 'thread-test',
              cursor: 'c1',
              output: { _tag: 'Found', page: { comments: [later], nextCommentsCursor: null } },
            }),
          }),
        )
      s.click(Locator.inside(Locator.attr('data-pr-remark', 'later'), HtmlLocator.role('button', { name: 'Edit' }))).resolve(...focused)
      const editBox = Locator.inside(Locator.attr('data-diff-file', testFile.path), HtmlLocator.role('textbox', { name: 'Edit your comment' }))
      s.expect(editBox).toHaveValue('It drains hourly.')
      s.subscription(
        'diff-settings-changes',
        PullRequestDetailPanelMessage.ReceivedDiffSettings({
          settings: { wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        }),
      )
      s.expect(Locator.attr('data-diff-file', testFile.path)).toExist().expect(editBox).toHaveValue('It drains hourly.')
      s.expect(Locator.attr('data-pr-test-files-hidden')).toBeAbsent()
    }),
  )

  it.effect('counts a hidden test file holding an unsent edit of a later thread comment', () =>
    Effect.gen(function* () {
      const testFile = makePullRequestFile({ path: 'src/queue.test.ts' })
      const thread = makeReviewThread({
        id: 'thread-test',
        path: testFile.path,
        comments: [makePullRequestComment({ id: 'first' })],
        nextCommentsCursor: 'c1',
      })
      const drafts: ReviewDrafts = {
        comments: [],
        texts: [],
        closedTexts: [],
        unanswered: [{ _tag: 'EditComment', commentId: 'later', place: 'thread', body: 'Edited' }],
      }
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [makePullRequestFile(), testFile],
        false,
        {
          activity: makePullRequestActivity({ threads: [thread] }),
          drafts,
        },
      )
      const later = makePullRequestComment({ id: 'later', body: 'It drains hourly.', viewerCanEdit: true })
      s.click(Locator.inside(Locator.attr('data-pr-thread', 'thread-test'), HtmlLocator.role('button', { name: 'Load more comments' })))
        .expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-test', cursor: 'c1' }))
        .resolve(
          ReadReviewThreadComments,
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.SucceededReadThreadComments({
              threadId: 'thread-test',
              cursor: 'c1',
              output: { _tag: 'Found', page: { comments: [later], nextCommentsCursor: null } },
            }),
          }),
        )
      s.subscription(
        'diff-settings-changes',
        PullRequestDetailPanelMessage.ReceivedDiffSettings({
          settings: { wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        }),
      )
      s.expect(Locator.attr('data-diff-file', testFile.path))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toHaveText(', 1 test file hidden, 1 with discussions or comments not sent')
    }),
  )

  it.effect('keeps a test file drawn for a kept draft whose lines are gone, and hides it once removed so the review can be sent', () =>
    Effect.gen(function* () {
      const testFile = makePullRequestFile({ path: 'src/queue.test.ts' })
      const liveAnchor = { path: testFile.path, start: null, end: { side: 'new' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(testFile.patch ?? ''), liveAnchor) ?? ''
      const anchor = { path: testFile.path, start: null, end: { side: 'new' as const, line: 40 } }
      const drafts: ReviewDrafts = {
        comments: [{ anchor, quote, body: 'This old line is gone.' }],
        texts: [],
        closedTexts: [],
        unanswered: [],
      }
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [makePullRequestFile(), testFile],
        false,
        {
          drafts,
        },
      )
      const card = Locator.inside(Locator.attr('data-diff-file', testFile.path), Locator.attr('data-pr-kept-comment', 'missing'))
      const remove = Locator.inside(card, HtmlLocator.role('button', { name: 'Remove' }))
      const submit = Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role('button', { name: 'Submit review', hidden: true }))
      const cancel = Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role('button', { name: 'Cancel', hidden: true }))
      s.expect(Locator.attr('data-diff-file', testFile.path)).toExist()
      s.expect(card).toHaveText(/This old line is gone\./u)
      s.expect(remove).toExist()
      s.expect(Locator.attr('data-pr-test-files-hidden')).toBeAbsent()

      s.click(HtmlLocator.role('button', { name: 'Submit review (1)' }))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(submit).toBeDisabled()
      s.click(cancel)

      s.click(remove)
        .expect(Locator.attr('data-diff-file', testFile.path))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toHaveText(', 1 test file hidden')
      const write = {
        _tag: 'SubmitReview',
        verdict: 'approve',
        body: '',
        comments: [],
        expectedHeadSha: detail.headSha,
      } as const
      s.click(HtmlLocator.role('button', { name: 'Submit review' }))
      s.expect(submit).toBeDisabled(false)
      s.click(submit)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(
          WritePullRequestReview,
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'Not confirmed' } }),
          }),
        )
    }),
  )

  it.effect('reveals the hidden test file a comment asks for, open and reached, keeping the setting on and the other tests hidden', () =>
    Effect.gen(function* () {
      const first = makePullRequestFile({ path: 'src/first.test.ts' })
      const second = makePullRequestFile({ path: 'src/second.test.ts' })
      const anchor = { path: first.path, start: null, end: { side: 'new' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(first.patch ?? ''), anchor) ?? ''
      const field = { _tag: 'Line' as const, anchor, quote }
      const drafts: ReviewDrafts = {
        comments: [{ anchor, quote, body: 'Why open?' }],
        texts: [{ field, text: 'Why open by default?' }],
        closedTexts: [],
        unanswered: [],
      }
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [makePullRequestFile(), first, second],
        false,
        {
          drafts,
        },
      )
      const focused = [HtmlCommand.Focus, { found: true }] as const
      s.expect(Locator.attr('data-diff-file', first.path)).toExist().expect(Locator.attr('data-diff-file', second.path)).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Submit review (1)' }))
      s.click(Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role('button', { name: 'Go to the comment', hidden: true })))
        .resolve(...focused)
        .expect(Locator.attr('data-pr-submit-review'))
        .toBeAbsent()
      s.click(
        Locator.inside(
          Locator.inside(Locator.attr('data-diff-file', first.path), Locator.attr('data-pr-review-form', 'Line')),
          HtmlLocator.role('button', { name: 'Cancel' }),
        ),
      )
        .expect(Locator.attr('data-diff-file', first.path))
        .toExist()
        .expect(Locator.attr('data-diff-file', second.path))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toHaveText(', 1 test file hidden')
    }),
  )

  it.effect('folds only the files drawn, and keeps every fold when hiding changes', () =>
    Effect.gen(function* () {
      const big = makePullRequestFile({ path: 'src/big.ts', additions: 5000 })
      const testFile = makePullRequestFile({ path: 'src/queue.test.ts' })
      const s = yield* filesScene([makePullRequestFile(), big, testFile])
      s.expect(expandedOf('src/queue.ts'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(expandedOf('src/big.ts'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(expandedOf('src/queue.test.ts'))
        .toHaveAttribute('aria-expanded', 'true')
      s.click(expandedOf('src/queue.test.ts')).expect(expandedOf('src/queue.test.ts')).toHaveAttribute('aria-expanded', 'false')
      openDiffOptionsMenu(s)
      s.click(hideTestFilesBox()).expect(Locator.attr('data-diff-file', 'src/queue.test.ts')).toBeAbsent()
      s.resolve(KeepDiffSettings, Component.noop)
      closeDiffOptionsMenu(s)
      s.click(HtmlLocator.role('button', { name: 'Collapse all' }))
        .expect(expandedOf('src/queue.ts'))
        .toHaveAttribute('aria-expanded', 'false')
      s.click(HtmlLocator.role('button', { name: 'Expand all' }))
        .expect(expandedOf('src/queue.ts'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(expandedOf('src/big.ts'))
        .toHaveAttribute('aria-expanded', 'true')
      s.click(Locator.attr('data-pr-test-files-show')).expect(expandedOf('src/queue.test.ts')).toHaveAttribute('aria-expanded', 'false')
      s.resolve(KeepDiffSettings, Component.noop)
    }),
  )

  it.effect('says when every changed file is a test file, with a Show button and never an empty list', () =>
    Effect.gen(function* () {
      const files = [makePullRequestFile({ path: 'src/a.test.ts' }), makePullRequestFile({ path: 'tests/b.spec.ts' })]
      const s = yield* filesSceneWith({ wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false }, files)
      s.expect(Locator.attr('data-pr-test-files-all-hidden'))
        .toHaveText('All 2 changed files are test files, hidden.Show')
        .expect(Locator.attr('data-pr-files-empty'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-files-listed'))
        .toHaveText('2 files')
      s.click(Locator.inside(Locator.attr('data-pr-test-files-all-hidden'), HtmlLocator.role('button', { name: 'Show' })))
        .expect(Locator.attr('data-pr-test-files-all-hidden'))
        .toBeAbsent()
        .expect(Locator.attr('data-diff-file', 'src/a.test.ts'))
        .toExist()
        .expect(Locator.attr('data-diff-file', 'tests/b.spec.ts'))
        .toExist()
      s.resolve(KeepDiffSettings, Component.noop)
    }),
  )

  it.effect('offers Hide whitespace changes for every diff and remembers the toggled choice', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch: pairOnlyPatch })
      const s = yield* filesScene([file])
      openDiffOptionsMenu(s)
      const box = hideWhitespaceBox()
      s.expect(box).toExist()
      s.expect(box).toBeChecked(false)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toExist()
      s.click(box)
      s.expect(quietBox('file')).toExist()
      s.expect(quietBox('file')).toHaveText(/Only whitespace changes here/)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toBeAbsent()
      expect(s.pending.map(entry => [entry.command.name, entry.command.args])).toContainEqual([
        'pr-cockpit/KeepDiffSettings',
        { settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false } },
      ])
      s.resolve(KeepDiffSettings, Component.noop).expect(box).toBeChecked(true)
      s.click(Locator.inside(quietBox('file'), HtmlLocator.role('button', { name: 'Show' })))
        .expect(quietBox('file'))
        .toBeAbsent()
        .expect(inFile(file.path, Locator.attr('data-diff-line', 'removed')))
        .toHaveText(/const open = false/)
        .expect(inFile(file.path, Locator.attr('data-diff-line', 'added')))
        .toHaveText(/const open = false/)
        .resolve(...focused)
      s.click(box)
      s.resolve(KeepDiffSettings, Component.noop).expect(box).toBeChecked(false)
      s.click(box)
      s.resolve(KeepDiffSettings, Component.noop).expect(box).toBeChecked(true)
      s.expect(quietBox('file')).toExist()
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toBeAbsent()
      closeDiffOptionsMenu(s)
    }),
  )

  it.effect('toggles Hide whitespace changes from the keyboard', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch: pairOnlyPatch })
      const s = yield* filesScene([file])
      openDiffOptionsMenu(s)
      const box = hideWhitespaceBox()
      s.change(box, { checked: true }).expect(quietBox('file')).toExist()
      s.resolve(KeepDiffSettings, Component.noop)
      s.expect(box).toBeChecked(true)
      closeDiffOptionsMenu(s)
    }),
  )

  it.effect('reduces a whitespace-only hunk and a whitespace-only file to quiet rows with Show', () =>
    Effect.gen(function* () {
      const mixed = makePullRequestFile({
        path: 'src/mixed.ts',
        patch: `${pairOnlyPatch}\n@@ -10 +10 @@\n-const old = 1\n+const next = 2`,
      })
      const mixedScene = yield* filesSceneWith({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }, [
        mixed,
      ])
      const quietHunk = quietBox('hunk')
      mixedScene.expect(Locator.attr('data-diff-hunk-block')).toExist()
      mixedScene.expect(quietHunk).toHaveText(/Only whitespace changes here/)
      mixedScene.expect(inFile(mixed.path, Locator.attr('data-diff-line', 'context'))).toBeAbsent()
      mixedScene.expect(inFile(mixed.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const old = 1/)
      mixedScene.click(Locator.inside(quietHunk, HtmlLocator.role('button', { name: 'Show' }))).resolve(...focused)
      mixedScene.expect(quietHunk).toBeAbsent()
      expect(
        mixedScene
          .all(inFile(mixed.path, Locator.attr('data-diff-line', 'removed')))
          .map(Locator.textOf)
          .join('\n'),
      ).toContain('const open = false')
      expect(
        mixedScene
          .all(inFile(mixed.path, Locator.attr('data-diff-line', 'added')))
          .map(Locator.textOf)
          .join('\n'),
      ).toContain('const open = false')
      expect(mixedScene.pending.some(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toBe(false)

      const whole = makePullRequestFile({
        path: 'src/whole.ts',
        patch: '@@ -1 +1 @@\n-  a\n+a\n@@ -10 +10 @@\n-\tb\n+b',
      })
      const wholeScene = yield* filesSceneWith({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }, [
        whole,
      ])
      const quietFile = quietBox('file')
      wholeScene.expect(quietFile).toHaveText(/Only whitespace changes here/)
      wholeScene.expect(Locator.attr('data-diff-hunk-block')).toBeAbsent()
      wholeScene.expect(Locator.attr('data-diff-missing')).toBeAbsent()
      wholeScene.expect(Locator.attr('data-pr-files-empty')).toBeAbsent()
      wholeScene.click(Locator.inside(quietFile, HtmlLocator.role('button', { name: 'Show' }))).resolve(...focused)
      wholeScene.expect(quietFile).toBeAbsent()
      wholeScene.expect(Locator.attr('data-diff-hunk-block')).toHaveCount(2)
      wholeScene.expect(Locator.attr('data-diff-line', 'removed')).toHaveCount(2)
      wholeScene.expect(Locator.attr('data-diff-line', 'added')).toHaveCount(2)
    }),
  )

  it.effect('keeps an open comment box and chosen lines when whitespace hiding turns on', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/pair.ts', patch: pairOnlyPatch })
      const boxed = yield* filesSceneWith({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false }, [
        file,
      ])
      boxed.click(HtmlLocator.role('button', { name: 'Comment on removed line 1' })).resolve(...focused)
      boxed.type(textbox('Comment on removed line 1'), 'Why old?')
      receivedDiffSettings(boxed)(true)
      boxed.expect(quietBox('file')).toBeAbsent()
      boxed.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      boxed.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveText(/const open = false/)
      boxed.expect(inFile(file.path, Locator.attr('data-pr-review-form', 'Line'))).toExist()
      boxed.expect(textbox('Comment on removed line 1')).toHaveValue('Why old?')
      boxed.expect(Locator.attr('data-diff-commented')).toHaveCount(1)

      const noReview = makePullRequestActivity({
        permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false },
      })
      const chosen = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [file],
        false,
        {
          activity: noReview,
        },
      )
      chosen.click(HtmlLocator.role('button', { name: 'Choose line 1' })).resolve(...focused)
      const bar = Locator.attr('data-pr-chosen-lines-bar')
      chosen.expect(bar).toExist()
      receivedDiffSettings(chosen)(true)
      chosen.expect(quietBox('file')).toBeAbsent()
      chosen.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      chosen.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveText(/const open = false/)
      chosen.expect(bar).toExist()
      chosen.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveAttribute('data-diff-commented', '')
    }),
  )

  it.effect('draws threads on the old and new side of a hidden pair under the line that stands for it', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/pair.ts', patch: pairOnlyPatch })
      const thread = (id: string, side: 'old' | 'new', body: string) =>
        makeReviewThread({ id, path: file.path, side, line: 1, comments: [makePullRequestComment({ id: `${id}-comment`, body })] })
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false },
        [file],
        false,
        {
          activity: makePullRequestActivity({ threads: [thread('thread-old', 'old', 'The old side?'), thread('thread-new', 'new', 'The new side?')] }),
        },
      )
      s.expect(quietBox('file')).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveText(/const open = false/)
      s.expect(inFile(file.path, Locator.attr('data-pr-thread', 'thread-old'))).toHaveText(/The old side\?/)
      s.expect(inFile(file.path, Locator.attr('data-pr-thread', 'thread-new'))).toHaveText(/The new side\?/)
      s.expect(Locator.attr('data-diff-under-line')).toHaveCount(2)
    }),
  )

  it.effect('draws a kept draft on a hidden pair under the line that stands for it', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/pair.ts', patch: pairOnlyPatch })
      const anchor = { path: file.path, start: null, end: { side: 'old' as const, line: 1 } }
      const quote = quotedLinesAt(parseUnifiedPatch(pairOnlyPatch), anchor) ?? ''
      const drafts: ReviewDrafts = { comments: [{ anchor, quote, body: 'Why was this removed?' }], texts: [], closedTexts: [], unanswered: [] }
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false },
        [file],
        false,
        { drafts },
      )
      s.expect(quietBox('file')).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      s.expect(inFile(file.path, Locator.attr('data-pr-kept-comment', 'placed'))).toHaveText(/Why was this removed\?/)
    }),
  )

  it.effect('sends the same comment for one line and for several lines with hiding whitespace on and off', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch: mixedPairPatch })
      const submitted = (hideWhitespaceChanges: boolean, several: boolean) =>
        Effect.gen(function* () {
          const s = yield* filesSceneWith({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges, showFileTree: false, sideBySide: false }, [file])

          s.click(HtmlLocator.role('button', { name: 'Comment on line 1' })).resolve(...focused)
          s.type(textbox('Comment on line 1'), 'Why open?')
          if (several) {
            s.fire(HtmlLocator.role('button', { name: 'Comment on line 2' }), 'click', shiftClick).resolve(...focused)
            s.expect(textbox('Comment on lines 1 to 2')).toHaveValue('Why open?')
          }
          s.click(HtmlLocator.role('button', { name: 'Add to review' }))
          s.click(HtmlLocator.role('button', { name: 'Submit review (1)' }))
          s.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
          const args = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')?.command.args
          const write = {
            _tag: 'SubmitReview',
            verdict: 'comment',
            body: '',
            comments: [
              {
                anchor: several
                  ? { path: file.path, start: { side: 'new' as const, line: 1 }, end: { side: 'new' as const, line: 2 } }
                  : { path: file.path, start: null, end: { side: 'new' as const, line: 1 } },
                body: 'Why open?',
              },
            ],
            expectedHeadSha: detail.headSha,
          } as const
          expect(args).toEqual({ pullRequest: target, write })
          s.resolve(
            WritePullRequestReview,
            PullRequestDetailPanelMessage.GotReviewMessage({
              message: ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'Not confirmed' } }),
            }),
          )
          return args
        })
      expect(yield* submitted(true, false)).toEqual(yield* submitted(false, false))
      expect(yield* submitted(true, true)).toEqual(yield* submitted(false, true))
    }),
  )

  it.effect('shows the real removed and added lines on Show and focuses the first line button, or the file heading when there is none', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch: pairOnlyPatch })
      const settings = { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }
      const s = yield* filesSceneWith(settings, [file])
      s.expect(quietBox('file')).toExist()
      s.click(Locator.inside(quietBox('file'), HtmlLocator.role('button', { name: 'Show' })))
      s.expect(quietBox('file')).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveText(/const open = false/)
      expect(focusKeyOf(s)).toBe(LineCommentButtonRef.at(diffLineKey(file.path, { side: 'old', line: 1 })).key)
      s.resolve(HtmlCommand.Focus, { found: false })
      expect(focusKeyOf(s)).toBe(FileHeadRef.at(file.path).key)
      s.resolve(...focused)

      const merged = makePullRequestDetail({
        number: 7,
        state: 'merged',
        mergedAt: '2026-12-14T00:00:00Z',
        changeSize: { additions: 120, deletions: 8, changedFiles: 5 },
      })
      const plain = yield* filesSceneWith(settings, [file], false, { detail: merged, activity: noReviewRights })
      plain.click(Locator.inside(quietBox('file'), HtmlLocator.role('button', { name: 'Show' })))
      plain.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      expect(focusKeyOf(plain)).toBe(FileHeadRef.at(file.path).key)
      plain.resolve(...focused)
    }),
  )

  it.effect('marks only the pairs a range covers by their new side, or by their old side when the range ends there', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/mixed.ts', patch: twoPairsPatch })
      const settings = { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }
      const boxed = yield* filesSceneWith(settings, [file])
      boxed.click(HtmlLocator.role('button', { name: 'Comment on line 1' })).resolve(...focused)
      boxed.fire(HtmlLocator.role('button', { name: 'Comment on line 2' }), 'click', shiftClick).resolve(...focused)
      const boxMarked = boxed
        .all(inFile(file.path, Locator.attr('data-diff-commented')))
        .map(Locator.textOf)
        .join('\n')
      expect(boxed.all(inFile(file.path, Locator.attr('data-diff-commented')))).toHaveLength(2)
      expect(boxMarked).toContain('const above = 1')
      expect(boxMarked).toContain('const one = 1')
      expect(boxMarked).not.toContain('const two = 2')

      const chosen = yield* filesSceneWith(settings, [file], false, { activity: noReviewRights })
      chosen.click(HtmlLocator.role('button', { name: 'Choose line 1' })).resolve(...focused)
      chosen.fire(HtmlLocator.role('button', { name: 'Choose line 2' }), 'click', shiftClick).resolve(...focused)
      const chosenMarked = chosen
        .all(inFile(file.path, Locator.attr('data-diff-commented')))
        .map(Locator.textOf)
        .join('\n')
      expect(chosen.all(inFile(file.path, Locator.attr('data-diff-commented')))).toHaveLength(2)
      expect(chosenMarked).toContain('const above = 1')
      expect(chosenMarked).toContain('const one = 1')
      expect(chosenMarked).not.toContain('const two = 2')

      const dragged = yield* filesSceneWith(settings, [file])
      const dragKey = `line-drag:"${file.path}",${JSON.stringify('new')},1`
      dragged
        .fire(HtmlLocator.role('button', { name: 'Comment on line 1' }), 'pointerdown', { ...shiftClick, shift: false })
        .expect(Locator.attr('data-diff-dragging'))
        .toExist()
      dragged.subscription(dragKey, reviewing(ReviewMessage.MovedLineDrag({ ref: { side: 'new', line: 2 } })))
      const dragMarked = dragged
        .all(inFile(file.path, Locator.attr('data-diff-commented')))
        .map(Locator.textOf)
        .join('\n')
      expect(dragged.all(inFile(file.path, Locator.attr('data-diff-commented')))).toHaveLength(2)
      expect(dragMarked).toContain('const above = 1')
      expect(dragMarked).toContain('const one = 1')
      expect(dragMarked).not.toContain('const two = 2')
      dragged.expect(inFile(file.path, Locator.attr('data-drag-target'))).toExist()
    }),
  )

  it.effect('puts the chosen bar, the comment box and the kept comment under the last marked row as drawn', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/order.ts', patch: reorderedPatch })
      const settings = { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }
      const chosen = yield* filesSceneWith(settings, [file], false, { activity: noReviewRights })
      chosen.click(HtmlLocator.role('button', { name: 'Choose line 1' })).resolve(...focused)
      chosen.fire(HtmlLocator.role('button', { name: 'Choose line 3' }), 'click', shiftClick).resolve(...focused)
      const betaAt = elementOrder(chosen, isBetaRow)
      const barAt = elementOrder(chosen, node => node.attrs?.['data-pr-chosen-lines-bar'] !== undefined)
      expect(betaAt).toBeGreaterThanOrEqual(0)
      expect(barAt).toBeGreaterThan(betaAt)

      const boxed = yield* filesSceneWith(settings, [file])
      boxed.click(HtmlLocator.role('button', { name: 'Comment on line 1' })).resolve(...focused)
      boxed.fire(HtmlLocator.role('button', { name: 'Comment on line 3' }), 'click', shiftClick).resolve(...focused)
      expect(elementOrder(boxed, node => node.attrs?.['data-pr-review-form'] === 'Line')).toBeGreaterThan(elementOrder(boxed, isBetaRow))

      const anchor = { path: file.path, start: { side: 'new' as const, line: 1 }, end: { side: 'new' as const, line: 3 } }
      const quote = quotedLinesAt(parseUnifiedPatch(reorderedPatch), anchor) ?? ''
      const drafts: ReviewDrafts = { comments: [{ anchor, quote, body: 'Why reorder?' }], texts: [], closedTexts: [], unanswered: [] }
      const kept = yield* filesSceneWith(settings, [file], false, { drafts })
      expect(elementOrder(kept, node => node.attrs?.['data-pr-kept-comment'] !== undefined)).toBeGreaterThan(elementOrder(kept, isBetaRow))
    }),
  )

  it.effect('steps Line above and Line below over drawn rows while hiding whitespace, never over the hidden half of a pair', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/step.ts', patch: stepPatch })
      const settings = { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }
      const below = yield* filesSceneWith(settings, [file])
      below.click(HtmlLocator.role('button', { name: 'Comment on line 1' })).resolve(...focused)
      below.click(HtmlLocator.role('button', { name: 'Line below' })).resolve(...focused)
      below.expect(Locator.attr('data-pr-review-label')).toHaveText('Lines 1 to 2')

      const above = yield* filesSceneWith(settings, [file])
      above.click(HtmlLocator.role('button', { name: 'Comment on line 2' })).resolve(...focused)
      above.click(HtmlLocator.role('button', { name: 'Line above' })).resolve(...focused)
      above.expect(Locator.attr('data-pr-review-label')).toHaveText('Lines 1 to 2')

      const chosen = yield* filesSceneWith(settings, [file], false, { activity: noReviewRights })
      chosen.click(HtmlLocator.role('button', { name: 'Choose line 1' })).resolve(...focused)
      chosen.click(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), HtmlLocator.role('button', { name: 'Line below' }))).resolve(...focused)
      chosen.expect(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Lines 1 to 2')
    }),
  )

  it.effect('keeps a whitespace-only hunk shown after closing the box or clearing the choice that held it', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/pair.ts', patch: pairOnlyPatch })
      const boxed = yield* filesSceneWith({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false }, [
        file,
      ])
      boxed.click(HtmlLocator.role('button', { name: 'Comment on removed line 1' })).resolve(...focused)
      boxed.type(textbox('Comment on removed line 1'), 'Why old?')
      receivedDiffSettings(boxed)(true)
      boxed.expect(Locator.attr('data-pr-review-form', 'Line')).toExist()
      boxed.click(Locator.inside(Locator.attr('data-pr-review-form', 'Line'), HtmlLocator.role('button', { name: 'Cancel' })))
      boxed.expect(Locator.attr('data-pr-review-form', 'Line')).toBeAbsent()
      boxed.expect(quietBox('file')).toBeAbsent()
      boxed.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      boxed.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveText(/const open = false/)

      const chosen = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [file],
        false,
        {
          activity: noReviewRights,
        },
      )
      chosen.click(HtmlLocator.role('button', { name: 'Choose line 1' })).resolve(...focused)
      receivedDiffSettings(chosen)(true)
      chosen.expect(Locator.attr('data-pr-chosen-lines-bar')).toExist()
      chosen.click(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), HtmlLocator.role('button', { name: 'Clear' }))).resolve(...focused)
      chosen.expect(Locator.attr('data-pr-chosen-lines-bar')).toBeAbsent()
      chosen.expect(quietBox('file')).toBeAbsent()
      chosen.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const open = false/)
      chosen.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveText(/const open = false/)
    }),
  )

  it.effect('reaches the removed line of the next matched pair from an old-side box or choice, above and below', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/pairs.ts', patch: oldPairPatch })
      const boxedBelow = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [file],
      )
      boxedBelow.click(HtmlLocator.role('button', { name: 'Comment on removed line 2' })).resolve(...focused)
      receivedDiffSettings(boxedBelow)(true)
      boxedBelow.click(HtmlLocator.role('button', { name: 'Line below' })).resolve(...focused)
      boxedBelow.expect(Locator.attr('data-pr-review-label')).toHaveText('Removed lines 2 to 3')
      const belowOrder = Locator.elements(boxedBelow.root)
      const pair2At = belowOrder.findIndex(node => node.attrs?.['data-diff-row-line'] === '3' && node.attrs?.['data-diff-line'] === 'context')
      const formAt = belowOrder.findIndex(node => node.attrs?.['data-pr-review-form'] === 'Line')
      expect(pair2At).toBeGreaterThanOrEqual(0)
      expect(formAt).toBeGreaterThan(pair2At)

      const boxedAbove = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [file],
      )
      boxedAbove.click(HtmlLocator.role('button', { name: 'Comment on removed line 3' })).resolve(...focused)
      receivedDiffSettings(boxedAbove)(true)
      boxedAbove.click(HtmlLocator.role('button', { name: 'Line above' })).resolve(...focused)
      boxedAbove.expect(Locator.attr('data-pr-review-label')).toHaveText('Removed lines 2 to 3')
      const aboveOrder = Locator.elements(boxedAbove.root)
      expect(aboveOrder.findIndex(node => node.attrs?.['data-pr-review-form'] === 'Line')).toBeGreaterThan(
        aboveOrder.findIndex(node => node.attrs?.['data-diff-row-line'] === '3' && node.attrs?.['data-diff-line'] === 'context'),
      )

      const chosenBelow = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [file],
        false,
        {
          activity: noReviewRights,
        },
      )
      chosenBelow.click(HtmlLocator.role('button', { name: 'Choose removed line 2' })).resolve(...focused)
      receivedDiffSettings(chosenBelow)(true)
      chosenBelow.click(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), HtmlLocator.role('button', { name: 'Line below' }))).resolve(...focused)
      chosenBelow
        .expect(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), Locator.attr('data-pr-chosen-lines-label')))
        .toHaveText('Removed lines 2 to 3')

      const chosenAbove = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [file],
        false,
        {
          activity: noReviewRights,
        },
      )
      chosenAbove.click(HtmlLocator.role('button', { name: 'Choose removed line 3' })).resolve(...focused)
      receivedDiffSettings(chosenAbove)(true)
      chosenAbove.click(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), HtmlLocator.role('button', { name: 'Line above' }))).resolve(...focused)
      chosenAbove
        .expect(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), Locator.attr('data-pr-chosen-lines-label')))
        .toHaveText('Removed lines 2 to 3')

      const cleared = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [file],
        false,
        {
          activity: noReviewRights,
        },
      )
      cleared.click(HtmlLocator.role('button', { name: 'Choose removed line 2' })).resolve(...focused)
      receivedDiffSettings(cleared)(true)
      cleared.click(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), HtmlLocator.role('button', { name: 'Line below' }))).resolve(...focused)
      cleared.expect(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Removed lines 2 to 3')
      cleared.click(Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), HtmlLocator.role('button', { name: 'Clear' })))
      expect(focusKeyOf(cleared)).toBe(ChosenLineButtonRef.at(diffLineKey(file.path, { side: 'new', line: 3 })).key)
      cleared.resolve(...focused)
    }),
  )

  it.effect('keeps a cancelled line comment as unfinished, reopens it with Continue and the +, and discards it with focus back on the line button', () =>
    Effect.gen(function* () {
      const s = yield* filesScene([makePullRequestFile()])
      const line2 = HtmlLocator.role('button', { name: 'Comment on line 2' })
      const box = textbox('Comment on line 2')
      const closed = Locator.attr('data-pr-closed-text', 'comment')
      const discard = Locator.inside(closed, HtmlLocator.role('button', { name: 'Discard' }))
      s.click(line2)
        .resolve(...focused)
        .type(box, 'Why open?')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Line'), HtmlLocator.role('button', { name: 'Cancel' })))
        .expect(box)
        .toBeAbsent()
        .expect(closed)
        .toHaveText(/Unfinished comment.*Why open\?/u)
        .expect(Locator.inside(closed, HtmlLocator.role('button', { name: 'Continue' })))
        .toExist()
        .expect(discard)
        .toExist()
        .click(Locator.inside(closed, HtmlLocator.role('button', { name: 'Continue' })))
        .resolve(...focused)
        .expect(box)
        .toHaveValue('Why open?')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Line'), HtmlLocator.role('button', { name: 'Cancel' })))
        .expect(box)
        .toBeAbsent()
        .expect(closed)
        .toHaveText(/Why open\?/u)
      s.click(line2)
        .resolve(...focused)
        .expect(box)
        .toHaveValue('Why open?')
      s.click(Locator.inside(Locator.attr('data-pr-review-form', 'Line'), HtmlLocator.role('button', { name: 'Cancel' })))
      s.expect(closed).toExist()
      s.click(discard)
      expect(focusKeyOf(s)).toBe(LineCommentButtonRef.at(diffLineKey('src/queue.ts', { side: 'new', line: 2 })).key)
      s.resolve(...focused)
        .expect(closed)
        .toBeAbsent()
        .expect(box)
        .toBeAbsent()
    }),
  )

  it.effect('reopens a cancelled range line comment on the same range with the + button', () =>
    Effect.gen(function* () {
      const s = yield* filesScene([makePullRequestFile()])
      const line1 = HtmlLocator.role('button', { name: 'Comment on line 1' })
      const line2 = HtmlLocator.role('button', { name: 'Comment on line 2' })
      s.click(line1)
        .resolve(...focused)
        .type(textbox('Comment on line 1'), 'Both lines')
        .fire(line2, 'click', shiftClick)
        .resolve(...focused)
        .expect(textbox('Comment on lines 1 to 2'))
        .toHaveValue('Both lines')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Line'), HtmlLocator.role('button', { name: 'Cancel' })))
        .expect(textbox('Comment on lines 1 to 2'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-closed-text', 'comment'))
        .toHaveText(/Unfinished comment.*Both lines/u)
      s.click(line2)
        .resolve(...focused)
        .expect(textbox('Comment on lines 1 to 2'))
        .toHaveValue('Both lines')
    }),
  )

  it.effect('shows a closed line comment whose line is gone as full text with Discard and falls back to the Files changed button', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile()
      const anchor = { path: file.path, start: null, end: { side: 'new' as const, line: 40 } }
      const quote = quotedLinesAt(parseUnifiedPatch(file.patch ?? ''), { path: file.path, start: null, end: { side: 'new' as const, line: 2 } }) ?? ''
      const drafts: ReviewDrafts = {
        comments: [],
        texts: [],
        closedTexts: [{ field: { _tag: 'Line', anchor, quote }, text: 'Copy this unfinished line.', started: '' }],
        unanswered: [],
      }
      const s = yield* filesSceneWith(
        { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        [file],
        false,
        { drafts },
      )
      expect(s.all(Locator.tag('main')).map(node => node.attrs?.['tabindex'] ?? null)).toEqual([null])
      const lost = Locator.inside(Locator.attr('data-diff-leftovers'), Locator.attr('data-pr-lost-text', 'comment'))
      s.expect(lost)
        .toExist()
        .expect(lost)
        .toHaveText(/Copy this unfinished line\./u)
      s.click(Locator.inside(lost, HtmlLocator.role('button', { name: 'Discard' })))
      expect(focusKeyOf(s)).toBe(LineCommentButtonRef.at(diffLineKey(file.path, { side: 'new', line: 40 })).key)
      s.resolve(HtmlCommand.Focus, { found: false }).expect(lost).toBeAbsent()
      expect(focusKeyOf(s)).toBe(ViewButtonRef.at('files').key)
      s.resolve(...focused)
    }),
  )

  it.effect('reopens each closed line comment only from its own line and starts a new comment on another line of the hunk', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile()
      const parsed = parseUnifiedPatch(file.patch ?? '')
      const oneAnchor = { path: file.path, start: null, end: { side: 'new' as const, line: 1 } }
      const twoAnchor = { path: file.path, start: null, end: { side: 'new' as const, line: 2 } }
      const oneQuote = quotedLinesAt(parsed, oneAnchor) ?? ''
      const twoQuote = quotedLinesAt(parsed, twoAnchor) ?? ''
      const drafts: ReviewDrafts = {
        comments: [],
        texts: [],
        closedTexts: [
          { field: { _tag: 'Line', anchor: oneAnchor, quote: oneQuote }, text: 'On one', started: '' },
          { field: { _tag: 'Line', anchor: twoAnchor, quote: twoQuote }, text: 'On two', started: '' },
        ],
        unanswered: [],
      }
      const s = yield* filesSceneWith(undefined, [file], false, { drafts })
      s.click(HtmlLocator.role('button', { name: 'Comment on removed line 2' }))
        .resolve(...focused)
        .expect(textbox('Comment on removed line 2'))
        .toHaveValue('')
      s.click(Locator.inside(Locator.attr('data-pr-review-form', 'Line'), HtmlLocator.role('button', { name: 'Cancel' })))
        .expect(textbox('Comment on removed line 2'))
        .toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Comment on line 2' }))
        .resolve(...focused)
        .expect(textbox('Comment on line 2'))
        .toHaveValue('On two')
      s.click(Locator.inside(Locator.attr('data-pr-review-form', 'Line'), HtmlLocator.role('button', { name: 'Cancel' })))
        .expect(textbox('Comment on line 2'))
        .toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Comment on line 1' }))
        .resolve(...focused)
        .expect(textbox('Comment on line 1'))
        .toHaveValue('On one')
    }),
  )

  it.effect('puts the unfinished label and preview in one baseline row apart from its actions', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile()
      const anchor = { path: file.path, start: null, end: { side: 'new' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(file.patch ?? ''), anchor) ?? ''
      const drafts: ReviewDrafts = {
        comments: [],
        texts: [],
        closedTexts: [{ field: { _tag: 'Line', anchor, quote }, text: 'Wait for this.', started: '' }],
        unanswered: [],
      }
      const s = yield* filesSceneWith(undefined, [file], false, { drafts })
      s.expect(Locator.inside(Locator.attr('data-pr-closed-text', 'comment'), Locator.attr('data-pr-closed-text-row'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-closed-text-row'), Locator.attr('data-pr-closed-text-label'))).toHaveText('Unfinished comment')
      s.expect(Locator.inside(Locator.attr('data-pr-closed-text-row'), Locator.attr('data-pr-closed-text-preview'))).toHaveText('Wait for this.')
      s.expect(Locator.inside(Locator.attr('data-pr-closed-text-row'), HtmlLocator.role('button', { name: 'Continue' }))).toBeAbsent()
    }),
  )

  it.effect('says unfinished comments in the submit review note for one and several', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile()
      const parsed = parseUnifiedPatch(file.patch ?? '')
      const oneAnchor = { path: file.path, start: null, end: { side: 'new' as const, line: 1 } }
      const twoAnchor = { path: file.path, start: null, end: { side: 'new' as const, line: 2 } }
      const oneQuote = quotedLinesAt(parsed, oneAnchor) ?? ''
      const twoQuote = quotedLinesAt(parsed, twoAnchor) ?? ''
      const one: ReviewDrafts = {
        ...noReviewDrafts,
        closedTexts: [{ field: { _tag: 'Line', anchor: oneAnchor, quote: oneQuote }, text: 'One unfinished.', started: '' }],
      }
      const single = yield* filesSceneWith(undefined, [file], false, { drafts: one })
      single.click(HtmlLocator.role('button', { name: 'Submit review' }))
      single.expect(Locator.text('One comment is unfinished in the diff: it stays there.', { exact: true })).toExist()
      const two: ReviewDrafts = {
        ...noReviewDrafts,
        closedTexts: [
          { field: { _tag: 'Line', anchor: oneAnchor, quote: oneQuote }, text: 'One unfinished.', started: '' },
          { field: { _tag: 'Line', anchor: twoAnchor, quote: twoQuote }, text: 'Two unfinished.', started: '' },
        ],
      }
      const several = yield* filesSceneWith(undefined, [file], false, { drafts: two })
      several.click(HtmlLocator.role('button', { name: 'Submit review' }))
      several.expect(Locator.text('2 comments are unfinished in the diff: they stay there.', { exact: true })).toExist()
    }),
  )
})
