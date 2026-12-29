import '../../support/no-network.ts'
import { Component } from '@effect/ui'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { HtmlCommand } from '@effect/ui/html'
import { DateTime, Effect } from 'effect'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import { makeFoundActivityPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { KeepDiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-commands.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, changeSize: { additions: 4, deletions: 3, changedFiles: 1 }, headSha: FIXTURE_HEAD_SHA })
const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
const pairPatch =
  '@@ -1,6 +1,7 @@\n const top = 1\n-old two\n-old three\n+new two\n+new three\n+new four\n const middle = 1\n-  spaced old\n+spaced old\n const end = 1'
const file = makePullRequestFile({ path: 'src/mixed.ts' })
const pairFile = makePullRequestFile({ path: 'src/mixed.ts', patch: pairPatch, additions: 4, deletions: 3 })
const settings: DiffSettings = {
  wrapLines: true,
  hideTestFiles: false,
  hideWhitespaceChanges: false,
  showFileTree: false,
  sideBySide: true,
}
const fileSettings = (sideBySide: boolean, hideWhitespaceChanges = false): DiffSettings => ({
  ...settings,
  sideBySide,
  hideWhitespaceChanges,
})

const filesStory = (diffSettings: DiffSettings = settings, listed: PullRequestFile = file) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})
    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target), diffSettings }),
    )
    settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
    s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
    s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
    s.resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: { _tag: 'Found', files: { headSha: FIXTURE_HEAD_SHA, files: [listed], truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
      }),
    )
    if (toneSourcesOf([listed]).length > 0) {
      s.resolve(
        HighlightPullRequestFiles,
        PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(toneSourcesOf([listed])) }),
      )
    }

    s.resolve(
      ReadPullRequestViewedFiles,
      PullRequestDetailPanelMessage.GotViewedFilesMessage({
        message: ViewedFilesMessage.LoadedViewedFiles({
          pullRequest: target,
          readSeq: 1,
          afterWrite: 0,
          output: { _tag: 'Found', viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
        }),
      }),
    )
    return s
  })

const newRef = (line: number) => ({ side: 'new' as const, line })
const oldRef = (line: number) => ({ side: 'old' as const, line })
const drag = (sideBySide: boolean, hideWhitespaceChanges: boolean, from: { side: 'old' | 'new'; line: number }, to: { side: 'old' | 'new'; line: number }) =>
  Effect.gen(function* () {
    const s = yield* filesStory(fileSettings(sideBySide, hideWhitespaceChanges), pairFile)

    s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.StartedLineDrag({ path: 'src/mixed.ts', ref: from }) }))
    s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.MovedLineDrag({ ref: to }) }))
    s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ReleasedLineDrag({ to, overPressedButton: false }) }))
    if (s.pending.some(entry => entry.command.name === 'HtmlCommand.focus')) {
      s.resolve(HtmlCommand.Focus, { found: true })
    }
    return s.model.review.drafts.texts[0]?.field
  })

describe('Pull request panel story: side by side width', () => {
  it.effect('keeps the remembered choice when the diff column becomes narrow and brings the choice back when it widens', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      expect(s.model.diffAreaNarrow).toBe(false)
      expect(s.model.diffSettings.sideBySide).toBe(true)

      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false, diffNarrow: true }))
      expect(s.model.diffAreaNarrow).toBe(true)
      expect(s.model.diffSettings.sideBySide).toBe(true)
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toBe(false)

      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false, diffNarrow: true }))
      expect(s.model.diffAreaNarrow).toBe(true)

      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false, diffNarrow: false }))
      expect(s.model.diffAreaNarrow).toBe(false)
      expect(s.model.diffSettings.sideBySide).toBe(true)
    }),
  )

  it.effect('opening the tree can make the diff column narrow and closing it brings side by side back', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      s.send(PullRequestDetailPanelMessage.ToggledFileTree())
      expect(s.model.diffSettings.showFileTree).toBe(true)
      s.resolve(KeepDiffSettings, Component.noop)
      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false, diffNarrow: true }))
      expect(s.model.diffAreaNarrow).toBe(true)
      expect(s.model.diffSettings.sideBySide).toBe(true)
      s.send(PullRequestDetailPanelMessage.ToggledFileTree())
      expect(s.model.diffSettings.showFileTree).toBe(false)
      s.resolve(KeepDiffSettings, Component.noop)
      s.send(PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false, diffNarrow: false }))
      expect(s.model.diffAreaNarrow).toBe(false)
      expect(s.model.diffSettings.sideBySide).toBe(true)
    }),
  )

  it.effect('keeps the same anchor and quote for a dragged range in both layouts', () =>
    Effect.gen(function* () {
      for (const [hide, from, to] of [
        [false, newRef(2), newRef(3)],
        [false, oldRef(2), newRef(3)],
        [false, oldRef(2), newRef(4)],
        [true, newRef(2), newRef(7)],
      ] as const) {
        const unified = yield* drag(false, hide, from, to)
        const sideBySide = yield* drag(true, hide, from, to)
        expect(unified?._tag).toBe('Line')
        expect(sideBySide).toEqual(unified)
      }
    }),
  )
})
