import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Option, Schema } from 'effect'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotViewedFilesMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { makeFoundActivityPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { FileHeadRef } from '../../../src/ui/pull-request-detail/diff-focus-refs.ts'
import { fileTreeFileKeyOf } from '../../../src/ui/pull-request-file-tree/file-tree.ts'
import { FileTreeRowRef, FileTreeToggleRef } from '../../../src/ui/pull-request-file-tree/file-tree-refs.ts'

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, changeSize: { additions: 120, deletions: 8, changedFiles: 1 }, headSha: FIXTURE_HEAD_SHA })
const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
const openSettings: DiffSettings = { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: true, sideBySide: false }

const filesStory = (
  settings: DiffSettings,
  files: ReadonlyArray<ReturnType<typeof makePullRequestFile>>,
  readActivity: ReturnType<typeof makePullRequestActivity> = activity,
) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})
    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target), diffSettings: settings }),
    )
    settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
    s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
    s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(readActivity) }))
    s.resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: {
          _tag: 'Found',
          files: { headSha: FIXTURE_HEAD_SHA, files, truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    )
    const sources = toneSourcesOf(files)
    if (sources.length > 0) {
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
    }

    s.resolve(
      ReadPullRequestViewedFiles,
      gotViewedFilesMessage(
        ViewedFilesMessage.LoadedViewedFiles({
          pullRequest: target,
          readSeq: 1,
          afterWrite: 0,
          output: {
            _tag: 'Found',
            viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      ),
    )
    return s
  })

const pendingNames = (s: Effect.Success<ReturnType<typeof filesStory>>) => s.pending.map(entry => entry.command.name)

const RefKeyArgs = Schema.Struct({ ref: Schema.Struct({ key: Schema.String }) })

const parseRefKeyOf = (args: unknown): string | undefined => {
  const decoded = Schema.decodeUnknownOption(RefKeyArgs)(args)
  return Option.isSome(decoded) ? decoded.value.ref.key : undefined
}

const focusRefKeyOf = (s: Effect.Success<ReturnType<typeof filesStory>>): string | undefined => {
  const entry = s.pending.find(each => each.command.name === 'HtmlCommand.focus')
  return parseRefKeyOf(entry?.command.args)
}

const scrollIntoViewOf = (s: Effect.Success<ReturnType<typeof filesStory>>) => {
  const entry = s.pending.find(each => each.command.name === 'HtmlCommand.scrollIntoView')
  if (entry === undefined) {
    return null
  }
  const args = entry.command.args
  const options = typeof args === 'object' && args !== null && 'options' in args && typeof args.options === 'object' ? args.options : null
  return { key: parseRefKeyOf(args), options }
}

describe('Pull request panel: file tree compact layout', () => {
  it.effect('does not open a remembered wide tree in a compact pane, opens the drawer without changing the setting, and closes it on choose', () =>
    Effect.gen(function* () {
      const big = makePullRequestFile({ path: 'big.ts', additions: 5000 })
      const s = yield* filesStory(openSettings, [big])
      expect(s.model.fileTree.compact).toBe(false)
      expect(s.model.fileTree.drawerOpen).toBe(false)

      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: true }))
      expect(s.model.fileTree.compact).toBe(true)
      expect(s.model.fileTree.drawerOpen).toBe(false)
      expect(s.model.diffSettings.showFileTree).toBe(true)
      expect(s.pending).toEqual([])

      s.send(PullRequestDetailPanelMessage.ToggledFileTree())
      expect(s.model.fileTree.drawerOpen).toBe(true)
      expect(s.model.diffSettings.showFileTree).toBe(true)
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toBe(false)
      expect(scrollIntoViewOf(s)).toEqual({
        key: FileTreeRowRef.at(fileTreeFileKeyOf('big.ts')).key,
        options: { block: 'nearest', behavior: 'instant' },
      })
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      expect(s.pending).toEqual([])

      s.send(PullRequestDetailPanelMessage.ClosedFileTreeDrawer({ restoreFocus: true }))
      expect(s.model.fileTree.drawerOpen).toBe(false)
      expect(s.model.fileTree.focused).toBe(false)
      expect(focusRefKeyOf(s)).toBe(FileTreeToggleRef.key)
      s.resolve(HtmlCommand.Focus, { found: true })

      s.send(PullRequestDetailPanelMessage.ToggledFileTree())
      expect(s.model.fileTree.drawerOpen).toBe(true)
      expect(scrollIntoViewOf(s)).toEqual({
        key: FileTreeRowRef.at(fileTreeFileKeyOf('big.ts')).key,
        options: { block: 'nearest', behavior: 'instant' },
      })
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      expect(s.pending).toEqual([])

      s.send(PullRequestDetailPanelMessage.ChoseFileInTree({ path: 'big.ts', key: fileTreeFileKeyOf('big.ts') }))
      expect(s.model.fileTree.drawerOpen).toBe(false)
      expect(s.model.fileTree.chosenPath).toBe('big.ts')
      expect(s.model.fileTree.focused).toBe(false)
      expect(s.model.fileFolds['big.ts']).toBe(true)
      expect(s.model.diffSettings.showFileTree).toBe(true)
      expect(pendingNames(s)).toEqual(['HtmlCommand.scrollIntoView', 'HtmlCommand.focus'])
      expect(focusRefKeyOf(s)).toBe(FileHeadRef.at('big.ts').key)
      s.resolve(HtmlCommand.ScrollIntoView, { found: true }).resolve(HtmlCommand.Focus, { found: true })
      expect(s.pending).toEqual([])
    }),
  )

  it.effect('closes an open drawer when the pane becomes wide, focuses the tree button and leaves the setting as it was', () =>
    Effect.gen(function* () {
      const s = yield* filesStory({ ...openSettings, showFileTree: false }, [makePullRequestFile({ path: 'src/queue.ts' })])
      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: true }))
      s.send(PullRequestDetailPanelMessage.ToggledFileTree())
      expect(s.model.fileTree.drawerOpen).toBe(true)
      expect(s.model.diffSettings.showFileTree).toBe(false)
      expect(scrollIntoViewOf(s)).toEqual({
        key: FileTreeRowRef.at('folder:src').key,
        options: { block: 'nearest', behavior: 'instant' },
      })
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false }))
      expect(s.model.fileTree.compact).toBe(false)
      expect(s.model.fileTree.drawerOpen).toBe(false)
      expect(s.model.fileTree.focused).toBe(false)
      expect(s.model.diffSettings.showFileTree).toBe(false)
      expect(pendingNames(s)).toEqual(['HtmlCommand.focus'])
      expect(focusRefKeyOf(s)).toBe(FileTreeToggleRef.key)
      s.resolve(HtmlCommand.Focus, { found: true })
      expect(s.pending).toEqual([])
    }),
  )

  it.effect('leaves focus alone when the pane becomes wide while the drawer is closed', () =>
    Effect.gen(function* () {
      const s = yield* filesStory({ ...openSettings, showFileTree: false }, [makePullRequestFile({ path: 'src/queue.ts' })])
      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: true }))
      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false }))
      expect(s.model.fileTree.compact).toBe(false)
      expect(s.pending).toEqual([])
    }),
  )

  it.effect('scrolls the current row into view with no animation when the compact sheet opens', () =>
    Effect.gen(function* () {
      const files = [makePullRequestFile({ path: 'src/a.ts' }), makePullRequestFile({ path: 'src/b.ts' }), makePullRequestFile({ path: 'src/c.ts' })]
      const s = yield* filesStory(openSettings, files)
      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: true }))
      s.send(PullRequestDetailPanelMessage.FocusedFileTreeRow({ key: fileTreeFileKeyOf('src/c.ts') }))
      expect(s.model.fileTree.activeKey).toBe(fileTreeFileKeyOf('src/c.ts'))
      expect(s.pending).toEqual([])

      s.send(PullRequestDetailPanelMessage.ToggledFileTree())
      expect(s.model.fileTree.drawerOpen).toBe(true)
      expect(scrollIntoViewOf(s)).toEqual({
        key: FileTreeRowRef.at(fileTreeFileKeyOf('src/c.ts')).key,
        options: { block: 'nearest', behavior: 'instant' },
      })
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      expect(s.pending).toEqual([])
    }),
  )

  it.effect('drops a test file on an activity re-read while hidden, then catches up when the sheet opens', () =>
    Effect.gen(function* () {
      const app = makePullRequestFile({ path: 'src/app.ts' })
      const testFile = makePullRequestFile({ path: 'src/kept.test.ts' })
      const thread = makeReviewThread({ id: 'thread-kept', path: testFile.path })
      const s = yield* filesStory(
        { ...openSettings, hideTestFiles: true, showFileTree: false },
        [app, testFile],
        makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, threads: [thread] }),
      )
      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: true }))
      s.send(PullRequestDetailPanelMessage.FocusedFileTreeRow({ key: fileTreeFileKeyOf(testFile.path) }))
      const keptKey = fileTreeFileKeyOf(testFile.path)
      expect(s.model.fileTree.activeKey).toBe(keptKey)

      s.send(
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, threads: [] })),
        }),
      )
      expect(s.model.fileTree.activeKey).toBe(keptKey)
      expect(s.pending).toEqual([])

      s.send(PullRequestDetailPanelMessage.ToggledFileTree())
      expect(s.model.fileTree.activeKey).toBe('folder:src')
      expect(scrollIntoViewOf(s)).toEqual({
        key: FileTreeRowRef.at('folder:src').key,
        options: { block: 'nearest', behavior: 'instant' },
      })
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      expect(s.pending).toEqual([])
    }),
  )
})
