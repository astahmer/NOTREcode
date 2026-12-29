import '../../support/no-network.ts'
import { Component } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Option, Schema } from 'effect'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import type { PullRequestCommitFiles, PullRequestCommit } from '../../../src/domain/pull-request-commits.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import { HighlightPullRequestCommitFiles, ReadPullRequestCommitFiles, ReadPullRequestCommits } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { KeepDiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-commands.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { ReadPullRequestViewedFiles, WritePullRequestFileViewed } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { FileTreeRowRef } from '../../../src/ui/pull-request-file-tree/file-tree-refs.ts'
import { encodeFileTreeFiles, fileTreeFileKeyOf } from '../../../src/ui/pull-request-file-tree/file-tree.ts'
import { FileTreePane, FILE_TREE_DIALOG_ID } from '../../../src/ui/pull-request-file-tree/file-tree-view.ts'
import { FileHeadRef } from '../../../src/ui/pull-request-detail/diff-focus-refs.ts'

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, changeSize: { additions: 120, deletions: 8, changedFiles: 5 } })
const sha1 = '1111111111111111111111111111111111111111'
const sha2 = '2222222222222222222222222222222222222222'

const ReadViewedArgs = Schema.Struct({ pullRequest: PullRequestTarget, readSeq: Schema.Int, afterWrite: Schema.Int })
const WriteViewedArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  path: Schema.NonEmptyString,
  viewed: Schema.Boolean,
  expectedHeadSha: Schema.NonEmptyString,
  writeId: Schema.Int,
})

const RefKeyArgs = Schema.Struct({ ref: Schema.Struct({ key: Schema.String }) })

const parseRefKeyOf = (args: unknown): string | undefined => {
  const decoded = Schema.decodeUnknownOption(RefKeyArgs)(args)
  return Option.isSome(decoded) ? decoded.value.ref.key : undefined
}

const foundFiles = (files: ReadonlyArray<PullRequestFile>, truncated = false): PullRequestFilesOutput => ({
  _tag: 'Found',
  files: { headSha: detail.headSha, files, truncated },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

const filesButton = HtmlLocator.role('button', { name: 'Files changed (5)' })
const summaryButton = HtmlLocator.role('button', { name: 'Summary' })
const treeToggle = HtmlLocator.role('button', { name: 'File tree' })
const treeFile = (path: string) => Locator.attr('data-pr-tree-file', path)
const treeFolder = (path: string) => Locator.attr('data-pr-tree-folder', path)
const tree = Locator.attr('data-pr-file-tree')
const treeRowNames = (s: Scene) => s.all(Locator.inside(tree, HtmlLocator.role('treeitem'))).map(node => Locator.textOf(node).replaceAll(/\s+/gu, ' ').trim())

interface SceneReads {
  readonly detail?: ReturnType<typeof makePullRequestDetail> | undefined
  readonly activity?: ReturnType<typeof makePullRequestActivity> | undefined
  readonly drafts?: ReviewDrafts | undefined
}

const tonedFiles = (files: ReadonlyArray<PullRequestFile>) =>
  Effect.map(highlightToneSources(toneSourcesOf(files)), tones => PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones }))

const settleViewedRead = (s: Scene, states: Readonly<Record<string, 'viewed' | 'unviewed' | 'changed-since-viewed'>> = {}) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    throw new Error('expected a pending viewed-files read')
  }
  const args = Schema.decodeUnknownSync(ReadViewedArgs)(entry.command.args)
  return s.resolve(
    ReadPullRequestViewedFiles.make(args),
    PullRequestDetailPanelMessage.GotViewedFilesMessage({
      message: ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        output: {
          _tag: 'Found',
          viewedFiles: { headSha: detail.headSha, states, truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    }),
  )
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

const filesSceneWith = (diffSettings: DiffSettings | undefined, files: ReadonlyArray<PullRequestFile>, reads: SceneReads = {}, truncated = false) =>
  Effect.gen(function* () {
    const s = yield* summarySceneWith(diffSettings, reads)

    const opened = settleActivityRead(s.click(filesButton), reads.activity)
    settleViewedRead(opened)
    const read = opened.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles(files, truncated) }))
    return toneSourcesOf(files).length === 0 ? read : read.resolve(HighlightPullRequestFiles, yield* tonedFiles(files))
  })

type Scene = Effect.Success<ReturnType<typeof filesSceneWith>>

const treeDialogScene = (
  files: ReadonlyArray<PullRequestFile>,
  options: {
    readonly activeKey?: string | null
    readonly counts?: ReadonlyArray<readonly [string, number, boolean]>
    readonly hiddenCount?: number
    readonly hiddenText?: string
  } = {},
) =>
  Effect.gen(function* () {
    const Harness = Html.component({
      name: 'FileTreeDialogHarness',
      model: Schema.Struct({ open: Schema.Boolean, last: Schema.String }),
      message: PullRequestDetailPanelMessage,
    }).make({
      init: () => ({ open: true, last: '' }),
      update: ($, message) => {
        if (message._tag === 'ClosedFileTreeDrawer') {
          return $.evolve({ open: false, last: message._tag })
        }
        return $.evolve({ last: message._tag })
      },
      view: (h, model) =>
        model.open
          ? h.div.children(
              FileTreePane(h, {
                filesKey: encodeFileTreeFiles(files),
                foldsKey: '[]',
                countsKey: JSON.stringify(options.counts ?? []),
                viewedKey: '[]',
                activeKey: options.activeKey ?? '',
                chosenPath: '',
                drawer: true,
                hiddenCount: options.hiddenCount ?? 0,
                hiddenText: options.hiddenText ?? '',
              }),
              h.span.attr('data-tree-harness-last', '').children(model.last),
            )
          : h.span.attr('data-tree-harness-closed', ''),
    })
    return yield* HtmlScene.make(Harness, {})
  })

const openSettings: DiffSettings = { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: true, sideBySide: false }
const closedSettings: DiffSettings = { ...openSettings, showFileTree: false }
const focused = [HtmlCommand.Focus, { found: true }] as const

const pendingFocusKey = (s: Scene): string | undefined => {
  const entry = s.current.pending.find(each => each.command.name === 'HtmlCommand.focus')
  return parseRefKeyOf(entry?.command.args)
}

const pendingScrollHeadKey = (s: Scene): string | undefined => {
  const entry = s.current.pending.find(each => each.command.name === 'HtmlCommand.scrollIntoView')
  return parseRefKeyOf(entry?.command.args)
}

const pendingCommandNames = (s: Scene) => s.current.pending.map(entry => entry.command.name)

const resolveTreeChoose = (s: Scene) => {
  const names = pendingCommandNames(s)
  expect(names).toContain('HtmlCommand.scrollIntoView')
  expect(names).toContain('HtmlCommand.focus')
  return names.includes('HtmlCommand.scrollIntoView')
    ? s.resolve(HtmlCommand.ScrollIntoView, { found: true }).resolve(HtmlCommand.Focus, { found: true })
    : s.resolve(HtmlCommand.Focus, { found: true })
}

const rereadFiles = (s: Scene, files: ReadonlyArray<PullRequestFile>, activity: ReturnType<typeof makePullRequestActivity> = makePullRequestActivity()) =>
  Effect.gen(function* () {
    const switched = settleActivityRead(s.click(summaryButton).click(filesButton), activity)
    const viewed = settleViewedRead(switched)
    const read = viewed.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles(files) }))
    if (toneSourcesOf(files).length === 0) {
      return read
    }
    return read.resolve(HighlightPullRequestFiles, yield* tonedFiles(files))
  })

const loadedCommitsMessage = (commits: ReadonlyArray<PullRequestCommit>) =>
  PullRequestDetailPanelMessage.GotCommitsMessage({
    message: CommitsMessage.LoadedCommits({
      pullRequest: target,
      output: {
        _tag: 'Found',
        commits: { headSha: FIXTURE_HEAD_SHA, commits, truncated: false },
        fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
      },
    }),
  })

const settleCommitFiles = (s: Scene, sha: string, files: PullRequestCommitFiles) =>
  Effect.gen(function* () {
    const read = s.resolve(
      ReadPullRequestCommitFiles,
      PullRequestDetailPanelMessage.GotCommitsMessage({
        message: CommitsMessage.LoadedCommitFiles({
          pullRequest: target,
          sha,
          output: { _tag: 'Found', commitFiles: files, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
        }),
      }),
    )
    if (toneSourcesOf(files.files).length === 0) {
      return read
    }
    return read.resolve(
      HighlightPullRequestCommitFiles,
      PullRequestDetailPanelMessage.GotCommitsMessage({
        message: CommitsMessage.HighlightedCommitFiles({ sha, tones: yield* highlightToneSources(toneSourcesOf(files.files)) }),
      }),
    )
  })

const markViewed = (s: Scene, path: string) => {
  s.click(Locator.inside(Locator.attr('data-diff-file', path), Locator.attr('data-pr-viewed-toggle')))
  s.resolve(...focused)
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/WritePullRequestFileViewed')
  if (entry === undefined) {
    throw new Error('expected a viewed write')
  }
  const args = Schema.decodeUnknownSync(WriteViewedArgs)(entry.command.args)
  return s.resolve(
    WritePullRequestFileViewed.make(args),
    PullRequestDetailPanelMessage.GotViewedFilesMessage({
      message: ViewedFilesMessage.SucceededWriteFile({
        pullRequest: args.pullRequest,
        write: { path: args.path, viewed: args.viewed, expectedHeadSha: args.expectedHeadSha },
        writeId: args.writeId,
        output: { _tag: 'Done' },
      }),
    }),
  )
}

describe('Pull request panel: file tree', () => {
  it.effect('opens from the File tree button closed by default, remembers the setting, and closes again', () =>
    Effect.gen(function* () {
      const files = [
        makePullRequestFile({ path: 'README.md' }),
        makePullRequestFile({ path: 'src/ui/design/button.ts' }),
        makePullRequestFile({ path: 'src/ui/design/input.ts' }),
        makePullRequestFile({ path: 'src/ui/design/theme.css' }),
      ]
      const s = yield* filesSceneWith(undefined, files)
      s.expect(tree).toBeAbsent()
      s.expect(treeToggle).toHaveAttribute('aria-pressed', 'false')
      s.expect(treeToggle).toHaveAttribute('data-tip', 'Show file tree')
      s.expect(treeToggle).toHaveText('File tree')

      s.keydown(treeToggle, 'Enter').expectIgnored()
      expect(s.current.defaultPrevented).toBe(false)
      s.keydown(treeToggle, 'Enter', { repeat: true }).expectDefaultPrevented(true)
      s.click(treeToggle).expectExact(KeepDiffSettings.make({ settings: { ...closedSettings, showFileTree: true, sideBySide: false } }))
      s.resolve(KeepDiffSettings, Component.noop)
      s.expect(tree)
        .toExist()
        .expect(Locator.inside(tree, Locator.attr('data-pr-tree-count')))
        .toHaveText('4')
      expect(treeRowNames(s)).toEqual(['README.md', 'src/ui/design', 'button.ts', 'input.ts', 'theme.css'])
      s.expect(treeFolder('src/ui/design')).toHaveAttribute('aria-expanded', 'true')
      s.expect(treeFolder('src/ui/design')).toHaveAttribute('aria-level', '1')
      s.expect(treeFile('README.md')).toHaveAttribute('data-tip', 'README.md')
      s.expect(treeFile('README.md')).toHaveAttribute('aria-level', '1')
      s.expect(treeToggle).toHaveAttribute('aria-pressed', 'true')
      s.expect(treeToggle).toHaveAttribute('data-tip', 'Hide file tree')

      s.keydown(treeToggle, ' ').expectIgnored()
      expect(s.current.defaultPrevented).toBe(false)
      s.keydown(treeToggle, ' ', { repeat: true }).expectDefaultPrevented(true)
      s.click(treeToggle).expectExact(KeepDiffSettings.make({ settings: closedSettings }))
      s.resolve(KeepDiffSettings, Component.noop)
      s.expect(tree).toBeAbsent()
      s.expect(treeToggle).toHaveAttribute('aria-pressed', 'false')
      s.expect(treeToggle).toHaveAttribute('data-tip', 'Show file tree')

      const remembered = yield* filesSceneWith(openSettings, files)
      remembered.expect(tree).toExist()
      remembered.expect(treeToggle).toHaveAttribute('aria-pressed', 'true')
      remembered.expect(treeToggle).toHaveAttribute('data-tip', 'Hide file tree')
    }),
  )

  it.effect(
    'shows status letters with words for screen readers, keeps a renamed file’s old path in its title, and shows a file and folder of the same path',
    () =>
      Effect.gen(function* () {
        const files = [
          makePullRequestFile({ path: 'src/mod.ts' }),
          makePullRequestFile({ path: 'src/added.ts', status: 'added' }),
          makePullRequestFile({ path: 'src/removed.ts', status: 'removed' }),
          makePullRequestFile({ path: 'src/renamed.ts', previousPath: 'src/old.ts', status: 'renamed' }),
          makePullRequestFile({ path: 'src/copied.ts', status: 'copied' }),
          makePullRequestFile({ path: 'src/same' }),
          makePullRequestFile({ path: 'src/same/child.ts' }),
        ]
        const s = yield* filesSceneWith(openSettings, files)
        s.expect(Locator.inside(treeFile('src/mod.ts'), Locator.attr('data-pr-tree-status'))).toBeAbsent()
        s.expect(Locator.inside(treeFile('src/added.ts'), Locator.attr('data-pr-tree-status'))).toHaveAttribute('data-pr-tree-status', 'added')
        s.expect(treeFile('src/added.ts')).toHaveText(/A.*Added/u)
        s.expect(treeFile('src/removed.ts')).toHaveText(/D.*Removed/u)
        s.expect(treeFile('src/renamed.ts')).toHaveText(/R.*Renamed/u)
        s.expect(treeFile('src/renamed.ts')).toHaveAttribute('data-tip', 'src/old.ts → src/renamed.ts')
        s.expect(treeFile('src/copied.ts')).toHaveText(/C.*Copied/u)
        s.expect(Locator.attr('data-pr-tree-status', 'modified')).toBeAbsent()
        s.expect(treeFile('src/same')).toExist()
        s.expect(treeFolder('src/same')).toExist()
        s.expect(treeFile('src/same/child.ts')).toExist()
      }),
  )

  it.effect('chooses a folded file, opens it, scrolls its head to the top and focuses it, choosing it again goes again, and marks it current', () =>
    Effect.gen(function* () {
      const big = makePullRequestFile({ path: 'src/big.ts', additions: 5000 })
      const s = yield* filesSceneWith(openSettings, [big])
      s.expect(Locator.inside(Locator.attr('data-diff-file', big.path), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.expect(treeFile(big.path)).toHaveAttribute('aria-current', false)

      s.click(treeFile(big.path))
      expect(pendingScrollHeadKey(s)).toBe(FileHeadRef.at(big.path).key)
      expect(pendingFocusKey(s)).toBe(FileHeadRef.at(big.path).key)
      expect(pendingCommandNames(s)).toEqual(['HtmlCommand.scrollIntoView', 'HtmlCommand.focus'])
      s.resolve(HtmlCommand.ScrollIntoView, { found: true }).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.inside(Locator.attr('data-diff-file', big.path), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.inside(Locator.attr('data-diff-file', big.path), Locator.attr('data-diff-patch'))).toExist()
      s.expect(treeFile(big.path)).toHaveAttribute('aria-current', 'true')

      s.click(treeFile(big.path))
      expect(pendingScrollHeadKey(s)).toBe(FileHeadRef.at(big.path).key)
      expect(pendingFocusKey(s)).toBe(FileHeadRef.at(big.path).key)
      resolveTreeChoose(s)
      s.expect(treeFile(big.path)).toHaveAttribute('aria-current', 'true')
    }),
  )

  it.effect('folds folders, folds and opens all, keeps a fold when files are read again, and moves the active row when the list changes', () =>
    Effect.gen(function* () {
      const files = [
        makePullRequestFile({ path: 'README.md' }),
        makePullRequestFile({ path: 'src/top.ts' }),
        makePullRequestFile({ path: 'src/a/one.ts' }),
        makePullRequestFile({ path: 'src/a/two.ts' }),
      ]
      const s = yield* filesSceneWith(openSettings, files)
      s.expect(treeFolder('src/a')).toHaveAttribute('aria-expanded', 'true')
      s.expect(treeFile('src/a/one.ts')).toExist()

      s.click(treeFolder('src/a'))
      s.expect(treeFolder('src/a')).toHaveAttribute('aria-expanded', 'false')
      s.expect(treeFile('src/a/one.ts')).toBeAbsent().expect(treeFile('src/a/two.ts')).toBeAbsent()

      s.click(HtmlLocator.role('button', { name: 'Open all' }))
      s.expect(treeFolder('src/a')).toHaveAttribute('aria-expanded', 'true')
      s.expect(treeFile('src/a/one.ts')).toExist()
      s.click(HtmlLocator.role('button', { name: 'Fold all' }))
      s.expect(treeFolder('src')).toHaveAttribute('aria-expanded', 'false')
      s.expect(treeFolder('src/a')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Open all' }))
      s.click(treeFolder('src/a'))
      s.expect(treeFolder('src/a')).toHaveAttribute('aria-expanded', 'false')

      const reread = yield* rereadFiles(s, files)
      reread.expect(treeFolder('src')).toHaveAttribute('aria-expanded', 'true')
      reread.expect(treeFolder('src/a')).toHaveAttribute('aria-expanded', 'false')
      reread.expect(treeFile('src/a/one.ts')).toBeAbsent()

      reread.click(HtmlLocator.role('button', { name: 'Open all' }))
      reread.click(treeFile('README.md'))
      resolveTreeChoose(reread)
      reread.focus(treeFile('README.md'))
      reread.keydown(treeFile('README.md'), 'End')
      expect(pendingFocusKey(reread)).toBe(FileTreeRowRef.at('file:src/a/two.ts').key)
      reread.resolve(...focused)
      const nextFiles = [makePullRequestFile({ path: 'README.md' }), makePullRequestFile({ path: 'src/other.ts' })]
      const after = yield* rereadFiles(reread, nextFiles)
      expect(pendingFocusKey(after)).toBe(FileTreeRowRef.at('folder:src').key)
      after.resolve(...focused)
      after.expect(treeFolder('src')).toHaveAttribute('tabindex', '0')
      after.expect(treeFile('src/a/two.ts')).toBeAbsent()
    }),
  )

  it.effect('walks the whole tree with the keyboard, folds with Left and opens with Right, and chooses with Enter and Space', () =>
    Effect.gen(function* () {
      const files = [
        makePullRequestFile({ path: 'README.md' }),
        makePullRequestFile({ path: 'src/top.ts' }),
        makePullRequestFile({ path: 'src/a/one.ts' }),
        makePullRequestFile({ path: 'src/a/two.ts' }),
      ]
      const s = yield* filesSceneWith(openSettings, files)
      s.focus(treeFile('README.md'))
      s.keydown(treeFile('README.md'), 'ArrowDown')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('folder:src').key)
      s.resolve(...focused)
      s.expect(treeFolder('src')).toHaveAttribute('tabindex', '0')

      s.keydown(treeFolder('src'), 'ArrowLeft')
      s.expect(treeFolder('src')).toHaveAttribute('aria-expanded', 'false')
      s.expect(treeFile('src/top.ts')).toBeAbsent()
      s.expect(treeFolder('src')).toHaveAttribute('tabindex', '0')
      s.keydown(treeFolder('src'), 'ArrowRight')
      s.expect(treeFolder('src')).toHaveAttribute('aria-expanded', 'true')
      s.expect(treeFile('src/top.ts')).toExist()
      s.keydown(treeFolder('src'), 'ArrowRight')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('file:src/top.ts').key)
      s.resolve(...focused)

      s.keydown(treeFile('src/top.ts'), 'ArrowDown')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('folder:src/a').key)
      s.resolve(...focused)
      s.keydown(treeFolder('src/a'), 'ArrowRight')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('file:src/a/one.ts').key)
      s.resolve(...focused)
      s.keydown(treeFile('src/a/one.ts'), 'ArrowDown')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('file:src/a/two.ts').key)
      s.resolve(...focused)
      s.keydown(treeFile('src/a/two.ts'), 'ArrowUp')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('file:src/a/one.ts').key)
      s.resolve(...focused)
      s.keydown(treeFile('src/a/one.ts'), 'Home')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('file:README.md').key)
      s.resolve(...focused)
      s.keydown(treeFile('README.md'), 'End')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('file:src/a/two.ts').key)
      s.resolve(...focused)
      s.keydown(treeFile('src/a/two.ts'), 'ArrowLeft')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('folder:src/a').key)
      s.resolve(...focused)
      s.keydown(treeFolder('src/a'), 'ArrowLeft')
      s.expect(treeFolder('src/a')).toHaveAttribute('aria-expanded', 'false')
      s.keydown(treeFolder('src/a'), 'Enter')
      s.expect(treeFolder('src/a')).toHaveAttribute('aria-expanded', 'true')
      s.keydown(treeFolder('src/a'), ' ')
      s.expect(treeFolder('src/a')).toHaveAttribute('aria-expanded', 'false')
      s.keydown(treeFolder('src/a'), 'Enter')

      s.keydown(treeFile('src/top.ts'), 'ArrowLeft')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('folder:src').key)
      s.resolve(...focused)
      s.keydown(treeFolder('src'), 'ArrowRight')
      expect(pendingFocusKey(s)).toBe(FileTreeRowRef.at('file:src/top.ts').key)
      s.resolve(...focused)
      s.keydown(treeFile('src/top.ts'), ' ')
      expect(pendingScrollHeadKey(s)).toBe(FileHeadRef.at('src/top.ts').key)
      s.resolve(HtmlCommand.ScrollIntoView, { found: true }).resolve(HtmlCommand.Focus, { found: true })
      s.expect(treeFile('src/top.ts')).toHaveAttribute('aria-current', 'true')

      s.focus(treeFile('README.md'))
      s.keydown(treeFile('README.md'), 'Enter')
      expect(pendingScrollHeadKey(s)).toBe(FileHeadRef.at('README.md').key)
      s.resolve(HtmlCommand.ScrollIntoView, { found: true }).resolve(HtmlCommand.Focus, { found: true })
      s.expect(treeFile('README.md')).toHaveAttribute('aria-current', 'true')
      s.expect(treeFile('src/top.ts')).toHaveAttribute('aria-current', false)
    }),
  )

  it.effect('hides test files from the tree, says how many in its foot, and shows them with its Show button', () =>
    Effect.gen(function* () {
      const files = [
        makePullRequestFile({ path: 'src/queue.ts' }),
        makePullRequestFile({ path: 'src/queue.test.ts' }),
        makePullRequestFile({ path: 'tests/queue.spec.ts' }),
      ]
      const thread = makeReviewThread({ id: 'thread-test', path: 'src/queue.test.ts' })
      const settings = { ...openSettings, hideTestFiles: true }
      const s = yield* filesSceneWith(settings, files, { activity: makePullRequestActivity({ threads: [thread] }) })
      s.expect(treeFile('src/queue.ts')).toExist()
      s.expect(treeFile('src/queue.test.ts')).toBeAbsent()
      s.expect(treeFile('tests/queue.spec.ts')).toBeAbsent()
      s.expect(treeFolder('tests')).toBeAbsent()
      s.expect(Locator.attr('data-pr-tree-foot')).toHaveText('2 test files hidden, 1 with discussions or comments not sentShow')
      s.click(Locator.inside(Locator.attr('data-pr-tree-foot'), HtmlLocator.role('button', { name: 'Show' }))).expectExact(
        KeepDiffSettings.make({ settings: { ...settings, hideTestFiles: false } }),
      )
      s.resolve(KeepDiffSettings, Component.noop)
      s.expect(Locator.attr('data-pr-tree-foot')).toBeAbsent()
      s.expect(treeFile('src/queue.test.ts')).toExist()
      s.expect(treeFile('tests/queue.spec.ts')).toExist()
    }),
  )

  it.effect('follows the discussion count and the viewed tick in the tree as they change', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts' })
      const anchor = { path: file.path, start: null, end: { side: 'new' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(file.patch ?? ''), anchor) ?? ''
      const drafts: ReviewDrafts = {
        comments: [{ anchor, quote, body: 'Why open?' }],
        texts: [],
        closedTexts: [],
        unanswered: [],
      }
      const thread = (id: string) => makeReviewThread({ id, path: file.path, comments: [makePullRequestComment({ id: `${id}-comment` })] })
      const s = yield* filesSceneWith(openSettings, [file], { drafts, activity: makePullRequestActivity({ threads: [thread('thread-1')] }) })
      const comments = Locator.inside(treeFile(file.path), Locator.attr('data-pr-tree-comments'))
      s.expect(comments).toHaveAttribute('data-pr-tree-comments', '2')
      s.expect(comments).toHaveAttribute('data-pr-tree-comments-more', 'false')
      s.expect(Locator.inside(treeFile(file.path), Locator.attr('data-pr-tree-viewed'))).toBeAbsent()

      s.expect(treeFile(file.path)).toHaveText(/2 comments/u)
      const more = makePullRequestActivity({ threads: [thread('thread-1'), thread('thread-2'), thread('thread-3')] })
      const reread = yield* rereadFiles(s, [file], more)
      reread.expect(comments).toHaveAttribute('data-pr-tree-comments', '4')
      reread.expect(comments).toHaveAttribute('data-pr-tree-comments-more', 'false')
      reread.expect(treeFile(file.path)).toHaveText(/4 comments/u)

      const viewed = markViewed(reread, file.path)
      viewed.expect(Locator.inside(treeFile(file.path), Locator.attr('data-pr-tree-viewed'))).toExist()
      viewed.expect(treeFile(file.path)).toHaveText(/Viewed/u)
    }),
  )

  it.effect('keeps one commit’s files in the tree and choosing a file there stays in the commit and opens its folded diff', () =>
    Effect.gen(function* () {
      const allFile = makePullRequestFile({ path: 'src/all.ts' })
      const commitFile = makePullRequestFile({ path: 'src/commit-change.ts', additions: 5000 })
      const commit1 = makePullRequestCommit({ sha: sha1, message: 'First commit' })
      const commit2 = makePullRequestCommit({ sha: sha2, message: 'Second commit' })
      const s = yield* filesSceneWith(openSettings, [allFile])
      s.expect(treeFile('src/all.ts')).toExist()
      const chooserButton = Locator.attr('data-pr-commit-chooser')
      const chooser = Locator.attr('data-pr-commits-chooser')
      s.click(chooserButton).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commit2])).expectMount(MoveFocusWithArrows({}))
      s.click(Locator.inside(chooser, Locator.attr('data-pr-commit', sha2))).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      const selected = yield* settleCommitFiles(s, sha2, {
        sha: sha2,
        parentSha: sha1,
        isMerge: false,
        files: [commitFile],
        truncated: false,
      })
      selected.expect(Locator.attr('data-pr-commit-note-sentence')).toHaveText('Only what commit 2222222 changed. To comment on lines, go back to all changes.')
      selected.expect(treeFile('src/all.ts')).toBeAbsent()
      selected.expect(treeFile(commitFile.path)).toExist()
      selected.expect(Locator.inside(Locator.attr('data-diff-file', commitFile.path), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')

      selected.click(treeFile(commitFile.path))
      expect(pendingCommandNames(selected)).toEqual(['HtmlCommand.scrollIntoView', 'HtmlCommand.focus'])
      expect(pendingScrollHeadKey(selected)).toBe(FileHeadRef.at(commitFile.path).key)
      selected.resolve(HtmlCommand.ScrollIntoView, { found: true }).resolve(HtmlCommand.Focus, { found: true })
      selected.expect(Locator.inside(Locator.attr('data-diff-file', commitFile.path), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'true')
      selected.expect(Locator.attr('data-pr-commit-note-sentence')).toExist()
      selected.expect(chooserButton).toHaveText(/2222222 Second commit/u)
      selected.expect(treeFile(commitFile.path)).toHaveAttribute('aria-current', 'true')
      selected.expect(treeFile('src/all.ts')).toBeAbsent()
    }),
  )

  it.effect('hides the same test files in the tree and the diff, keeping thread, kept and shown files together', () =>
    Effect.gen(function* () {
      const app = makePullRequestFile({ path: 'src/app.ts' })
      const threadFile = makePullRequestFile({ path: 'src/thread.test.ts' })
      const keptFile = makePullRequestFile({ path: 'src/kept.test.ts' })
      const placedFile = makePullRequestFile({ path: 'src/placed.test.ts' })
      const hiddenFile = makePullRequestFile({ path: 'src/hidden.test.ts' })
      const thread = makeReviewThread({ id: 'thread-hidden', path: threadFile.path })
      const missingAnchor = { path: keptFile.path, start: null, end: { side: 'new' as const, line: 99 } }
      const placedAnchor = { path: placedFile.path, start: null, end: { side: 'new' as const, line: 2 } }
      const drafts: ReviewDrafts = {
        comments: [
          { anchor: missingAnchor, quote: { before: null, lines: [], after: null }, body: 'This line is gone.' },
          { anchor: placedAnchor, quote: { before: null, lines: [], after: null }, body: 'Still on a hidden file.' },
        ],
        texts: [{ field: { _tag: 'Reply', threadId: thread.id }, text: 'Draft reply' }],
        closedTexts: [],
        unanswered: [],
      }
      const files = [app, threadFile, keptFile, placedFile, hiddenFile]
      const settings = { ...openSettings, hideTestFiles: true }
      const s = yield* filesSceneWith(settings, files, { drafts, activity: makePullRequestActivity({ threads: [thread] }) })
      for (const path of [threadFile.path, keptFile.path]) {
        s.expect(treeFile(path)).toExist()
        s.expect(Locator.attr('data-diff-file', path)).toExist()
      }
      for (const path of [placedFile.path, hiddenFile.path]) {
        s.expect(treeFile(path)).toBeAbsent()
        s.expect(Locator.attr('data-diff-file', path)).toBeAbsent()
      }
      s.expect(Locator.attr('data-pr-tree-foot')).toHaveText('2 test files hidden, 1 with discussions or comments not sentShow')
      s.click(Locator.inside(Locator.attr('data-pr-tree-foot'), HtmlLocator.role('button', { name: 'Show' }))).expectExact(
        KeepDiffSettings.make({ settings: { ...settings, hideTestFiles: false } }),
      )
      s.resolve(KeepDiffSettings, Component.noop)
      for (const path of [threadFile.path, keptFile.path, placedFile.path, hiddenFile.path]) {
        s.expect(treeFile(path)).toExist()
        s.expect(Locator.attr('data-diff-file', path)).toExist()
      }
    }),
  )

  it.effect('draws the compact tree as a modal dialog sheet, focuses its current row or close button, and closes on RequestedClose', () =>
    Effect.gen(function* () {
      const files = [makePullRequestFile({ path: 'src/a.ts' }), makePullRequestFile({ path: 'src/b.ts' })]
      const s = yield* treeDialogScene(files, { activeKey: 'file:src/b.ts' })
      s.expect(tree).toExist()
      s.expect(Locator.inside(tree, Locator.tag('dialog'))).toHaveAttribute('id', FILE_TREE_DIALOG_ID)
      s.expect(Locator.inside(tree, Locator.attr('data-dialog-backdrop'))).toExist()
      s.expect(Locator.inside(tree, HtmlLocator.role('heading', { name: 'Files', hidden: true }))).toExist()
      expect(s.all(Locator.inside(tree, Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-tree-file'])).toEqual(['src/b.ts'])
      s.expect(Locator.inside(tree, Locator.attr('data-pr-tree-file', 'src/a.ts'))).toHaveAttribute('autofocus', false)

      s.click(treeFile('src/b.ts'))
      s.expect(Locator.attr('data-tree-harness-last')).toHaveText('ChoseFileInTree')
      s.childEmit(Dialog, FILE_TREE_DIALOG_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(tree).toBeAbsent()
      s.expect(Locator.attr('data-tree-harness-closed')).toExist()

      const empty = yield* treeDialogScene([], { hiddenCount: 1, hiddenText: '1 test file hidden' })
      empty.expect(tree).toExist()
      expect(empty.all(Locator.inside(tree, Locator.attr('autofocus'))).length).toBe(1)
      empty.expect(Locator.inside(tree, HtmlLocator.role('button', { name: 'Close file tree', hidden: true }))).toHaveAttribute('autofocus', '')
      empty
        .childEmit(Dialog, FILE_TREE_DIALOG_ID, DialogEvents.RequestedClose({ reason: 'outside-press' }))
        .expect(tree)
        .toBeAbsent()
    }),
  )

  it.effect('shows no comment count in a one-commit tree, matching the diff', () =>
    Effect.gen(function* () {
      const allFile = makePullRequestFile({ path: 'src/all.ts' })
      const commitFile = makePullRequestFile({ path: 'src/commit-change.ts' })
      const commit = makePullRequestCommit({ sha: sha2, message: 'Second commit' })
      const anchor = { path: commitFile.path, start: null, end: { side: 'new' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(commitFile.patch ?? ''), anchor) ?? ''
      const drafts: ReviewDrafts = {
        comments: [{ anchor, quote, body: 'Not sent yet.' }],
        texts: [],
        closedTexts: [],
        unanswered: [],
      }
      const s = yield* filesSceneWith(openSettings, [allFile], { drafts })
      s.click(Locator.attr('data-pr-commit-chooser')).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit])).expectMount(MoveFocusWithArrows({}))
      s.click(Locator.inside(Locator.attr('data-pr-commits-chooser'), Locator.attr('data-pr-commit', sha2))).expectExact(
        ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }),
      )
      const selected = yield* settleCommitFiles(s, sha2, {
        sha: sha2,
        parentSha: sha1,
        isMerge: false,
        files: [commitFile],
        truncated: false,
      })
      selected.expect(treeFile(commitFile.path)).toExist()
      selected.expect(Locator.inside(treeFile(commitFile.path), Locator.attr('data-pr-tree-comments'))).toBeAbsent()
      selected.expect(Locator.inside(Locator.attr('data-diff-file', commitFile.path), Locator.attr('data-diff-comments'))).toBeAbsent()
    }),
  )

  it.effect('counts every comment of a thread in both the tree and the file heading, with the same more mark', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts' })
      const comments = [1, 2, 3].map(index =>
        makePullRequestComment({ id: `thread-comment-${index}`, body: `Comment ${index}`, createdAt: `2026-12-13T10:0${index}:00Z` }),
      )
      const thread = (nextCommentsCursor: string | null) => makeReviewThread({ id: 'thread-long', path: file.path, comments, nextCommentsCursor })
      const s = yield* filesSceneWith(openSettings, [file], { activity: makePullRequestActivity({ threads: [thread('next')] }) })
      const heading = Locator.inside(Locator.attr('data-diff-file', file.path), Locator.attr('data-diff-comments'))
      const treeCount = Locator.inside(treeFile(file.path), Locator.attr('data-pr-tree-comments'))
      s.expect(treeCount).toHaveAttribute('data-pr-tree-comments', '3')
      s.expect(treeCount).toHaveAttribute('data-pr-tree-comments-more', 'true')
      s.expect(treeFile(file.path)).toHaveText(/3\+ comments/u)
      s.expect(heading).toHaveText('3+ comments')

      const allRead = yield* rereadFiles(s, [file], makePullRequestActivity({ threads: [thread(null)] }))
      allRead.expect(treeCount).toHaveAttribute('data-pr-tree-comments', '3')
      allRead.expect(treeCount).toHaveAttribute('data-pr-tree-comments-more', 'false')
      allRead.expect(treeFile(file.path)).toHaveText(/3 comments/u)
      allRead.expect(heading).toHaveText('3 comments')
    }),
  )

  it.effect('puts the comment count and status directly on the row’s meta line', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/added.ts', status: 'added' })
      const thread = makeReviewThread({ id: 'thread-meta', path: file.path })
      const s = yield* filesSceneWith(openSettings, [file], { activity: makePullRequestActivity({ threads: [thread] }) })
      const meta = s.all(Locator.inside(treeFile(file.path), Locator.attr('data-pr-tree-meta')))[0]
      expect(meta?.children?.some(child => child.attrs?.['data-pr-tree-comments'] === '1')).toBe(true)
      expect(meta?.children?.some(child => child.attrs?.['data-pr-tree-status'] === 'added')).toBe(true)
    }),
  )

  it.effect('makes the file the current tree row when Go to the comment opens Files changed', () =>
    Effect.gen(function* () {
      const a = makePullRequestFile({ path: 'src/a.ts' })
      const b = makePullRequestFile({ path: 'src/b.ts' })
      const c = makePullRequestFile({ path: 'src/c.ts' })
      const s = yield* filesSceneWith(openSettings, [a, b, c])
      s.expect(treeFile(b.path)).toHaveAttribute('tabindex', '-1')
      s.subscription(
        'refetch-signals',
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedGoToComment({ anchor: { path: b.path, start: null, end: { side: 'new', line: 2 } } }),
        }),
      )
      s.expect(treeFile(b.path)).toHaveAttribute('aria-current', 'true')
      s.expect(treeFile(b.path)).toHaveAttribute('tabindex', '0')
      if (pendingFocusKey(s) !== undefined) {
        s.resolve(...focused)
      }
    }),
  )

  it.effect('keeps the focused row as the active key, and moves to the nearest remaining row when the list changes', () =>
    Effect.gen(function* () {
      const one = makePullRequestFile({ path: 'one.ts' })
      const two = makePullRequestFile({ path: 'two.ts' })
      const three = makePullRequestFile({ path: 'three.ts' })
      const s = yield* filesSceneWith(openSettings, [one, two])
      s.focus(treeFile(two.path))
      s.expect(treeFile(two.path)).toHaveAttribute('tabindex', '0')
      const reread = yield* rereadFiles(s, [one, three])
      expect(pendingFocusKey(reread)).toBe(FileTreeRowRef.at('file:one.ts').key)
      reread.resolve(...focused)
      reread.expect(treeFile(one.path)).toHaveAttribute('tabindex', '0')
      reread.expect(treeFile(two.path)).toBeAbsent()
    }),
  )

  it.effect('drops a test row on an activity re-read and focuses the closest surviving row', () =>
    Effect.gen(function* () {
      const app = makePullRequestFile({ path: 'src/app.ts' })
      const testFile = makePullRequestFile({ path: 'src/kept.test.ts' })
      const thread = makeReviewThread({
        id: 'thread-kept',
        path: testFile.path,
        comments: [makePullRequestComment({ id: 'later' })],
      })
      const drafts: ReviewDrafts = {
        comments: [],
        texts: [{ field: { _tag: 'Edit', commentId: 'later', place: 'thread' }, text: 'Edited' }],
        closedTexts: [],
        unanswered: [],
      }
      const s = yield* filesSceneWith({ ...openSettings, hideTestFiles: true }, [app, testFile], {
        activity: makePullRequestActivity({ threads: [thread] }),
        drafts,
      })
      s.expect(treeFile(testFile.path)).toExist()
      s.focus(treeFile(testFile.path))
      s.expect(treeFile(testFile.path)).toHaveAttribute('tabindex', '0')
      const reread = yield* rereadFiles(s, [app, testFile], makePullRequestActivity({ threads: [] }))
      reread.expect(treeFile(testFile.path)).toBeAbsent()
      expect(pendingFocusKey(reread)).toBe(FileTreeRowRef.at(fileTreeFileKeyOf(app.path)).key)
      reread.resolve(...focused)
      reread.expect(treeFile(app.path)).toHaveAttribute('tabindex', '0')
    }),
  )

  it.effect('leaves browser keys and modified tree keys to the browser, while preventing the tree’s own keys', () =>
    Effect.gen(function* () {
      const s = yield* filesSceneWith(openSettings, [makePullRequestFile({ path: 'README.md' }), makePullRequestFile({ path: 'src/top.ts' })])
      const row = treeFile('README.md')
      s.focus(row)
      for (const [key, details] of [
        ['Tab', {}],
        ['Tab', { shift: true }],
        ['PageUp', {}],
        ['PageDown', {}],
        ['ArrowDown', { meta: true }],
        ['ArrowDown', { ctrl: true }],
        ['ArrowDown', { alt: true }],
        ['ArrowDown', { shift: true }],
        ['Home', { meta: true }],
        ['End', { ctrl: true }],
        ['Enter', { alt: true }],
        [' ', { ctrl: true }],
      ] as const) {
        s.keydown(row, key, details).expectIgnored()
        expect(s.current.defaultPrevented).toBe(false)
      }

      s.keydown(row, 'ArrowDown').expectDefaultPrevented(true)
      s.resolve(...focused)
      s.keydown(treeFile('src/top.ts'), 'ArrowUp').expectDefaultPrevented(true)
      s.resolve(...focused)
      s.keydown(row, 'End').expectDefaultPrevented(true)
      s.resolve(...focused)
      s.keydown(treeFile('src/top.ts'), 'Home').expectDefaultPrevented(true)
      s.resolve(...focused)
      s.keydown(treeFolder('src'), 'ArrowLeft').expectDefaultPrevented(true)
      s.expect(treeFolder('src')).toHaveAttribute('aria-expanded', 'false')
      s.keydown(treeFolder('src'), 'ArrowRight').expectDefaultPrevented(true)
      s.expect(treeFolder('src')).toHaveAttribute('aria-expanded', 'true')
      s.keydown(treeFolder('src'), 'ArrowRight').expectDefaultPrevented(true)
      s.resolve(...focused)
      s.keydown(treeFile('src/top.ts'), 'Enter').expectDefaultPrevented(true)
      s.resolve(HtmlCommand.ScrollIntoView, { found: true }).resolve(HtmlCommand.Focus, { found: true })
      s.keydown(treeFile('src/top.ts'), ' ').expectDefaultPrevented(true)
      s.resolve(HtmlCommand.ScrollIntoView, { found: true }).resolve(HtmlCommand.Focus, { found: true })
    }),
  )
})
