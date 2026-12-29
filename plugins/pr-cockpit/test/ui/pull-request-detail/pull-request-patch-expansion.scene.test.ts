import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { vi } from 'vitest'
import { DateTime, Effect, Schema } from 'effect'
import type { PullRequestCommitFilesOutput, PullRequestCommitsOutput } from '../../../src/contracts/pull-request-commits-contract.ts'
import type { PullRequestFileTextOutput } from '../../../src/contracts/pull-request-file-text-contract.ts'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import { PullRequestShownDiff } from '../../../src/contracts/pull-request-shown-diff.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import { RepositoryFilePath } from '../../../src/domain/pull-request-files.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { PullRequestReviewWrite } from '../../../src/domain/pull-request-review.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import { HighlightPullRequestCommitFiles, ReadPullRequestCommitFiles, ReadPullRequestCommits } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { HighlightPatchText, ReadPullRequestFileText } from '../../../src/ui/pull-request-detail/patch-expansion-commands.ts'
import { PatchExpansionMessage } from '../../../src/ui/pull-request-detail/patch-expansion-message.ts'
import { patchTextToneSourceOf } from '../../../src/ui/pull-request-detail/patch-expansion-state.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import type { PullRequestFileTones } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import {
  gotPatchExpansionMessage,
  gotViewedFilesMessage,
  PullRequestDetailPanelMessage,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

const detail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: FIXTURE_HEAD_SHA,
  changeSize: { additions: 2, deletions: 2, changedFiles: 1 },
})
const pushedDetail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: pushedHead,
  changeSize: { additions: 2, deletions: 2, changedFiles: 1 },
})

const patch = [
  '@@ -2,2 +2,2 @@ export const queue',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
  '@@ -49,4 +49,4 @@ export const queue',
  ' const p = 49',
  '-const q = 50',
  '+const q = 51',
  ' const r = 51',
  ' const s = 52',
].join('\n')

const fileText = Array.from({ length: 52 }, (_, index) => {
  const line = index + 1
  if (line === 2) {
    return 'const a = 1'
  }
  if (line === 3) {
    return 'const b = 3'
  }
  if (line === 49) {
    return 'const p = 49'
  }
  if (line === 50) {
    return 'const q = 51'
  }
  if (line === 51) {
    return 'const r = 51'
  }
  if (line === 52) {
    return 'const s = 52'
  }
  return `const line${line} = ${line}`
}).join('\n')

const activityAt = (sha = FIXTURE_HEAD_SHA): PullRequestActivity => makePullRequestActivity({ headSha: sha })

const foundFiles = (files: ReadonlyArray<PullRequestFile>, headSha = FIXTURE_HEAD_SHA): PullRequestFilesOutput => ({
  _tag: 'Found',
  files: { files, headSha, truncated: false },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

const summaryScene = (diffSettings?: DiffSettings) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
        params: writePullRequestPanelParams(target),
        ...(diffSettings === undefined ? null : { diffSettings }),
      }),
    )
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt() })
  })

type SummaryScene = Effect.Success<ReturnType<typeof summaryScene>>

const settleViewed = (s: SummaryScene, headSha = FIXTURE_HEAD_SHA, readSeq = 1) =>
  s.resolve(
    ReadPullRequestViewedFiles,
    gotViewedFilesMessage(
      ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: target,
        readSeq,
        afterWrite: 0,
        output: { _tag: 'Found', viewedFiles: { headSha, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
      }),
    ),
  )

const filesScene = (files: ReadonlyArray<PullRequestFile>, headSha = FIXTURE_HEAD_SHA, diffSettings?: DiffSettings) =>
  Effect.gen(function* () {
    const s = yield* summaryScene(diffSettings)
    s.click(HtmlLocator.role('button', { name: /^Files changed/u }))
    settleActivityRead(s, activityAt(headSha))
    s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles(files, headSha) }))
    const sources = toneSourcesOf(files)
    if (sources.length > 0) {
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
    }

    return settleViewed(s, headSha, 1)
  })

type Scene = Effect.Success<ReturnType<typeof filesScene>>

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const inFile = (path: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-diff-file', path), locator)
const gapRow = (path: string, gapIndex: number) => inFile(path, Locator.attr('data-diff-gap', `${path}:${gapIndex}`))
const gapOpen = (path: string, gapIndex: number, press: string) => inFile(path, Locator.attr('data-diff-gap-open', JSON.stringify([path, gapIndex, press])))
const openedLines = (path: string, gapIndex: number, side: string) =>
  Locator.inside(Locator.attr('data-diff-opened-lines', JSON.stringify([path, gapIndex, side])), Locator.attr('data-diff-line'))
const focused = [HtmlCommand.Focus, { found: true }] as const
const hasFocus = (s: Scene) => s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus')
const settleFocus = (s: Scene) => (hasFocus(s) ? s.resolve(...focused) : s)

const TextReadArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  shownDiff: PullRequestShownDiff,
  path: RepositoryFilePath,
  diffKey: Schema.String,
})
type TextReadArgs = typeof TextReadArgs.Type

const pendingTextReads = (s: Scene): ReadonlyArray<TextReadArgs> =>
  s.current.pending.flatMap(entry =>
    entry.command.name === 'pr-cockpit/ReadPullRequestFileText' ? [Schema.decodeUnknownSync(TextReadArgs)(entry.command.args)] : [],
  )

const pendingTextRead = (s: Scene, path: string): TextReadArgs | null => pendingTextReads(s).findLast(args => args.path === path) ?? null

const HighlightArgs = Schema.Struct({
  diffKey: Schema.String,
  path: RepositoryFilePath,
  source: Schema.Struct({ path: Schema.String, keys: Schema.Array(Schema.String), text: Schema.String }),
})

const pendingHighlight = (s: Scene) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightPatchText')
  return entry === undefined ? null : Schema.decodeUnknownSync(HighlightArgs)(entry.command.args)
}

const settleHighlight = (s: Scene, path: string, tones: PullRequestFileTones = {}) => {
  const args = pendingHighlight(s)
  return args === null
    ? s
    : s.resolve(HighlightPatchText, gotPatchExpansionMessage(PatchExpansionMessage.Highlighted({ diffKey: args.diffKey, path, tones: tones[path] ?? {} })))
}

const ViewedReadArgs = Schema.Struct({ pullRequest: PullRequestTarget, readSeq: Schema.Int, afterWrite: Schema.Int })

const settleAfterWrite = (s: Scene, file: PullRequestFile, headSha = FIXTURE_HEAD_SHA) => {
  let next = s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestDetail')
    ? settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt() })
    : s
  if (next.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestFiles')) {
    next = next.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([file], headSha) }))
  }
  if (next.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
    next = next.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
  }
  const viewed = next.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (viewed !== undefined) {
    const args = Schema.decodeUnknownSync(ViewedReadArgs)(viewed.command.args)
    next = next.resolve(
      ReadPullRequestViewedFiles,
      gotViewedFilesMessage(
        ViewedFilesMessage.LoadedViewedFiles({
          pullRequest: args.pullRequest,
          readSeq: args.readSeq,
          afterWrite: args.afterWrite,
          output: { _tag: 'Found', viewedFiles: { headSha, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
        }),
      ),
    )
  }
  return next
}

const answerText = (s: Scene, path: string, output: PullRequestFileTextOutput) => {
  const args = pendingTextRead(s, path)
  if (args === null) {
    throw new Error(`expected a pending text read for ${path}`)
  }
  return s.resolve(ReadPullRequestFileText.make(args), gotPatchExpansionMessage(PatchExpansionMessage.Loaded({ diffKey: args.diffKey, path, output })))
}

const pressGap = (s: Scene, path: string, gapIndex: number, press: string) => {
  s.click(gapOpen(path, gapIndex, press))
  return settleFocus(s)
}

const openAllBetween = (s: Scene, path: string) => {
  pressGap(s, path, 1, 'all')
  answerText(s, path, { _tag: 'Found', text: fileText })
  settleFocus(s)
  settleHighlight(s, path)
  return s
}

const addOneComment = (s: Scene) => {
  s.click(button('Comment on line 49'))
  settleFocus(s)
  s.type(HtmlLocator.role('textbox', { name: 'Comment on line 49' }), 'Why open?')
  s.click(button('Add to review'))
  settleFocus(s)
}

const WriteArgs = Schema.Struct({ pullRequest: PullRequestTarget, write: PullRequestReviewWrite })

describe('Pull request panel: unchanged lines around hunks', () => {
  it.effect(
    'reads nothing before the press, reads once for several presses, shows loading in place, opens rows with both numbers and colours, and hides an open gap’s hunk header',
    () =>
      Effect.gen(function* () {
        const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
        const s = yield* filesScene([file])
        expect(pendingTextReads(s)).toEqual([])
        s.expect(gapRow(file.path, 0)).toHaveText(/^1 unchanged line hiddenShow 1 line$/u)
        s.expect(gapOpen(file.path, 0, 'all')).toHaveAttribute('aria-label', 'Show 1 line above line 2')
        s.expect(gapOpen(file.path, 1, 'top')).toHaveAttribute('aria-label', 'Show 20 lines below line 3')
        s.expect(gapOpen(file.path, 1, 'bottom')).toHaveAttribute('aria-label', 'Show 20 lines above line 49')
        s.expect(gapOpen(file.path, 1, 'all')).toHaveText('Show all 45 lines')
        s.expect(gapOpen(file.path, 1, 'all')).toHaveAttribute('aria-label', 'Show all 45 lines between line 3 and line 49')
        s.expect(inFile(file.path, Locator.attr('data-diff-hunk'))).toHaveCount(2)

        pressGap(s, file.path, 1, 'top')
        const args = pendingTextRead(s, file.path)
        expect(args).toEqual({
          pullRequest: target,
          shownDiff: { _tag: 'AllChanges', headSha: FIXTURE_HEAD_SHA },
          path: file.path,
          diffKey: `github.com/octo-org/octo-repo#7|main|all:${FIXTURE_HEAD_SHA}`,
        })
        s.expect(gapRow(file.path, 1)).toHaveAttribute('aria-busy', 'true')
        s.expect(gapOpen(file.path, 1, 'top')).toBeAbsent()
        answerText(s, file.path, { _tag: 'Found', text: fileText })
        settleFocus(s)
        expect(pendingHighlight(s)?.source).toEqual(patchTextToneSourceOf(file.path, fileText))
        settleHighlight(s, file.path, { [file.path]: { n4: [{ text: 'const line4 = 4', tone: 'keyword' }] } })

        const topRows = s.all(openedLines(file.path, 1, 'top'))
        expect(topRows).toHaveLength(20)
        expect(topRows.map(Locator.textOf)[0]).toBe('44const line4 = 4')
        expect(topRows.map(Locator.textOf)[19]).toBe('2323const line23 = 23')
        expect(
          s.all(Locator.inside(Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 1, 'top'])), Locator.attr('data-tone', 'keyword'))),
        ).toHaveLength(1)
        s.expect(gapRow(file.path, 1)).toHaveText(/^25 unchanged lines hidden/u)
        s.expect(gapOpen(file.path, 1, 'top')).toHaveAttribute('aria-label', 'Show 20 lines below line 23')
        s.expect(gapOpen(file.path, 1, 'bottom')).toHaveAttribute('aria-label', 'Show 20 lines above line 49')
        s.expect(gapOpen(file.path, 1, 'all')).toHaveAttribute('aria-label', 'Show all 25 lines between line 23 and line 49')
        s.expect(gapOpen(file.path, 1, 'all')).toHaveText('Show all 25 lines')
        s.expect(inFile(file.path, Locator.attr('data-diff-hunk'))).toHaveCount(2)

        pressGap(s, file.path, 1, 'bottom')
        const bottomRows = s.all(openedLines(file.path, 1, 'bottom'))
        expect(bottomRows).toHaveLength(20)
        expect(bottomRows.map(Locator.textOf)[0]).toBe('2929const line29 = 29')
        expect(bottomRows.map(Locator.textOf)[19]).toBe('4848const line48 = 48')
        s.expect(gapRow(file.path, 1)).toHaveText(/^5 unchanged lines hidden/u)
        s.expect(gapOpen(file.path, 1, 'top')).toBeAbsent()
        s.expect(gapOpen(file.path, 1, 'bottom')).toBeAbsent()
        s.expect(gapOpen(file.path, 1, 'all')).toHaveAttribute('aria-label', 'Show 5 lines between line 23 and line 29')

        pressGap(s, file.path, 1, 'all')
        s.expect(gapRow(file.path, 1)).toBeAbsent()
        expect(s.all(openedLines(file.path, 1, 'all'))).toHaveLength(45)
        s.expect(inFile(file.path, Locator.attr('data-diff-hunk'))).toHaveCount(1)

        pressGap(s, file.path, 0, 'all')
        expect(pendingTextReads(s)).toEqual([])
        s.expect(gapRow(file.path, 0)).toBeAbsent()
        expect(s.all(openedLines(file.path, 0, 'all')).map(Locator.textOf)).toEqual(['11const line1 = 1'])
        s.expect(inFile(file.path, Locator.attr('data-diff-hunk'))).toHaveCount(0)
      }),
  )

  it.effect('checks the patch against the text before showing anything, and says the file no longer matches the diff', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      pressGap(s, file.path, 1, 'top')
      answerText(s, file.path, { _tag: 'Found', text: fileText.replace('const p = 49', 'const p = 490') })
      settleFocus(s)
      s.expect(inFile(file.path, Locator.attr('data-diff-gap-mismatch', `${file.path}:1`))).toHaveText('The file no longer matches this diff.')
      expect(s.all(openedLines(file.path, 1, 'top'))).toHaveLength(0)
      expect(pendingHighlight(s)).toBeNull()
    }),
  )

  it.effect('keeps focus on the row of the gap whose Try again was pressed after another gap was queued too', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      pressGap(s, file.path, 0, 'all')
      pressGap(s, file.path, 1, 'top')
      answerText(s, file.path, { _tag: 'Unavailable', reason: 'time' })
      settleFocus(s)
      s.expect(inFile(file.path, Locator.attr('data-retry-gap-text', `${file.path}:0`))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-retry-gap-text', `${file.path}:1`))).toExist()
      s.click(inFile(file.path, Locator.attr('data-retry-gap-text', `${file.path}:0`)))
      settleFocus(s)
      expect(pendingTextRead(s, file.path)).not.toBeNull()
      const row = { getAttribute: (name: string) => (name === 'data-diff-gap' ? `${file.path}:0` : null) }
      vi.stubGlobal('document', { activeElement: row, body: {} })
      try {
        answerText(s, file.path, { _tag: 'Found', text: fileText })
        expect(hasFocus(s)).toBe(true)
      } finally {
        vi.unstubAllGlobals()
      }
      settleFocus(s)
      settleHighlight(s, file.path)
      expect(s.all(openedLines(file.path, 0, 'all'))).toHaveLength(1)
      expect(s.all(openedLines(file.path, 1, 'top'))).toHaveLength(20)
    }),
  )

  it.effect('shows a failure sentence, offers Try again only when retrying can help, and opens what was asked after a retry', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      pressGap(s, file.path, 1, 'top')
      answerText(s, file.path, { _tag: 'Unavailable', reason: 'time' })
      settleFocus(s)
      s.expect(inFile(file.path, Locator.attr('data-diff-gap-error', `${file.path}:1`))).toHaveText('Reading this file took too long.')
      s.expect(inFile(file.path, Locator.attr('data-retry-gap-text', `${file.path}:1`))).toHaveText('Try again')
      s.click(inFile(file.path, Locator.attr('data-retry-gap-text', `${file.path}:1`)))
      settleFocus(s)
      const retried = pendingTextRead(s, file.path)
      expect(retried).not.toBeNull()
      answerText(s, file.path, { _tag: 'Found', text: fileText })
      settleFocus(s)
      settleHighlight(s, file.path)
      expect(s.all(openedLines(file.path, 1, 'top'))).toHaveLength(20)

      const other = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const large = yield* filesScene([other])
      pressGap(large, other.path, 1, 'all')
      answerText(large, other.path, { _tag: 'Unavailable', reason: 'too-large' })
      settleFocus(large)
      large.expect(inFile(other.path, Locator.attr('data-diff-gap-error', `${other.path}:1`))).toHaveText('This file is too large to show its unchanged lines.')
      large.expect(inFile(other.path, Locator.attr('data-retry-gap-text', `${other.path}:1`))).toBeAbsent()

      const binary = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const notText = yield* filesScene([binary])
      pressGap(notText, binary.path, 1, 'all')
      answerText(notText, binary.path, { _tag: 'Unavailable', reason: 'not-text' })
      settleFocus(notText)
      notText
        .expect(inFile(binary.path, Locator.attr('data-diff-gap-error', `${binary.path}:1`)))
        .toHaveText('This file is not UTF-8 text, so its unchanged lines cannot be shown.')
      notText.expect(inFile(binary.path, Locator.attr('data-retry-gap-text', `${binary.path}:1`))).toBeAbsent()
    }),
  )

  it.effect('shows no comment button on an opened line, and keeps a drag’s last valid line when it passes over opened lines', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      openAllBetween(s, file.path)
      const opened = Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 1, 'all']))
      s.expect(Locator.inside(opened, Locator.attr('data-pr-line-button'))).toBeAbsent()
      s.expect(Locator.inside(opened, Locator.attr('data-drag-target'))).toBeAbsent()

      const mouseDown = { button: 0, x: 0, y: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
      const dragKey = `"${file.path}","new",49`
      s.fire(button('Comment on line 49'), 'pointerdown', mouseDown)
      s.subscription(`line-drag:${dragKey}`, reviewing(ReviewMessage.MovedLineDrag({ ref: { side: 'new', line: 23 } })))
      s.subscription(`line-drag:${dragKey}`, reviewing(ReviewMessage.ReleasedLineDrag({ to: { side: 'new', line: 23 }, overPressedButton: false })))
      settleFocus(s)
      s.expect(Locator.attr('data-pr-review-label')).toHaveText('Line 49')
      s.expect(HtmlLocator.role('textbox', { name: 'Comment on line 49' })).toExist()
    }),
  )

  it.effect('sends exactly the same write for a comment on one line and on several lines after expansion as without it', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const dragRange = (s: Scene) => {
        const mouseDown = { button: 0, x: 0, y: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
        const dragKey = `"${file.path}","new",49`
        s.fire(button('Comment on line 49'), 'pointerdown', mouseDown)
        s.subscription(`line-drag:${dragKey}`, reviewing(ReviewMessage.MovedLineDrag({ ref: { side: 'new', line: 51 } })))
        s.subscription(`line-drag:${dragKey}`, reviewing(ReviewMessage.ReleasedLineDrag({ to: { side: 'new', line: 51 }, overPressedButton: false })))
        settleFocus(s)
        s.type(HtmlLocator.role('textbox', { name: 'Comment on lines 49 to 51' }), 'Several?')
        s.click(button('Add to review'))
        settleFocus(s)
      }
      const send = (expanded: boolean, several: boolean) =>
        Effect.gen(function* () {
          const freshFile = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
          const s = yield* filesScene([freshFile])
          if (expanded) {
            openAllBetween(s, freshFile.path)
          }
          if (several) {
            dragRange(s)
          } else {
            addOneComment(s)
          }
          s.click(button('Submit review (1)'))
          s.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
          const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/WritePullRequestReview')
          if (entry === undefined) {
            throw new Error('expected a pending review write')
          }
          const args = yield* Schema.decodeUnknownEffect(WriteArgs)(entry.command.args)

          s.resolve(WritePullRequestReview, reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: args.write, output: { _tag: 'Done' } })))
          settleAfterWrite(s, freshFile)
          return args.write
        })
      const plainOne = yield* send(false, false)
      const expandedOne = yield* send(true, false)
      expect(expandedOne).toEqual(plainOne)
      const plainSeveral = yield* send(false, true)
      const expandedSeveral = yield* send(true, true)
      expect(expandedSeveral).toEqual(plainSeveral)
      const hunk = parseUnifiedPatch(patch)[1]
      if (hunk === undefined) {
        throw new Error('expected a second hunk')
      }
      expect(quotedLinesAt([hunk], { path: file.path, start: null, end: { side: 'new', line: 49 } })).not.toBeNull()
    }),
  )

  it.effect('keeps what is opened through folds and refreshes, and forgets it with another diff, including a one-commit diff', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      openAllBetween(s, file.path)
      s.click(inFile(file.path, Locator.attr('aria-expanded')))
      s.expect(inFile(file.path, Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 1, 'all'])))).toBeAbsent()
      s.click(inFile(file.path, Locator.attr('aria-expanded')))
      expect(s.all(openedLines(file.path, 1, 'all'))).toHaveLength(45)
      expect(pendingTextReads(s)).toEqual([])

      s.click(Locator.attr('data-pr-commit-chooser'))
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1111111111111111111111111111111111111111'
      const commit = makePullRequestCommit({ sha: commitSha, message: 'Update the queue' })
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsOutput([commit]) }) }),
      )
      s.expectMount(MoveFocusWithArrows({}))
      s.click(Locator.attr('data-pr-commit', commitSha))
      const commitFiles: PullRequestCommitFilesOutput = {
        _tag: 'Found',
        commitFiles: { sha: commitSha, parentSha, isMerge: false, files: [file], truncated: false },
        fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
      }
      s.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: commitSha, output: commitFiles }),
        }),
      )
      s.resolve(
        HighlightPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha: commitSha, tones: {} }) }),
      )
      s.expect(inFile(file.path, Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 1, 'all'])))).toBeAbsent()
      s.expect(gapOpen(file.path, 1, 'top')).toExist()
      pressGap(s, file.path, 1, 'top')
      const oneCommitArgs = pendingTextRead(s, file.path)
      expect(oneCommitArgs?.shownDiff).toEqual({ _tag: 'OneCommit', sha: commitSha, parentSha })
      expect(oneCommitArgs?.diffKey).toContain(`commit:${commitSha}:${parentSha}`)
      answerText(s, file.path, { _tag: 'Found', text: fileText })
      settleFocus(s)
      settleHighlight(s, file.path)
      expect(s.all(openedLines(file.path, 1, 'top'))).toHaveLength(20)
    }),
  )

  it.effect('keeps opened lines through a refresh of the same diff', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      openAllBetween(s, file.path)
      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleAfterWrite(s, file)
      expect(s.all(openedLines(file.path, 1, 'all'))).toHaveLength(45)
      expect(pendingTextReads(s)).toEqual([])
    }),
  )

  it.effect('forgets opened lines when new commits load and ignores the late answer for the old diff', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      pressGap(s, file.path, 1, 'top')
      const oldArgs = pendingTextRead(s, file.path)
      if (oldArgs === null) {
        throw new Error('expected an old read')
      }
      const oldCommand = ReadPullRequestFileText.make(oldArgs)
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, activityAt(pushedHead))
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: activityAt(pushedHead) })
      settleAfterWrite(s, file, pushedHead)
      s.expect(inFile(file.path, Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 1, 'top'])))).toBeAbsent()
      s.expect(gapOpen(file.path, 1, 'top')).toExist()

      pressGap(s, file.path, 1, 'top')
      const newArgs = pendingTextRead(s, file.path)
      expect(newArgs?.diffKey).toContain(`all:${pushedHead}`)
      expect(newArgs?.diffKey).not.toBe(oldArgs.diffKey)
      s.resolve(
        oldCommand,
        gotPatchExpansionMessage(PatchExpansionMessage.Loaded({ diffKey: oldArgs.diffKey, path: file.path, output: { _tag: 'Found', text: fileText } })),
      )
      s.expect(gapRow(file.path, 1)).toHaveAttribute('aria-busy', 'true')
      expect(s.all(openedLines(file.path, 1, 'top'))).toHaveLength(0)
      answerText(s, file.path, { _tag: 'Found', text: fileText })
      settleFocus(s)
      settleHighlight(s, file.path)
      expect(s.all(openedLines(file.path, 1, 'top'))).toHaveLength(20)
    }),
  )

  it.effect('colours opened lines in a one-commit diff from that commit’s own tones, once per file read', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1111111111111111111111111111111111111111'
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      const commit = makePullRequestCommit({ sha: commitSha, message: 'Update the queue' })
      s.click(Locator.attr('data-pr-commit-chooser'))
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsOutput([commit]) }),
        }),
      )
      s.expectMount(MoveFocusWithArrows({}))
      s.click(Locator.attr('data-pr-commit', commitSha))
      s.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({
            pullRequest: target,
            sha: commitSha,
            output: {
              _tag: 'Found',
              commitFiles: { sha: commitSha, parentSha, isMerge: false, files: [file], truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            },
          }),
        }),
      )
      s.resolve(
        HighlightPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha: commitSha, tones: {} }) }),
      )
      pressGap(s, file.path, 1, 'top')
      const args = pendingTextRead(s, file.path)
      expect(args?.shownDiff).toEqual({ _tag: 'OneCommit', sha: commitSha, parentSha })
      expect(args?.diffKey).toContain(`commit:${commitSha}:${parentSha}`)
      answerText(s, file.path, { _tag: 'Found', text: fileText })
      settleFocus(s)
      const highlighted = pendingHighlight(s)
      expect(highlighted?.diffKey).toBe(args?.diffKey)
      settleHighlight(s, file.path, {
        [file.path]: { n4: [{ text: 'const line4 = 4', tone: 'keyword' }] },
      })
      expect(
        s.all(Locator.inside(Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 1, 'top'])), Locator.attr('data-tone', 'keyword'))),
      ).toHaveLength(1)
      pressGap(s, file.path, 1, 'bottom')
      expect(pendingHighlight(s)).toBeNull()
    }),
  )

  it.effect('matches and draws line 1 without a byte order mark', () =>
    Effect.gen(function* () {
      const bomPatch = ['@@ -1,4 +1,4 @@', ' \uFEFFconst a = 1', ' b', ' c', ' d'].join('\n')
      const file = makePullRequestFile({ path: 'src/bom.ts', patch: bomPatch, additions: 0, deletions: 0 })
      const s = yield* filesScene([file])
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line'))).map(Locator.textOf)[0]).toBe('11const a = 1')
      pressGap(s, file.path, 0, 'top')
      answerText(s, file.path, { _tag: 'Found', text: 'const a = 1\nb\nc\nd\ne' })
      settleFocus(s)
      settleHighlight(s, file.path)
      s.expect(inFile(file.path, Locator.attr('data-diff-gap-mismatch', `${file.path}:0`))).toBeAbsent()
      expect(s.all(openedLines(file.path, 0, 'all')).map(Locator.textOf)).toEqual(['55e'])
    }),
  )

  it.effect('leaves focus in a comment box when the text arrives, and keeps it on the gap row when it ends the file', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file])
      pressGap(s, file.path, 1, 'top')
      const field = { closest: () => null }
      vi.stubGlobal('document', { activeElement: field, body: {} })
      try {
        answerText(s, file.path, { _tag: 'Found', text: fileText })
        expect(hasFocus(s)).toBe(false)
      } finally {
        vi.unstubAllGlobals()
      }
      expect(s.all(openedLines(file.path, 1, 'top'))).toHaveLength(20)
      settleHighlight(s, file.path)

      const endPatch = ['@@ -1,4 +1,4 @@', ' a', ' b', ' c', ' d'].join('\n')
      const endFile = makePullRequestFile({ path: 'src/end.ts', patch: endPatch, additions: 0, deletions: 0 })
      const end = yield* filesScene([endFile])
      pressGap(end, endFile.path, 0, 'top')
      answerText(end, endFile.path, { _tag: 'Found', text: 'a\nb\nc\nd' })
      settleHighlight(end, endFile.path)
      end.expect(gapRow(endFile.path, 0)).toHaveText('End of the file')
      end.expect(gapOpen(endFile.path, 0, 'top')).toBeAbsent()
      expect(hasFocus(end)).toBe(true)
      settleFocus(end)
      end.expect(gapRow(endFile.path, 0)).toHaveText('End of the file')
    }),
  )

  it.effect('shows both line numbers on opened lines after a hunk that adds a line', () =>
    Effect.gen(function* () {
      const shiftedPatch = [
        '@@ -2,2 +2,3 @@',
        ' const a = 2',
        '-const b = 3',
        '+const b = 3',
        '+const c = 4',
        '@@ -11,2 +12,2 @@',
        ' const p = 12',
        '-const q = 13',
        '+const q = 13',
      ].join('\n')
      const shiftedText = Array.from({ length: 13 }, (_, index) => {
        const line = index + 1
        if (line === 2) {
          return 'const a = 2'
        }
        if (line === 3) {
          return 'const b = 3'
        }
        if (line === 4) {
          return 'const c = 4'
        }
        if (line === 12) {
          return 'const p = 12'
        }
        if (line === 13) {
          return 'const q = 13'
        }
        return `const f${line} = ${line}`
      }).join('\n')
      const file = makePullRequestFile({ path: 'src/shift.ts', patch: shiftedPatch, additions: 2, deletions: 1 })
      const s = yield* filesScene([file])
      s.expect(gapOpen(file.path, 1, 'all')).toHaveAttribute('aria-label', 'Show 7 lines between line 4 and line 12')
      pressGap(s, file.path, 1, 'all')
      answerText(s, file.path, { _tag: 'Found', text: shiftedText })
      settleFocus(s)
      settleHighlight(s, file.path)
      const rows = s.all(openedLines(file.path, 1, 'all'))
      expect(rows).toHaveLength(7)
      expect(rows.map(Locator.textOf)).toEqual([
        '45const f5 = 5',
        '56const f6 = 6',
        '67const f7 = 7',
        '78const f8 = 8',
        '89const f9 = 9',
        '910const f10 = 10',
        '1011const f11 = 11',
      ])
    }),
  )

  it.effect('shows a wholly whitespace-only file as one row and no gap rows until Show', () =>
    Effect.gen(function* () {
      const quietPatch = [
        '@@ -3,7 +3,7 @@',
        ' const a = 3',
        '-  const pair = false',
        '+const pair = false',
        ' const b = 4',
        ' const c = 5',
        ' const d = 6',
        ' const e = 7',
      ].join('\n')
      const file = makePullRequestFile({ path: 'src/quiet-pair.ts', patch: quietPatch, additions: 1, deletions: 1 })
      const s = yield* filesScene([file], FIXTURE_HEAD_SHA, {
        wrapLines: true,
        hideTestFiles: false,
        hideWhitespaceChanges: true,
        showFileTree: false,
        sideBySide: false,
      })
      const quiet = inFile(file.path, Locator.attr('data-diff-whitespace-only', 'file'))
      s.expect(quiet).toHaveText(/Only whitespace changes here/)
      s.expect(inFile(file.path, Locator.attr('data-diff-gap'))).toHaveCount(0)
      s.expect(inFile(file.path, Locator.attr('data-diff-hunk-block'))).toHaveCount(0)
      s.click(Locator.inside(quiet, button('Show'))).resolve(...focused)
      s.expect(quiet).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-diff-gap'))).toHaveCount(2)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'removed'))).toHaveText(/const pair = false/)
      s.expect(inFile(file.path, Locator.attr('data-diff-line', 'added'))).toHaveText(/const pair = false/)
    }),
  )

  it.effect('keeps gap rows and opened context lines working while hiding whitespace changes in a hunk with a matched pair', () =>
    Effect.gen(function* () {
      const hiddenPatch = [
        '@@ -3,7 +3,7 @@',
        ' const a = 3',
        '-  const pair = false',
        '+const pair = false',
        ' const b = 4',
        '-const flag = true',
        '+const flag = false',
        ' const c = 5',
        ' const d = 6',
        ' const e = 7',
      ].join('\n')
      const hiddenText = Array.from({ length: 12 }, (_, index) => {
        const line = index + 1
        if (line === 3) {
          return 'const a = 3'
        }
        if (line === 4) {
          return 'const pair = false'
        }
        if (line === 5) {
          return 'const b = 4'
        }
        if (line === 6) {
          return 'const flag = false'
        }
        if (line === 7) {
          return 'const c = 5'
        }
        if (line === 8) {
          return 'const d = 6'
        }
        if (line === 9) {
          return 'const e = 7'
        }
        return `const line${line} = ${line}`
      }).join('\n')
      const file = makePullRequestFile({ path: 'src/hidden-pairs.ts', patch: hiddenPatch, additions: 2, deletions: 2 })
      const s = yield* filesScene([file], FIXTURE_HEAD_SHA, {
        wrapLines: true,
        hideTestFiles: false,
        hideWhitespaceChanges: true,
        showFileTree: false,
        sideBySide: false,
      })
      const rowsOf = (kind: string) => s.all(inFile(file.path, Locator.attr('data-diff-line', kind))).map(Locator.textOf)
      expect(rowsOf('context')).toContain('44const pair = false')
      expect(rowsOf('removed')).toEqual(['6−const flag = true'])
      expect(rowsOf('added')).toEqual(['6+const flag = false'])
      s.expect(gapRow(file.path, 0)).toHaveText(/^2 unchanged lines hidden/u)
      s.expect(gapOpen(file.path, 0, 'all')).toHaveAttribute('aria-label', 'Show 2 lines above line 3')
      s.expect(gapOpen(file.path, 1, 'top')).toHaveAttribute('aria-label', 'Show 20 lines below line 9')

      pressGap(s, file.path, 0, 'all')
      answerText(s, file.path, { _tag: 'Found', text: hiddenText })
      settleFocus(s)
      settleHighlight(s, file.path)
      expect(s.all(openedLines(file.path, 0, 'all')).map(Locator.textOf)).toEqual(['11const line1 = 1', '22const line2 = 2'])
      expect(
        s.all(Locator.inside(Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 0, 'all'])), Locator.attr('data-diff-commented'))),
      ).toHaveLength(0)
      expect(
        s.all(Locator.inside(Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 0, 'all'])), Locator.attr('data-diff-line', 'removed'))),
      ).toHaveLength(0)
      expect(rowsOf('context')).toContain('44const pair = false')
      expect(rowsOf('removed')).toEqual(['6−const flag = true'])

      pressGap(s, file.path, 1, 'all')
      settleFocus(s)
      expect(s.all(openedLines(file.path, 1, 'all')).map(Locator.textOf)).toEqual(['1010const line10 = 10', '1111const line11 = 11', '1212const line12 = 12'])
      expect(
        s.all(Locator.inside(Locator.attr('data-diff-opened-lines', JSON.stringify([file.path, 1, 'all'])), Locator.attr('data-diff-commented'))),
      ).toHaveLength(0)
      expect(rowsOf('context')).toContain('44const pair = false')
      expect(rowsOf('removed')).toEqual(['6−const flag = true'])
      expect(s.all(inFile(file.path, Locator.attr('data-diff-gap')))).toHaveLength(0)
    }),
  )
})

const commitsOutput = (commits: ReadonlyArray<ReturnType<typeof makePullRequestCommit>>): PullRequestCommitsOutput => ({
  _tag: 'Found',
  commits: { headSha: commits.at(-1)?.sha ?? '', commits, truncated: false },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})
