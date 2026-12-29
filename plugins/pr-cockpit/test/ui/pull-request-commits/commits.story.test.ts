import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import type { PullRequestCommitFiles } from '../../../src/domain/pull-request-commits.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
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
import { HighlightPullRequestCommitFiles, ReadPullRequestCommitFiles, ReadPullRequestCommits } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { gotViewedFilesMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import { whitespaceShownFileKey, whitespaceShownHunkKey } from '../../../src/ui/pull-request-detail/whitespace-hunks.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { initialCommitsState } from '../../../src/ui/pull-request-commits/commits-state.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const sha1 = '1111111111111111111111111111111111111111'
const sha2 = '2222222222222222222222222222222222222222'
const detail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: FIXTURE_HEAD_SHA,
  changeSize: { additions: 120, deletions: 8, changedFiles: 5 },
})

const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
const commit1 = makePullRequestCommit({ sha: sha1, message: 'First commit', author: 'ada' })
const commit2 = makePullRequestCommit({ sha: sha2, message: 'Second commit', author: 'grace' })

const commitHead = makePullRequestCommit({ sha: FIXTURE_HEAD_SHA, message: 'Newest change', author: 'grace' })
const gotCommits = (message: CommitsMessage) => PullRequestDetailPanelMessage.GotCommitsMessage({ message })

const filesMessage = (files: ReadonlyArray<ReturnType<typeof makePullRequestFile>> = [makePullRequestFile()], headSha = FIXTURE_HEAD_SHA) =>
  PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
    output: {
      _tag: 'Found',
      files: { headSha, files, truncated: false },
      fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
    },
  })

const loadedCommitsMessage = () =>
  gotCommits(
    CommitsMessage.LoadedCommits({
      pullRequest: target,
      output: {
        _tag: 'Found',
        commits: { headSha: FIXTURE_HEAD_SHA, commits: [commit1, commit2, commitHead], truncated: false },
        fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
      },
    }),
  )

const filesStory = (
  options: { readonly files?: ReadonlyArray<PullRequestFile>; readonly diffSettings?: DiffSettings; readonly activity?: PullRequestActivity } = {},
) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})
    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
        params: writePullRequestPanelParams(target),
        ...(options.diffSettings === undefined ? null : { diffSettings: options.diffSettings }),
      }),
    )
    const shownActivity = options.activity ?? activity
    settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: shownActivity })
    s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
    s.resolve(
      ReadPullRequestActivity,
      PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
        page: { answer: { _tag: 'Found', activity: shownActivity, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) }, receivedAtMillis: PAGE_RECEIVED_AT },
      }),
    )
    const files = options.files ?? [makePullRequestFile()]
    s.resolve(ReadPullRequestFiles, filesMessage(files))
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
    s.send(gotCommits(CommitsMessage.OpenedChooser())).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
    s.resolve(ReadPullRequestCommits, loadedCommitsMessage())
    return s
  })

const chooseCommit = (s: Effect.Success<ReturnType<typeof filesStory>>, sha: string, files: PullRequestCommitFiles) =>
  Effect.gen(function* () {
    s.send(gotCommits(CommitsMessage.PickedCommit({ sha }))).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha }))
    s.resolve(
      ReadPullRequestCommitFiles,
      gotCommits(
        CommitsMessage.LoadedCommitFiles({
          pullRequest: target,
          sha,
          output: { _tag: 'Found', commitFiles: files, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
        }),
      ),
    )
    const sources = toneSourcesOf(files.files)
    if (sources.length > 0) {
      s.resolve(HighlightPullRequestCommitFiles, gotCommits(CommitsMessage.HighlightedCommitFiles({ sha, tones: yield* highlightToneSources(sources) })))
    }
  })

const commitFiles = (sha: string, files: ReadonlyArray<ReturnType<typeof makePullRequestFile>> = [makePullRequestFile()]): PullRequestCommitFiles => ({
  sha,
  parentSha: sha1,
  isMerge: false,
  files,
  truncated: false,
})

const pairPatch = '@@ -1 +1 @@\n-  const open = false\n+const open = false'
const pairFile = () => makePullRequestFile({ path: 'src/queue.ts', patch: pairPatch })
const hideWhitespaceSettings: DiffSettings = { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false }
const settleFocusIfPending = <
  S extends {
    readonly pending: ReadonlyArray<{ readonly command: { readonly name: string } }>
    resolve: (command: typeof HtmlCommand.Focus, result: { readonly found: boolean }) => S
  },
>(
  s: S,
): S => (s.pending.some(entry => entry.command.name === 'HtmlCommand.focus') ? s.resolve(HtmlCommand.Focus, { found: true }) : s)
const openOldLineBox = (s: Effect.Success<ReturnType<typeof filesStory>>, path: string) => {
  const anchor = { path, start: null, end: { side: 'old' as const, line: 1 } }
  const quote = quotedLinesAt(parseUnifiedPatch(pairPatch), anchor) ?? ''
  s.send(
    PullRequestDetailPanelMessage.GotReviewMessage({
      message: ReviewMessage.OpenedField({ field: { _tag: 'Line', anchor, quote }, text: 'Why?' }),
    }),
  )
  return settleFocusIfPending(s)
}
const viewedReadMessage = (readSeq: number) =>
  gotViewedFilesMessage(
    ViewedFilesMessage.LoadedViewedFiles({
      pullRequest: target,
      readSeq,
      afterWrite: 0,
      output: {
        _tag: 'Found',
        viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false },
        fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
      },
    }),
  )

describe('Pull request panel: commit choice story', () => {
  it.effect('never puts the chosen commit sha into the review state and keeps the chosen diff off the review', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      yield* chooseCommit(s, sha2, commitFiles(sha2))
      expect(s.model.commits.chosen).toMatchObject({ _tag: 'Found', files: { sha: sha2 } })
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.OpenedDialog({ dialog: 'submit' }) }))
      expect(s.model.review.dialog).toBe('submit')
      expect(s.model.review.shownShas).not.toContain(sha2)
      expect(s.model.review.shownShas.every(sha => sha !== sha2)).toBe(true)
      expect(s.model.newestHead?.sha).toBe(FIXTURE_HEAD_SHA)
      expect(s.model.heldHead).toBeNull()
      expect(s.model.detail).toMatchObject({ _tag: 'Success', value: { answer: { _tag: 'Found', detail: { headSha: FIXTURE_HEAD_SHA } } } })
    }),
  )

  it.effect('does not stay armed and cannot be armed by quick approval while the commit chooser is open', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      s.send(gotCommits(CommitsMessage.CancelledChooser()))
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedQuickApproval() }))
      expect(s.model.review.approvalArmedOn).toBe(FIXTURE_HEAD_SHA)
      s.send(gotCommits(CommitsMessage.OpenedChooser())).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
      expect(s.model.review.approvalArmedOn).toBeNull()
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage())
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedQuickApproval() }))
      expect(s.model.review.approvalArmedOn).toBeNull()
      s.send(gotCommits(CommitsMessage.CancelledChooser()))
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedQuickApproval() }))
      expect(s.model.review.approvalArmedOn).toBe(FIXTURE_HEAD_SHA)
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.CancelledQuickApproval() }))
      expect(s.model.review.approvalArmedOn).toBeNull()
    }),
  )

  it.effect('leads from See the changes (ShowFiles) on one commit to all changes', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      yield* chooseCommit(s, sha2, commitFiles(sha2))
      expect(s.model.commits.chosen).toMatchObject({ _tag: 'Found', files: { sha: sha2 } })
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedSeeChanges() }))
      s.resolve(
        ReadPullRequestViewedFiles,
        gotViewedFilesMessage(
          ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq: 2,
            afterWrite: 0,
            output: {
              _tag: 'Found',
              viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            },
          }),
        ),
      )
      expect(s.model.commits.chosen).toEqual({ _tag: 'AllChanges' })
      expect(s.model.commits.notice).toBeNull()
      expect(s.model.view).toBe('files')
    }),
  )

  it.effect('forgets the chosen commit when another pull request opens', () =>
    Effect.gen(function* () {
      const s = yield* filesStory()
      yield* chooseCommit(s, sha2, commitFiles(sha2))
      expect(s.model.commits.chosen).toMatchObject({ _tag: 'Found', files: { sha: sha2 } })

      const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request', headSha: FIXTURE_HEAD_SHA })
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.commits).toEqual(initialCommitsState)
      expect(s.model.target).toEqual(otherTarget)
      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) })
      const otherFiles = [makePullRequestFile({ path: 'src/other.ts' })]
      s.resolve(ReadPullRequestFiles, filesMessage(otherFiles, FIXTURE_HEAD_SHA))
      const sources = toneSourcesOf(otherFiles)
      if (sources.length > 0) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
      }
      s.resolve(
        ReadPullRequestViewedFiles,
        gotViewedFilesMessage(
          ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: otherTarget,
            readSeq: 2,
            afterWrite: 0,
            output: {
              _tag: 'Found',
              viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            },
          }),
        ),
      )
      expect(s.model.commits.chosen).toEqual({ _tag: 'AllChanges' })
      expect(s.model.commits.dialogOpen).toBe(false)
      expect(s.model.commits.notice).toBeNull()
    }),
  )

  it.effect('does not reveal a commit whitespace-only hunk from all-changes threads, boxes, kept comments or a drag', () =>
    Effect.gen(function* () {
      const file = pairFile()
      const anchor = { path: file.path, start: null, end: { side: 'old' as const, line: 1 } }
      const quote = quotedLinesAt(parseUnifiedPatch(pairPatch), anchor) ?? ''
      const field = { _tag: 'Line' as const, anchor, quote }
      const thread = makeReviewThread({ id: 'thread-tree', path: file.path, side: 'old', line: 1, diffHunk: pairPatch })
      const s = yield* filesStory({
        files: [file],
        diffSettings: hideWhitespaceSettings,
        activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, threads: [thread] }),
      })
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.OpenedField({ field, text: 'Why?' }) }))
      settleFocusIfPending(s)
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.TypedText({ field, text: 'Why?' }) }))
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.SubmittedField({ field }) }))
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.StartedLineDrag({ path: file.path, ref: { side: 'old', line: 1 } }) }))
      expect(s.model.revealedWhitespace).toEqual([whitespaceShownHunkKey(file.path, 0)])
      yield* chooseCommit(s, sha2, commitFiles(sha2, [file]))
      expect(s.model.revealedWhitespace).toEqual([])
    }),
  )

  it.effect('forgets revealed whitespace when a commit goes back to all changes by See the changes, then keeps held hunks shown', () =>
    Effect.gen(function* () {
      const file = pairFile()
      const s = yield* filesStory({ files: [file], diffSettings: hideWhitespaceSettings })
      openOldLineBox(s, file.path)
      yield* chooseCommit(s, sha2, commitFiles(sha2, [file]))
      s.send(PullRequestDetailPanelMessage.ShowedWhitespace({ path: file.path, hunkIndex: null }))
      settleFocusIfPending(s)
      expect(s.model.revealedWhitespace).toEqual([whitespaceShownFileKey(file.path)])
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedSeeChanges() }))
      s.resolve(ReadPullRequestViewedFiles, viewedReadMessage(2))
      expect(s.model.commits.chosen).toEqual({ _tag: 'AllChanges' })
      expect(s.model.revealedWhitespace).toEqual([whitespaceShownHunkKey(file.path, 0)])
    }),
  )

  it.effect('forgets revealed whitespace when Go to the comment goes back to all changes, then keeps held hunks shown', () =>
    Effect.gen(function* () {
      const file = pairFile()
      const s = yield* filesStory({ files: [file], diffSettings: hideWhitespaceSettings })
      openOldLineBox(s, file.path)
      yield* chooseCommit(s, sha2, commitFiles(sha2, [file]))
      s.send(PullRequestDetailPanelMessage.ShowedWhitespace({ path: file.path, hunkIndex: null }))
      settleFocusIfPending(s)
      expect(s.model.revealedWhitespace).toEqual([whitespaceShownFileKey(file.path)])
      const anchor = { path: file.path, start: null, end: { side: 'old' as const, line: 1 } }
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedGoToComment({ anchor }) }))
      s.resolve(ReadPullRequestViewedFiles, viewedReadMessage(2))
      if (s.pending.some(entry => entry.command.name === 'HtmlCommand.focus')) {
        s.resolve(HtmlCommand.Focus, { found: true })
      }
      expect(s.model.commits.chosen).toEqual({ _tag: 'AllChanges' })
      expect(s.model.revealedWhitespace).toEqual([whitespaceShownHunkKey(file.path, 0)])
    }),
  )
})
